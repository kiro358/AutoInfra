/**
 * observability.ts — PR78 structured logging + per-job debug bundle.
 *
 * Why: debugging a bad job previously meant grepping free-text console
 * lines ([extraction.ts] …) with no job id, and the richest record of
 * the run (transcripts, diagnostics, withheld/pricing decisions) never
 * left the server — ProcessResponse carried only the priced extraction.
 * Frozen jobs were diagnosable only by absence.
 *
 * What this module adds, all score-neutral (nothing here feeds an
 * extraction/pricing decision):
 *  1. logEvent(): one JSON line per event (Cloud Run structured-log
 *     shape: severity/message + fields), always carrying jobId when a
 *     job debug context is active (AsyncLocalStorage, per job).
 *  2. A per-job recorder: events, drop/merge/pricing decisions with
 *     reasons, stage timings, heartbeat (last progress timestamp).
 *  3. buildDebugBundle(): the downloadable per-job record — transcripts,
 *     final facts, diagnostics (locator/routing/tiles/classification/
 *     provenance/specialist firings), kill-switch state, decisions,
 *     withheld + blank-price reasons, AUDIT contents, workbook summary
 *     totals, model usage + estimated cost, failure taxonomy.
 *  4. classifyFailure(): loud failure taxonomy for logs + bundle.
 *
 * Privacy: the bundle contains customer drawing transcripts. It is
 * persisted with the job result (same bucket prefix, same 7-day
 * lifecycle) and served only via the job-id surface, exactly like the
 * workbook. The uploaded PDF is never stored (D4 stands).
 * Kill switch: DISABLE_DEBUG_BUNDLE (bundle only; structured logs stay).
 */
import { AsyncLocalStorage } from 'async_hooks';
import { SPECIALIST_REGISTRY, isSpecialistDisabled } from './specialists';
import { summarizeCallTimings, type CallTiming, type CallTimingSummary } from './perf-wins';
import { chamberPriceFlags } from './chamber-ogs';
import type {
  ExtractionResult,
  ModelUsageBucket,
  TakeoffFacts,
} from './types';

export type LogSeverity = 'INFO' | 'WARNING' | 'ERROR';

export interface JobLogEvent {
  ts: string;
  severity: LogSeverity;
  event: string;
  jobId?: string;
  stage?: string;
  [field: string]: unknown;
}

export interface DebugDecision {
  kind: 'drop' | 'merge' | 'clamp' | 'pricing' | 'withhold' | 'fallback' | 'routing';
  /** What was decided, in estimator/operator words. */
  detail: string;
  /** Machine reason code, e.g. 'non-structure-feature', 'city-scope'. */
  reason?: string;
  count?: number;
  labels?: string[];
}

export interface StageTiming {
  stage: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
}

export interface JobDebugContext {
  jobId: string;
  fileName?: string;
  startedAtMs: number;
  events: JobLogEvent[];
  decisions: DebugDecision[];
  stageTimings: StageTiming[];
  currentStage: string;
  /** Last sign of life (stage change, event, heartbeat tick). */
  lastProgressAtMs: number;
  failure?: { kind: FailureKind; message: string };
}

const context = new AsyncLocalStorage<JobDebugContext>();

const FALSEY = new Set(['', 'false', '0', 'no', 'off']);
export function isDebugBundleDisabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = env.DISABLE_DEBUG_BUNDLE;
  return raw !== undefined && !FALSEY.has(raw.trim().toLowerCase());
}

/** Run `fn` inside a fresh per-job debug context. */
export function withJobDebug<T>(
  jobId: string,
  fileName: string | undefined,
  fn: (ctx: JobDebugContext) => Promise<T>
): Promise<T> {
  const ctx: JobDebugContext = {
    jobId,
    fileName,
    startedAtMs: Date.now(),
    events: [],
    decisions: [],
    stageTimings: [],
    currentStage: 'queued',
    lastProgressAtMs: Date.now(),
  };
  return context.run(ctx, () => fn(ctx));
}

export function currentJobDebug(): JobDebugContext | undefined {
  return context.getStore();
}

/**
 * Emit one structured JSON log line and record it on the active job.
 * Fields must be JSON-safe primitives/arrays/objects; errors are
 * flattened by the caller (see errorFields).
 */
export function logEvent(
  severity: LogSeverity,
  event: string,
  fields: Record<string, unknown> = {}
): void {
  const ctx = context.getStore();
  const entry: JobLogEvent = {
    ts: new Date().toISOString(),
    severity,
    event,
    ...(ctx ? { jobId: ctx.jobId, stage: ctx.currentStage } : {}),
    ...fields,
    // Cloud Run / Cloud Logging picks `message` + `severity` up natively.
    message: event,
  };
  if (ctx) {
    ctx.events.push(entry);
    ctx.lastProgressAtMs = Date.now();
  }
  const line = JSON.stringify(entry);
  if (severity === 'ERROR') console.error(line);
  else if (severity === 'WARNING') console.warn(line);
  else console.log(line);
}

export function errorFields(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return { errorName: err.name, errorMessage: err.message };
  }
  return { errorMessage: String(err) };
}

/** Record a drop/merge/pricing decision with its reason (no-op off-job). */
export function recordDecision(decision: DebugDecision): void {
  const ctx = context.getStore();
  if (!ctx) return;
  ctx.decisions.push(decision);
  ctx.lastProgressAtMs = Date.now();
}

/** Mark stage entry: closes the previous stage timing, opens the next. */
export function noteStage(stage: string): void {
  const ctx = context.getStore();
  if (!ctx) return;
  const now = Date.now();
  const open = ctx.stageTimings[ctx.stageTimings.length - 1];
  if (open && open.endedAt === undefined) {
    open.endedAt = new Date(now).toISOString();
    open.durationMs = now - Date.parse(open.startedAt);
  }
  ctx.currentStage = stage;
  ctx.lastProgressAtMs = now;
  ctx.stageTimings.push({ stage, startedAt: new Date(now).toISOString() });
}

/** Heartbeat tick: proves the worker is alive and names where it sits. */
export function heartbeat(): void {
  const ctx = context.getStore();
  if (!ctx) return;
  logEvent('INFO', 'job.heartbeat', {
    stage: ctx.currentStage,
    elapsedMs: Date.now() - ctx.startedAtMs,
    sinceProgressMs: Date.now() - ctx.lastProgressAtMs,
  });
}

// ---------------------------------------------------------------------------
// Failure taxonomy
// ---------------------------------------------------------------------------

export type FailureKind =
  | 'watchdog-timeout'
  | 'interrupted'
  | 'model-not-found'
  | 'model-rate-limit'
  | 'model-unavailable'
  | 'tile-failure'
  | 'pdf-parse'
  | 'storage'
  | 'capacity'
  | 'execution-error';

export function classifyFailure(err: unknown): FailureKind {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'JOB_WATCHDOG_TIMEOUT' || /watchdog/i.test(msg)) return 'watchdog-timeout';
  if (/interrupted/i.test(msg)) return 'interrupted';
  if (/NOT_FOUND|404.*model|model.*not found/i.test(msg)) return 'model-not-found';
  if (/RESOURCE_EXHAUSTED|429|quota|rate.?limit/i.test(msg)) return 'model-rate-limit';
  if (/UNAVAILABLE|503|Retry budget exhausted/i.test(msg)) return 'model-unavailable';
  if (/tile/i.test(msg)) return 'tile-failure';
  if (/Invalid PDF|Failed to parse PDF|No PDF header|password/i.test(msg)) return 'pdf-parse';
  if (/storage|GCS|bucket/i.test(msg)) return 'storage';
  if (/busy with other takeoffs|capacity/i.test(msg)) return 'capacity';
  return 'execution-error';
}

// ---------------------------------------------------------------------------
// Model cost estimate (labelled estimate; rates per 1M tokens, Vertex
// global, Dec 2026 price pages — see pr76/model A/B notes).
// ---------------------------------------------------------------------------

const MODEL_RATES_USD_PER_M: Record<string, { input: number; output: number }> = {
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5 },
  'gemini-3.8-flash': { input: 1.5, output: 7.5 },
  'gemini-3.5-flash': { input: 1.5, output: 9 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5 },
  'gemini-helium': { input: 1.5, output: 7.5 },
  'gemini-4-neon': { input: 3, output: 15 },
  'gemini-4-carbon': { input: 4, output: 20 },
  'gemini-4-argon': { input: 4, output: 20 },
};

export interface ModelCostEstimate {
  model: string;
  promptTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
  llmCalls: number;
  /** Null when the model has no rate-card entry — never guessed. */
  estimatedUsd: number | null;
}

export function estimateModelCosts(
  byModel: Record<string, ModelUsageBucket> | undefined
): { perModel: ModelCostEstimate[]; totalEstimatedUsd: number | null } {
  if (!byModel) return { perModel: [], totalEstimatedUsd: null };
  const perModel = Object.values(byModel).map((b) => {
    const rate = MODEL_RATES_USD_PER_M[b.model];
    const estimatedUsd = rate
      ? (b.promptTokens * rate.input +
          (b.outputTokens + b.thoughtsTokens) * rate.output) /
        1_000_000
      : null;
    return {
      model: b.model,
      promptTokens: b.promptTokens,
      outputTokens: b.outputTokens,
      thoughtsTokens: b.thoughtsTokens,
      llmCalls: b.llmCalls,
      estimatedUsd,
    };
  });
  const totalEstimatedUsd = perModel.every((m) => m.estimatedUsd !== null)
    ? perModel.reduce((sum, m) => sum + (m.estimatedUsd ?? 0), 0)
    : null;
  return { perModel, totalEstimatedUsd };
}

/** Kill-switch state of every registered specialist, for logs/bundle. */
export function specialistKillSwitchState(
  env: Record<string, string | undefined> = process.env
): Record<string, { killSwitchEnv: string; disabled: boolean }> {
  const out: Record<string, { killSwitchEnv: string; disabled: boolean }> = {};
  for (const entry of SPECIALIST_REGISTRY) {
    out[entry.id] = {
      killSwitchEnv: entry.killSwitchEnv,
      disabled: isSpecialistDisabled(entry.id, env),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Debug bundle
// ---------------------------------------------------------------------------

export interface DebugBundle {
  schema: 1;
  jobId: string;
  fileName?: string;
  generatedAt: string;
  /** How to read this bundle (the debug runbook, in-band). */
  howToDebug: string[];
  job: {
    status: string;
    stage: string;
    elapsedMs: number;
    lastProgressAt: string;
    failure?: { kind: FailureKind; message: string };
  };
  stageTimings: StageTiming[];
  events: JobLogEvent[];
  decisions: DebugDecision[];
  specialists: {
    firings: TakeoffFacts['diagnostics'] extends { specialists?: infer S } ? S : unknown;
    killSwitches: ReturnType<typeof specialistKillSwitchState>;
  };
  diagnostics: TakeoffFacts['diagnostics'] | null;
  transcript: TakeoffFacts['transcript'] | null;
  facts: Omit<TakeoffFacts, 'transcript' | 'diagnostics'> | null;
  pricing: {
    withheld: ExtractionResult['withheld'];
    warnings: string[];
    /** Rows that carry no price, with the reason the bundle can prove. */
    blankPriceRows: { description: string; reason: string }[];
    /** JF/valve/BFP priced as regular manholes — NOT blank (PR82). */
    proxyPricedRows: { description: string; reason: string }[];
    entityCounts: {
      manholes: number;
      sewers: number;
      watermain: number;
      watermainSpecials: number;
      watermainValves: number;
    };
  } | null;
  audit: { warnings: string[]; withheld: ExtractionResult['withheld'] } | null;
  workbook: {
    templateType?: string;
    /** Cached SUMMARY-sheet numeric cells after server-side recalc. */
    summaryCells: Record<string, number>;
    summaryErrors: string[];
  };
  modelUsage: {
    cost: TakeoffFacts['cost'] | null;
    estimate: ReturnType<typeof estimateModelCosts>;
    /** PR84 per-call role/model/duration/tokens/tiles + per-role summary. */
    callTimings: CallTiming[];
    callTimingSummary: CallTimingSummary;
  };
}

const HOW_TO_DEBUG = [
  'Start with job.failure / events (severity ERROR/WARNING) for why it died or degraded.',
  'diagnostics.locator + diagnostics.pages: which sheets were read and how each was routed/classified.',
  'diagnostics.tiles: planned vs rendered vs transcribed vs missing/degenerate — capture loss lives here.',
  'transcript: verbatim per-tile callouts — if an element is absent here, it is a capture miss, not grammar.',
  'decisions: every drop/merge/clamp/pricing decision with its reason, in order.',
  'facts vs pricing.withheld: what was read vs what pricing defaulted/derived/left blank (blankPriceRows).',
  'specialists.firings + killSwitches: which specialists fired and which were switched off.',
  'stageTimings + events job.heartbeat: where time went; a frozen job stops heartbeating in one stage.',
  'modelUsage.estimate: per-model tokens/calls and estimated USD (rate card in observability.ts).',
  'modelUsage.callTimings: per-call role/model/durationMs/tokens/tiles — where extracting wall-clock went.',
];

export function buildDebugBundle(input: {
  ctx: JobDebugContext;
  status: string;
  facts?: TakeoffFacts;
  extraction?: ExtractionResult;
  workbookSummaryCells?: Record<string, number>;
  workbookSummaryErrors?: string[];
}): DebugBundle {
  const { ctx, facts, extraction } = input;
  // Close the open stage timing for the record.
  const now = Date.now();
  const stageTimings = ctx.stageTimings.map((t) =>
    t.endedAt === undefined
      ? { ...t, endedAt: new Date(now).toISOString(), durationMs: now - Date.parse(t.startedAt) }
      : t
  );
  const priceFlags = chamberPriceFlags((extraction?.manholes ?? []).map((m) => m.description));
  const blankPriceRows = priceFlags.blank.map((description) => ({
    description,
    reason: 'chamber/OGS row: supplier-quoted per SME policy — blank price + withheld question',
  }));
  const proxyPricedRows = priceFlags.proxyPriced.map((description) => ({
    description,
    reason: 'manhole-proxy priced in CHAMBERS section — confirm supplier price, not blank',
  }));
  const { transcript, diagnostics, ...factsRest } = facts ?? ({} as TakeoffFacts);
  return {
    schema: 1,
    jobId: ctx.jobId,
    fileName: ctx.fileName,
    generatedAt: new Date(now).toISOString(),
    howToDebug: HOW_TO_DEBUG,
    job: {
      status: input.status,
      stage: ctx.currentStage,
      elapsedMs: now - ctx.startedAtMs,
      lastProgressAt: new Date(ctx.lastProgressAtMs).toISOString(),
      ...(ctx.failure ? { failure: ctx.failure } : {}),
    },
    stageTimings,
    events: ctx.events,
    decisions: ctx.decisions,
    specialists: {
      firings: (diagnostics?.specialists ?? null) as DebugBundle['specialists']['firings'],
      killSwitches: specialistKillSwitchState(),
    },
    diagnostics: diagnostics ?? null,
    transcript: transcript ?? null,
    facts: facts ? factsRest : null,
    pricing: extraction
      ? {
          withheld: extraction.withheld,
          warnings: extraction.warnings,
          blankPriceRows,
          proxyPricedRows,
          entityCounts: {
            manholes: extraction.manholes.length,
            sewers: extraction.sewers.length,
            watermain: extraction.watermain.length,
            watermainSpecials: extraction.watermainSpecials.length,
            watermainValves: extraction.watermainValves.length,
          },
        }
      : null,
    audit: extraction
      ? { warnings: extraction.warnings, withheld: extraction.withheld }
      : null,
    workbook: {
      templateType: extraction?.templateType,
      summaryCells: input.workbookSummaryCells ?? {},
      summaryErrors: input.workbookSummaryErrors ?? [],
    },
    modelUsage: {
      cost: facts?.cost ?? null,
      estimate: estimateModelCosts(facts?.cost?.byModel),
      callTimings: facts?.cost?.callTimings ?? [],
      callTimingSummary: summarizeCallTimings(facts?.cost?.callTimings),
    },
  };
}
