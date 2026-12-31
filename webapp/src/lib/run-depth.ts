/**
 * PR85 sewer run depth derivation (SME grouping + depth lane).
 *
 * SME: run depth is the average depth along the run. For a linear grade
 * that is the mean of the two endpoint pipe depths (rim/top grade minus
 * the invert of THAT pipe at each end), rounded to the nearest 0.1m —
 * the precision desired sheets carry (35/36 corpus sheets 1dp).
 *
 * Corpus proof (pr85 census, 279 desired runs with both endpoints on the
 * MANHOLES sheet): mean of endpoint depths with the CBMH +0.3 sump
 * removed gives MAE 0.155 / 65% exact-to-1dp; excluding chamber/OGS
 * endpoints MAE 0.114 / 67% exact. A 1.5m floor for insulated/shallow
 * runs was tested against the same corpus and REJECTED (INS MAE
 * 0.202 -> 0.250, exact 21/42 -> 13/42): Keele's flat-1.5 insulated
 * branch is per-job estimator judgement, not a general rule, so no
 * floor is applied — shallow derived depths stay visible in AUDIT.
 *
 * Endpoint pipe depth, in order:
 *   1. rim - invert from read elevations (low invert; facts carry no
 *      per-pipe directional invert, and the census fit above is on the
 *      low-invert structure depth, so that is what is priced);
 *   2. stated structure depth, minus the 0.3 CBMH/DCBMH sump (the sump
 *      is below the pipe — it is not pipe depth).
 * Chamber/OGS/JF/valve/BFP unit depths are excluded: they are not pipe
 * depths (Keele JF 4.3 vs its 2.6 interconnect runs). When only one
 * endpoint resolves (PL/CB/WYE/CONN/plug terminus, chamber other end),
 * that endpoint alone is used, as the census single-endpoint cases do
 * (CTRL-PL 2.69 -> 2.7, MH 10-CB 12 1.05 -> 1.1). Ambiguous tokens
 * (same label in both systems) and dimension-only labels
 * ("16m-375mm STM") resolve nothing: the caller falls back to the
 * flagged 1.5m default.
 */
import { normalizeLabel } from './compare-facts';
import { isManholeProxyChamber } from './chamber-ogs';

export interface DepthStructure {
  description: string;
  topElevation: number | null;
  lowInvert: number | null;
  highInvert: number | null;
  depth: number | null;
  structureType?: string | null;
}

export interface RunDepthDerivation {
  /** Rounded to nearest 0.1m. */
  depth: number;
  /** Endpoint descriptions actually used (1 = single-endpoint). */
  endpoints: string[];
  /** Unrounded endpoint pipe depths, parallel to `endpoints`. */
  endpointDepths: number[];
}

/**
 * Canonical endpoint tokens of a run label / structure description.
 * Qualifiers (CTL/CTRL, SAN/STM) are stripped so "CTRL MH 11-PL.",
 * "CTL MH 11" and "MH 11" join, and letter-numbered structures
 * ("MH A", sanitary) tokenize despite carrying no digit. Dimension
 * labels ("16m-375mm STM") and termini (PL/WYE/CONN/TANK) yield none.
 */
export function canonicalToken(label: string): string {
  return normalizeLabel(label)
    .replace(/^(SAN|STM)(CTL|CTRL)?(?=MH|CBMH|DCBMH|CB)/, '')
    .replace(/^(CTL|CTRL)(?=MH)/, '');
}

export function endpointTokens(runLabel: string): string[] {
  let s = (runLabel || '').toUpperCase();
  s = s.replace(/\bC\/W.*$/, '').replace(/\/.*$/, '').replace(/\bTO\b/g, '-');
  const parts = s.split('-').map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return [];
  const tokens = parts
    .map(canonicalToken)
    .filter((t) => /^(DDICB|DCBMH|CBMH|DICB|DCB|CB|MH|JF|HS|HW|OS|EF|OGS|STC)\d/.test(t) || /^MH[A-Z]$/.test(t));
  return Array.from(new Set(tokens));
}

const CHAMBER_UNIT = /CULTEC|STORMTECH|CHAMBER|JELLYFISH|\bOGS\b|\bJF\b/i;

/** Pipe depth at one structure, or null when it cannot be known. */
export function endpointPipeDepth(st: DepthStructure): number | null {
  if (st.structureType === 'CHAMBER' || st.structureType === 'OGS') return null;
  if (isManholeProxyChamber(st.description) || CHAMBER_UNIT.test(st.description)) return null;
  const inv =
    st.lowInvert !== null && st.highInvert !== null
      ? Math.min(st.lowInvert, st.highInvert)
      : st.lowInvert ?? st.highInvert;
  if (st.topElevation !== null && inv !== null && inv !== undefined) {
    const d = st.topElevation - inv;
    return d > 0 && d <= 15 ? d : null;
  }
  if (st.depth !== null && st.depth > 0) {
    // Stated depth includes the CBMH sump; pipe depth does not.
    const d = st.depth - (/CBMH/i.test(st.description) ? 0.3 : 0);
    return d > 0 && d <= 15 ? d : null;
  }
  return null;
}

/**
 * Derive a run's depth from its endpoint structures, or null when the
 * label names no resolvable endpoint (caller applies the flagged
 * default). Pure and deterministic.
 */
export function deriveRunDepth(
  runLabel: string,
  structures: readonly DepthStructure[]
): RunDepthDerivation | null {
  const tokens = endpointTokens(runLabel);
  if (tokens.length === 0) return null;

  const byToken = new Map<string, DepthStructure[]>();
  for (const st of structures) {
    const t = canonicalToken(st.description);
    if (!t) continue;
    const arr = byToken.get(t) ?? [];
    arr.push(st);
    byToken.set(t, arr);
  }

  const endpoints: string[] = [];
  const endpointDepths: number[] = [];
  for (const token of tokens) {
    const matches = byToken.get(token) ?? [];
    // Ambiguous token (same label claimed by 2+ structures, e.g. storm
    // and sanitary MH 1): never guess which network this run is in.
    if (matches.length > 1) return null;
    if (matches.length === 0) continue; // CB/WYE/CONN/PL terminus
    const d = endpointPipeDepth(matches[0]);
    if (d === null) continue; // chamber unit depth / no elevations
    endpoints.push(matches[0].description);
    endpointDepths.push(Math.round(d * 100) / 100);
  }
  if (endpointDepths.length === 0) return null;
  const mean = endpointDepths.reduce((a, b) => a + b, 0) / endpointDepths.length;
  return {
    depth: Math.max(0.1, Math.round(mean * 10) / 10),
    endpoints,
    endpointDepths,
  };
}
