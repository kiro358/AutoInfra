/**
 * PR88 S14 endpoint capture.
 *
 * Dimension-only sewer labels ("16m-375mm STM") leave PR85 run-depth
 * derivation and traversal ordering dormant: endpoints exist only in the
 * runLabel string. S14 asks the vision model, in ONE dedicated pass over
 * the servicing-page tiles (S12 mould), which structures each drawn sewer
 * run connects, then joins those reads to extracted runs fail-closed:
 * a run is relabelled "MH 10-MH 9" only when exactly one vision read
 * matches it on length+diameter (+system when stated) AND both endpoint
 * tokens resolve to captured structures (or a known terminus). Anything
 * ambiguous stays dimension-only and flagged. Stated endpoint labels are
 * never overwritten.
 */
import { canonicalToken, endpointTokens } from './run-depth';
import type { SewerFact, StructureFact, TakeoffFacts } from './types';

export const ENDPOINT_CAPTURE_ID = 'S14-endpoint-capture';

export function isEndpointCaptureDisabled(): boolean {
  const v = (process.env.DISABLE_ENDPOINT_CAPTURE || '').trim().toLowerCase();
  return v !== '' && v !== 'false' && v !== '0' && v !== 'no';
}

export interface EndpointRead {
  from: string;
  to: string;
  lengthM: number | null;
  diameterMm: number | null;
  system: 'STM' | 'SAN' | null;
}

export function endpointCaptureNeeded(facts: TakeoffFacts): boolean {
  if (isEndpointCaptureDisabled()) return false;
  const dimensionOnly = facts.sewers.filter(
    (s) => !s.isLineItem && endpointTokens(s.runLabel).length === 0 && s.length !== null && s.pipeDiameter !== null,
  );
  return dimensionOnly.length >= 2 && facts.structures.length >= 2;
}

export function buildEndpointPrompt(projectName: string, page: number, tileCount: number, cols: number, rows: number): string {
  return [
    `You are reading a civil servicing drawing (project: ${projectName}, sheet page ${page}).`,
    `The ${tileCount} images are overlapping tiles of ONE sheet in row-major order (${cols} columns x ${rows} rows).`,
    'For every drawn SEWER pipe run (storm STM or sanitary SAN) whose callout states a length and diameter (e.g. "15.15m - 375mm PVC STM @ 0.40%"), identify the two structures/endpoints the pipe physically connects, by tracing the pipe line on the drawing to the structure symbols at each end.',
    'Endpoint names are the structure labels as drawn (e.g. "MH 10", "CBMH 6", "CB 7", "CTRL MH 11", "SAN MH A", "JF 4", "TANK", "PL", "WYE", "C.O.").',
    'Rules: only report a run when you can see BOTH ends of its pipe; never guess an endpoint from proximity alone; if either end is unclear, omit the run. Do not report watermain, city-scope ("BY CITY OF") runs, or runs without a stated length+diameter callout. Report each physical run once even if it appears in multiple tiles.',
    'Reply with JSON only: {"runs":[{"from":"MH 10","to":"MH 9","lengthM":15.15,"diameterMm":375,"system":"STM"}]}. system is "STM", "SAN", or null.',
  ].join('\n');
}

export function parseEndpointResponse(json: unknown): EndpointRead[] {
  const runs = (json as { runs?: unknown })?.runs;
  if (!Array.isArray(runs)) return [];
  const out: EndpointRead[] = [];
  for (const r of runs) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const from = typeof o.from === 'string' ? o.from.trim() : '';
    const to = typeof o.to === 'string' ? o.to.trim() : '';
    if (!from || !to || canonicalToken(from) === canonicalToken(to)) continue;
    const lengthM = typeof o.lengthM === 'number' && o.lengthM > 0 ? o.lengthM : null;
    const diameterMm = typeof o.diameterMm === 'number' && o.diameterMm > 0 ? Math.round(o.diameterMm) : null;
    const system = o.system === 'STM' || o.system === 'SAN' ? o.system : null;
    out.push({ from, to, lengthM, diameterMm, system });
  }
  return out;
}

const TERMINUS = /^(PL|WYE|CONN|TANK|CO|PLUG|RL|BLDG|OUTLET|HEADWALL|HW|OS)\d*$/;

function systemOf(run: SewerFact): 'STM' | 'SAN' | null {
  if (/\bSAN\b/i.test(run.runLabel)) return 'SAN';
  if (/\bSTM\b/i.test(run.runLabel)) return 'STM';
  return null;
}

function readMatchesRun(read: EndpointRead, run: SewerFact): boolean {
  if (read.lengthM === null || read.diameterMm === null) return false;
  if (run.length === null || run.pipeDiameter === null) return false;
  if (read.diameterMm !== run.pipeDiameter) return false;
  // Extracted length is rounded UP to nearest metre (SME); stated length
  // must sit in (length-1, length] allowing read rounding slack.
  if (!(read.lengthM > run.length - 1.15 && read.lengthM <= run.length + 0.15)) return false;
  const sys = systemOf(run);
  if (sys && read.system && sys !== read.system) return false;
  return true;
}

export interface EndpointOutcome {
  facts: TakeoffFacts;
  fired: number;
  ambiguous: number;
}

/**
 * Join vision endpoint reads to dimension-only runs. Pure; returns new
 * facts. Relabelled runs keep /INS. suffix and gain AUDIT provenance via
 * warnings + source producer stamp. Ambiguous/unmatched stay as-is.
 */
export function applyEndpointReads(facts: TakeoffFacts, reads: EndpointRead[]): EndpointOutcome {
  if (isEndpointCaptureDisabled() || reads.length === 0) return { facts, fired: 0, ambiguous: 0 };
  const structureTokens = new Map<string, StructureFact[]>();
  for (const st of facts.structures) {
    const t = canonicalToken(st.description);
    if (!t) continue;
    const arr = structureTokens.get(t) ?? [];
    arr.push(st);
    structureTokens.set(t, arr);
  }
  const endpointOk = (label: string): boolean => {
    const t = canonicalToken(label);
    if (TERMINUS.test(t)) return true;
    const matches = structureTokens.get(t) ?? [];
    return matches.length === 1;
  };

  // Dedupe identical reads (tile overlap repeats).
  const seen = new Set<string>();
  const uniq = reads.filter((r) => {
    const k = [canonicalToken(r.from), canonicalToken(r.to)].sort().join('-') + `|${r.lengthM}|${r.diameterMm}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  let fired = 0;
  let ambiguous = 0;
  const usedReads = new Set<number>();
  const warnings = [...(facts.warnings ?? [])];
  const sewers = facts.sewers.map((run) => {
    if (run.isLineItem || endpointTokens(run.runLabel).length > 0) return run;
    const candidates = uniq
      .map((read, i) => ({ read, i }))
      .filter(({ read, i }) => !usedReads.has(i) && readMatchesRun(read, run) && endpointOk(read.from) && endpointOk(read.to));
    if (candidates.length === 0) return run;
    if (candidates.length > 1) {
      ambiguous++;
      return run;
    }
    const { read, i } = candidates[0];
    usedReads.add(i);
    fired++;
    const ins = /\/\s*INS/i.test(run.runLabel) ? ' /INS.' : '';
    const label = `${read.from.toUpperCase()}-${read.to.toUpperCase()}${ins}`;
    warnings.push(
      `S14 endpoint capture: "${run.runLabel}" relabelled "${label}" (vision read ${read.lengthM}m-${read.diameterMm}mm${read.system ? ' ' + read.system : ''}; verify endpoints on drawing).`,
    );
    return {
      ...run,
      runLabel: label,
      source: { ...(run.source ?? { method: 'derived' as const }), producer: ENDPOINT_CAPTURE_ID },
    };
  });
  if (ambiguous > 0) {
    warnings.push(`S14 endpoint capture: ${ambiguous} run(s) had multiple candidate endpoint reads — left dimension-only (fail-closed).`);
  }
  return { facts: { ...facts, sewers, warnings }, fired, ambiguous };
}
