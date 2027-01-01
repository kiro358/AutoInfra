/**
 * perf-wins.ts — PR84 safe perf/cost wins (profile: pr84_work/profile.md).
 *
 * Pure helpers only; extraction.ts owns the call sites. Every win here is
 * env-revertible and score-neutral by construction:
 *
 * 1. Batch concurrency default 3 -> 6. deploy.yml sets BATCH_TILES=4 but
 *    does NOT set BATCH_CONCURRENCY, so the code default IS prod: 12 tiles
 *    in flight -> 24. Keele 15 batches go 5 waves -> 3, Uxbridge 12 -> 2.
 *    An explicit BATCH_CONCURRENCY env still wins (revert = set it to 3).
 *    (BATCH_TILES code default is NOT changed: deploy pins it to 4, so a
 *    code change would be dead in prod and only drift eval from prod.)
 *
 * 2. S12 Route B gate. PR77 shelf (#105) put the v1 raster grounding
 *    pass behind ENABLE_WM_GEOMETRY_ROUTE_B=true (default off) after it
 *    failed its +-10% WM-length bar; PR84 restored that gate after a
 *    rebase clobbered it. PR90 v2 (endpoint-anchored shared-trench
 *    model, fact-verified >=3 calibration refs at spread <=7%,
 *    tee-aware duplicate guard) re-enables Route B by default so its
 *    verdict bar (>=3 Keele live runs per-diameter +-10%) can be proven
 *    live; kill = DISABLE_WM_GEOMETRY_ROUTE_B or
 *    ENABLE_WM_GEOMETRY_ROUTE_B=false. If the bar fails, the shelf
 *    condition (exact 'true' only) is restored in a follow-up, as #105.
 *    DISABLE_WM_GEOMETRY still kills all of S12.
 *
 * 3. Blank-tile batch skip. Census (2026-12-31, Keele 60 + Uxbridge 48
 *    tiles vs pr80 transcripts): zero-block tiles are NOT blank — ink
 *    fraction (min-channel < 200) runs 3.0-16.0%, and the minimum ink on
 *    any NONZERO-block tile is 3.18%. So ink cannot predict zero yield on
 *    these sheets and this skip saves $0 there (Keele page 3 is a dense
 *    drawing with no servicing annotations — a locator-admission issue,
 *    not a blank-tile one). The threshold below (0.005% ≈ 128 dark px on
 *    a 1600px tile, ~600x under the census minimum) only ever fires on a
 *    physically blank tile, which cannot carry a legible annotation.
 *    Only WHOLE batches skip, so tile numbering/offsets/cache keys of
 *    every sent batch are byte-identical to today. Kill:
 *    DISABLE_BLANK_TILE_SKIP.
 *
 * 4. Per-call timing records (role/model/duration/tokens/tiles) so the
 *    next profile measures instead of inferring. Recorded on
 *    facts.cost.callTimings (debug bundle modelUsage) and as structured
 *    log events at the call site.
 */

/** PR84: transcription/single/watermain batch concurrency default. */
export const DEFAULT_BATCH_CONCURRENCY = 6;

export function resolveBatchConcurrency(
  env: Record<string, string | undefined> = process.env,
): number {
  const n = Number(env.BATCH_CONCURRENCY);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_BATCH_CONCURRENCY;
}

/**
 * S12 Route B (raster grounding pass) enable gate — PR90 v2: on by
 * default, kill switch DISABLE_WM_GEOMETRY_ROUTE_B (any truthy value)
 * or ENABLE_WM_GEOMETRY_ROUTE_B=false. See header note 2.
 */
export function isWmGeometryRouteBEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if ((env.ENABLE_WM_GEOMETRY_ROUTE_B ?? '').trim().toLowerCase() === 'false') return false;
  const kill = (env.DISABLE_WM_GEOMETRY_ROUTE_B ?? '').trim().toLowerCase();
  return kill === '' || kill === 'false' || kill === '0' || kill === 'no';
}

/** Ink fraction (dark pixels / sampled pixels) under which a tile is
 *  physically blank. See census note in the module header. */
export const BLANK_TILE_INK_MAX_FRACTION = 0.00005;

export function isBlankTileSkipDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const v = env.DISABLE_BLANK_TILE_SKIP;
  if (v === undefined) return false;
  const t = v.trim().toLowerCase();
  return t !== '' && t !== 'false' && t !== '0' && t !== 'no';
}

export interface BlankBatchPlan {
  /** Batch indexes (into the caller's batch list) that are all-blank. */
  skipBatches: Set<number>;
  /** Tiles inside skipped batches. */
  skippedTiles: number;
  /** Individual blank tiles anywhere (diagnostics, even when their
   *  batch still sends because a sibling tile has ink). */
  blankTiles: number;
}

/**
 * Decide which transcription batches are entirely blank. `inkFractions`
 * is per-tile in flat tile order (null = ink unknown -> never blank,
 * fail-open to sending). Batches are consecutive `batchTiles` slices,
 * exactly as extraction.ts builds them; a partial last batch can skip.
 */
export function planBlankBatchSkips(
  inkFractions: readonly (number | null)[] | null | undefined,
  batchTiles: number,
  disabled: boolean,
): BlankBatchPlan {
  const plan: BlankBatchPlan = { skipBatches: new Set(), skippedTiles: 0, blankTiles: 0 };
  if (!inkFractions || batchTiles <= 0) return plan;
  const isBlank = (i: number): boolean => {
    const ink = inkFractions[i];
    return ink != null && ink < BLANK_TILE_INK_MAX_FRACTION;
  };
  for (let i = 0; i < inkFractions.length; i++) if (isBlank(i)) plan.blankTiles++;
  if (disabled) return plan;
  for (let start = 0, bi = 0; start < inkFractions.length; start += batchTiles, bi++) {
    const end = Math.min(start + batchTiles, inkFractions.length);
    let allBlank = end > start;
    for (let i = start; i < end && allBlank; i++) allBlank = isBlank(i);
    if (allBlank) {
      plan.skipBatches.add(bi);
      plan.skippedTiles += end - start;
    }
  }
  return plan;
}

/** One model call's timing + usage (PR84 instrumentation). */
export interface CallTiming {
  role: string;
  model: string;
  /** Wall duration of the call attempt (stream consumption included;
   *  for one-shot calls wrapped in callWithRetry, retry backoff too). */
  durationMs: number;
  promptTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
  /** Image tiles in the request, when the call is tiled. */
  tiles?: number;
}

export interface CallTimingSummary {
  calls: number;
  totalDurationMs: number;
  byRole: Record<string, { calls: number; durationMs: number; maxDurationMs: number }>;
}

export function summarizeCallTimings(
  timings: readonly CallTiming[] | null | undefined,
): CallTimingSummary {
  const summary: CallTimingSummary = { calls: 0, totalDurationMs: 0, byRole: {} };
  for (const t of timings ?? []) {
    summary.calls++;
    summary.totalDurationMs += t.durationMs;
    const bucket = (summary.byRole[t.role] ??= { calls: 0, durationMs: 0, maxDurationMs: 0 });
    bucket.calls++;
    bucket.durationMs += t.durationMs;
    bucket.maxDurationMs = Math.max(bucket.maxDurationMs, t.durationMs);
  }
  return summary;
}
