/**
 * PR97 Batch B — dedupe/scope exact-formula guards.
 *
 * Every rule here is deterministic and provenance-visible (Kiro's
 * exact-formula constraint): a label relationship, an evidence-label
 * classification, or an identical-row identity — never a prior, median,
 * or ratio. Each function returns what it removed/merged so callers can
 * warn loudly; nothing is dropped silently.
 *
 * Audit basis: free_wins_audit.md items 2/3/4/15 (46-project baseline).
 *  - CB scope leaks: 129 plain CB1–40 enumeration (invert/grate-context
 *    subset = 5 SINGLE + 1 DOUBLE = truth) and 094 EX-hash schedule
 *    (hash-form numbers that also appear EX-hash are existing; the
 *    non-hash plan labels CB 1/2/3A = truth 3).
 *  - False hydrants: EX/REMOVE-only transcript evidence (058/069/108)
 *    and identical-row duplicates across routes (063 HYDRANT ASSEMBLY
 *    qty 1+1, truth 1; 154 tee duplicates). No-evidence hydrants are a
 *    policy call and are NOT dropped here.
 *  - Structure fingerprint+suffix duplicates (132: MH 101 / MH 101-2400M
 *    etc., 5 extra rows). Fingerprint alone is insufficient — MH 101C /
 *    MH 102C share a fingerprint and both exist in truth — so the label
 *    relationship is the discriminator.
 *  - Prefix-variant enumeration duplicates: bare MH n vs SAN/CTL MH n
 *    where one variant carries no invert/depth/diameter (056 ×16).
 *    Both-priced pairs are legit storm+sanitary (146) and never merge.
 *  - Impossible diameter: `15*11.25 BEND` (079) — a bend angle read as
 *    a diameter. No watermain fitting in the corpus is under 50mm.
 */
import { normalizeLabel } from './compare-facts';
import { StructureFact, CatchbasinGroupFact } from './types';

// ---------------------------------------------------------------------------
// Structure fingerprint + label-suffix duplicates (132)
// ---------------------------------------------------------------------------

const isSan = (description: string): boolean => /^\s*SAN(?:ITARY)?\b/i.test(description);

/** Compact label with the storm qualifier stripped (SAN stays a namespace). */
function compactLabel(description: string): string {
  return description
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^(?:STORM|STM|ST)(?=(?:DDICB|DCBMH|CBMH|DICB|DCB|CB|MH|HS|HW|OS)\d)/, '');
}

interface LabelParts { kind: string; num: string; suffix: string }
function labelParts(compact: string): LabelParts | null {
  const m = /^([A-Z]+)(\d+)([A-Z]*)$/.exec(compact);
  return m ? { kind: m[1], num: m[2], suffix: m[3] } : null;
}

/** True when `longer` is `shorter` with exactly one digit inserted. */
function oneDigitInsertion(shorter: string, longer: string): boolean {
  if (longer.length !== shorter.length + 1) return false;
  let i = 0;
  let skipped = false;
  for (let j = 0; j < longer.length; j++) {
    if (i < shorter.length && longer[j] === shorter[i]) { i++; continue; }
    if (skipped) return false;
    skipped = true;
  }
  return i === shorter.length;
}

/**
 * The label relationship that marks `variant` as a re-read of `base`:
 *  - diameter suffix: MH101-2400M is MH 101 with its 2400mm diameter
 *    concatenated (the stated suffix must equal the structure diameter);
 *  - single-digit insertion into a 3+-digit number: CBMH1035 / CBMH1032 /
 *    MH1041 re-reads of CBMH 103 / CBMH 102 / MH 104. The 3-digit floor
 *    keeps short numbering (MH 11 vs MH 111) out — indistinguishable
 *    from legit numbering there.
 * Same kind and same trailing letters are required, so the legit twins
 * MH 101C / MH 102C (substitution, not insertion) never relate, and
 * MH 101 / MH 101A (letter suffix) never relate.
 */
export function isSuffixVariantLabel(base: StructureFact, variant: StructureFact): boolean {
  if (isSan(base.description) !== isSan(variant.description)) return false;
  const b = compactLabel(base.description);
  const v = compactLabel(variant.description);
  if (b === v) return false;
  // Diameter suffix: variant compact = base compact + diameter + 'M'.
  if (variant.diameter != null && variant.diameter > 0 && v === `${b}${variant.diameter}M`) {
    return true;
  }
  const bp = labelParts(b);
  const vp = labelParts(v);
  if (!bp || !vp) return false;
  if (bp.kind !== vp.kind || bp.suffix !== vp.suffix) return false;
  if (bp.num.length < 3) return false;
  return oneDigitInsertion(bp.num, vp.num);
}

/** Identical measured fingerprint: rim, low invert and diameter all read
 *  and equal; depth/high invert equal whenever both rows state them. */
function sameFingerprint(a: StructureFact, b: StructureFact): boolean {
  if (a.topElevation == null || b.topElevation == null || a.topElevation !== b.topElevation) return false;
  if (a.lowInvert == null || b.lowInvert == null || a.lowInvert !== b.lowInvert) return false;
  if (!a.diameter || !b.diameter || a.diameter !== b.diameter) return false;
  if (a.depth != null && b.depth != null && a.depth !== b.depth) return false;
  if (a.highInvert != null && b.highInvert != null && a.highInvert !== b.highInvert) return false;
  return true;
}

const FILL_FIELDS = ['topElevation', 'lowInvert', 'highInvert', 'pipeOutDiameter', 'structureType', 'depth', 'diameter'] as const;

/**
 * Merge structure rows that are the same physical structure read twice:
 * identical (top, low invert, diameter) fingerprint AND one label is the
 * other plus a digit/diameter suffix (see isSuffixVariantLabel). The
 * base-label row survives; blank fields fill from the variant. A variant
 * matching two different bases is ambiguous and stays.
 */
export function mergeFingerprintSuffixDuplicates(structures: StructureFact[]): {
  structures: StructureFact[];
  merged: string[];
} {
  const removed = new Set<StructureFact>();
  const merged: string[] = [];
  for (const variant of structures) {
    const bases = structures.filter(
      (s) => s !== variant && !removed.has(s)
        && isSuffixVariantLabel(s, variant) && sameFingerprint(s, variant),
    );
    if (bases.length !== 1) continue;
    const base = bases[0];
    // A base that is itself a variant of another row is handled when its
    // own turn comes only if it was not removed; chains collapse onto
    // the shortest label because insertion/dia-suffix only lengthens.
    for (const k of FILL_FIELDS) {
      if ((base as any)[k] == null && (variant as any)[k] != null) (base as any)[k] = (variant as any)[k];
    }
    removed.add(variant);
    merged.push(`${variant.description} → ${base.description}`);
  }
  if (merged.length === 0) return { structures, merged };
  return { structures: structures.filter((s) => !removed.has(s)), merged };
}

// ---------------------------------------------------------------------------
// Prefix-variant enumeration duplicates (056/154/069/164; legit pair 146)
// ---------------------------------------------------------------------------

function prefixClass(description: string): string {
  const u = description.trim().toUpperCase();
  if (/^SAN(?:ITARY)?\b/.test(u)) return 'SAN';
  if (/^(?:STORM|STM|ST)\b/.test(u) || /^STMH\b/.test(u)) return 'STM';
  if (/^(?:CTL|CTRL|CONTROL)\b/.test(u)) return 'CTL';
  return 'BARE';
}

/** A row that cannot price: no invert, no depth, no diameter (a rim-only
 *  enumeration mention). */
function isEnumerationOnly(s: StructureFact): boolean {
  return s.lowInvert == null && !s.depth && !s.diameter;
}
/** A row carrying a priced reading: an invert plus rim or depth. */
function isPricedForm(s: StructureFact): boolean {
  return s.lowInvert != null && (s.depth != null || s.topElevation != null);
}

/**
 * The same structure formed as bare `MH n` and `SAN/CTL MH n`: where
 * exactly one variant is priced and every other variant is
 * enumeration-only, the enumeration rows merge into the priced row.
 * Two priced forms are legit storm+sanitary twins (146 SAN MH 1–6 +
 * MH 1–6, both in truth) and never merge; an enumeration row beside
 * two priced forms is ambiguous and stays.
 */
export function mergePrefixVariantEnumeration(structures: StructureFact[]): {
  structures: StructureFact[];
  merged: string[];
} {
  const byNorm = new Map<string, StructureFact[]>();
  for (const s of structures) {
    // normalizeLabel strips SAN/STM/CTRL qualifiers but not CTL/CONTROL.
    const norm = normalizeLabel(s.description.replace(/^\s*(?:CTL|CTRL|CONTROL)\s+/i, ''));
    if (!norm) continue;
    (byNorm.get(norm) ?? byNorm.set(norm, []).get(norm)!).push(s);
  }
  const removed = new Set<StructureFact>();
  const merged: string[] = [];
  for (const rows of byNorm.values()) {
    if (rows.length < 2) continue;
    if (new Set(rows.map((s) => prefixClass(s.description))).size < 2) continue;
    const priced = rows.filter(isPricedForm);
    if (priced.length !== 1) continue;
    const keep = priced[0];
    for (const s of rows) {
      if (s === keep || !isEnumerationOnly(s)) continue;
      for (const k of FILL_FIELDS) {
        if ((keep as any)[k] == null && (s as any)[k] != null) (keep as any)[k] = (s as any)[k];
      }
      removed.add(s);
      merged.push(`${s.description} → ${keep.description}`);
    }
  }
  if (merged.length === 0) return { structures, merged };
  return { structures: structures.filter((s) => !removed.has(s)), merged };
}

// ---------------------------------------------------------------------------
// Identical special/valve rows + impossible diameters
// ---------------------------------------------------------------------------

function normalizedRowName(name: string): string {
  return name.toUpperCase().replace(/\s+/g, ' ').trim().replace(/\.$/, '');
}

/**
 * Identical fitting rows arriving via different routes (063: HYDRANT
 * ASSEMBLY qty 1+1, truth 1; 154: duplicate tee rows) merge to the MAX
 * quantity — the assemblers' own dedupe-by-name convention, applied at
 * reconcile where cross-route duplicates first meet. Truth carries one
 * row per fitting label; summing would double-count the overlap.
 */
export function mergeIdenticalRows<T extends { quantity: number }>(
  rows: T[],
  nameOf: (row: T) => string,
): { rows: T[]; merged: string[] } {
  const byName = new Map<string, T>();
  const merged: string[] = [];
  for (const row of rows) {
    const key = normalizedRowName(nameOf(row));
    const existing = byName.get(key);
    if (!existing) {
      byName.set(key, { ...row });
    } else {
      merged.push(`${nameOf(row)} x${row.quantity} → x${Math.max(existing.quantity, row.quantity)}`);
      existing.quantity = Math.max(existing.quantity, row.quantity);
    }
  }
  if (merged.length === 0) return { rows, merged };
  return { rows: [...byName.values()], merged };
}

/**
 * A watermain fitting diameter under 50mm is impossible — the corpus's
 * smallest fitting is 50mm. `15*11.25 BEND` (079) is a bend angle read
 * as a diameter. The first numeric token is the diameter in every
 * special/valve label form; for tee/reducer/tapping-sleeve forms the
 * second token is a diameter too (for bends it is the angle, exempt).
 */
export function impossibleDiaName(name: string): boolean {
  const first = /^(\d+(?:\.\d+)?)/.exec(name.trim());
  if (first && parseFloat(first[1]) > 0 && parseFloat(first[1]) < 50) return true;
  const pair = /^(\d+)\s*[*x×]\s*(\d+)\s*(?:TEE|REDUCER|T\.S)/i.exec(name.trim());
  if (pair && (parseInt(pair[1], 10) < 50 || parseInt(pair[2], 10) < 50)) return true;
  return false;
}

export function dropImpossibleDiaRows<T>(
  rows: T[],
  nameOf: (row: T) => string,
): { rows: T[]; dropped: string[] } {
  const dropped: string[] = [];
  const kept = rows.filter((row) => {
    if (!impossibleDiaName(nameOf(row))) return true;
    dropped.push(nameOf(row));
    return false;
  });
  return { rows: kept, dropped };
}

// ---------------------------------------------------------------------------
// Catchbasin scope: plain enumeration (129) + EX-hash schedule (094)
// ---------------------------------------------------------------------------

export interface CbOccurrence {
  type: CatchbasinGroupFact['type'];
  /** Normalized label key (normalizeLabel form, e.g. CB12, CB3A). */
  key: string;
  num: number | null;
  form: 'plain' | 'hash' | 'hyphen';
  status: 'existing' | 'proposed' | 'bare';
  /** The occurrence's block carries invert/grate context — a servicing
   *  callout, not a grading/schedule mention. */
  context: boolean;
  /** Enumeration cluster identity (tile or page the occurrence read on). */
  cluster: string;
}

/** A plain enumeration cluster: at least this many bare labels of one
 *  type on one tile/page, forming a near-complete numeric sequence.
 *  Corpus: 129's tile carries CB1–40 at density 1.00; the largest
 *  legit bare cluster elsewhere is 8 labels at density 0.33 (079). */
export const CB_ENUMERATION_MIN_LABELS = 15;
export const CB_ENUMERATION_MIN_DENSITY = 0.9;
/** EX-hash overlap needed before hash-form labels read as an existing
 *  schedule (094: 13 numbers appear both EX-hash and bare-hash). */
export const CB_EX_HASH_MIN_OVERLAP = 3;

export interface CbScopeAnalysis {
  /** Per type: label keys excluded from counting. */
  excluded: Map<CatchbasinGroupFact['type'], Set<string>>;
  /** Per type: surviving distinct-label count — the cap reconcile
   *  applies to a group another path counted from the enumeration. */
  caps: Map<CatchbasinGroupFact['type'], number>;
  reasons: string[];
}

/**
 * Decide which catchbasin labels are out of takeoff scope from the
 * occurrence evidence one assembler saw:
 *
 *  (a) Plain enumeration (129): one tile/page enumerates a long,
 *      near-complete bare sequence (CB 1…CB 40) while only a subset of
 *      labels carry invert/grate context or a proposed status. The
 *      context subset is the servicing scope (129: CB 1/2/4/5/6, truth
 *      5); bare-only labels are demoted to mentioned-not-counted, as
 *      the hyphenated S7 guard already does. No context subset, no
 *      demotion — a bare enumeration alone cannot tell scope.
 *  (b) EX-hash schedule (094): hash-form numbers that also appear as
 *      EX-hash are an existing-condition schedule. A bare-hash
 *      occurrence of such a number is existing; the label still counts
 *      when a plain plan occurrence (CB 1, CB 2, CB 3A) or a proposed
 *      hash occurrence (069 PROP. CB#1/#2) evidences it.
 */
export function analyzeCbScope(occurrences: CbOccurrence[]): CbScopeAnalysis {
  const excluded = new Map<CatchbasinGroupFact['type'], Set<string>>();
  const caps = new Map<CatchbasinGroupFact['type'], number>();
  const reasons: string[] = [];
  const types = [...new Set(occurrences.map((o) => o.type))];

  for (const type of types) {
    const occ = occurrences.filter((o) => o.type === type);
    const live = occ.filter((o) => o.status !== 'existing');
    const liveKeys = new Set(live.map((o) => o.key));
    const contextKeys = new Set(live.filter((o) => o.context).map((o) => o.key));
    const proposedKeys = new Set(live.filter((o) => o.status === 'proposed').map((o) => o.key));
    const drop = new Set<string>();

    // (a) plain enumeration clusters
    const clusters = new Map<string, Map<string, number | null>>();
    for (const o of live) {
      if (o.form !== 'plain' || o.status !== 'bare' || o.context) continue;
      const labels = clusters.get(o.cluster) ?? new Map<string, number | null>();
      if (!labels.has(o.key)) labels.set(o.key, o.num);
      clusters.set(o.cluster, labels);
    }
    for (const [cluster, labels] of clusters) {
      // Densest numeric window: outlier misreads on the same tile
      // (129's CB258.76 elevation read as CB258) must not dilute the
      // enumeration sequence CB1-40 itself.
      const nums = [...new Set([...labels.values()].filter((n): n is number => n != null))].sort((a, b) => a - b);
      let best = 0;
      let bestDensity = 0;
      for (let i = 0; i < nums.length; i++) {
        for (let j = i; j < nums.length; j++) {
          const count = j - i + 1;
          const density = count / (nums[j] - nums[i] + 1);
          if (density >= CB_ENUMERATION_MIN_DENSITY && count > best) { best = count; bestDensity = density; }
        }
      }
      if (best < CB_ENUMERATION_MIN_LABELS) continue;
      const scoped = new Set([...contextKeys, ...proposedKeys]);
      if (scoped.size === 0) continue;
      // Enumeration present + context subset: count the context subset
      // only. Every other bare label of the type (enumeration, T/G-only
      // grading mentions, elevation misreads) is out of servicing scope.
      const demoted = [...liveKeys].filter((k) => !scoped.has(k));
      if (demoted.length === 0) continue;
      for (const k of demoted) drop.add(k);
      reasons.push(
        `${type}: plain enumeration of ${best} bare labels on ${cluster} ` +
        `(density ${bestDensity.toFixed(2)}); only the ${scoped.size} invert/grate-context or ` +
        `proposed label(s) are in servicing scope — ${demoted.length} bare-only label(s) demoted`,
      );
    }

    // (b) EX-hash schedule
    const exHashNums = new Set(
      occ.filter((o) => o.form === 'hash' && o.status === 'existing' && o.num != null).map((o) => o.num!),
    );
    if (exHashNums.size > 0) {
      const hashBare = live.filter((o) => o.form === 'hash' && o.status === 'bare' && o.num != null);
      const overlapNums = new Set(hashBare.filter((o) => exHashNums.has(o.num!)).map((o) => o.num!));
      if (overlapNums.size >= CB_EX_HASH_MIN_OVERLAP) {
        // The overlap proves the hash schedule is an existing-condition
        // schedule, so every bare-hash label is a schedule label — even
        // numbers (094 CB#6/#8/#15) with no individual EX-hash block.
        const planKeys = new Set(
          live.filter((o) => o.form !== 'hash' || o.status === 'proposed').map((o) => o.key),
        );
        const demoted = [...new Set(hashBare.map((o) => o.key))].filter((k) => !planKeys.has(k));
        if (demoted.length > 0) {
          for (const k of demoted) drop.add(k);
          reasons.push(
            `${type}: ${overlapNums.size} hash-form number(s) also appear EX-hash (existing ` +
            `schedule); ${demoted.length} hash-only label(s) excluded, plan/proposed labels kept`,
          );
        }
      }
    }

    if (drop.size > 0) {
      excluded.set(type, drop);
      caps.set(type, [...liveKeys].filter((k) => !drop.has(k)).length);
    }
  }
  return { excluded, caps, reasons };
}

/** Invert/grate context in a catchbasin block's lines: an invert line
 *  (keyword or bare directional value) or a grate size. A T/G-only
 *  block is grading context, not servicing context (129 CB 3/10/18/22). */
export function cbBlockHasContext(lines: string[]): boolean {
  return lines.some((line) =>
    /\bINV(?:ERT)?\b/i.test(line)
    || /^\s*(?:NE|NW|SE|SW|N|S|E|W)\s+\d{2,3}\.\d/.test(line)
    || /\b\d{3,4}\s*(?:mm)?\s*x\s*\d{3,4}\s*(?:mm)?\b/i.test(line),
  );
}

/** Form/status of a raw catchbasin label occurrence, from its own text. */
export function cbOccurrenceForm(text: string): { form: CbOccurrence['form']; status: CbOccurrence['status'] } {
  const m = /(EX\.?|EXISTING|PROP(?:OSED)?\.?|PR\.?|NEW)?\s*(?:STM\s+|SAN\s+|STORM\s+)?(?:DDICB|DICB|DCB|CB)\s*(#|-)?\s*\d/i.exec(text);
  const statusWord = (m?.[1] ?? '').toUpperCase().replace(/\.$/, '');
  const status: CbOccurrence['status'] =
    statusWord === 'EX' || statusWord === 'EXISTING' ? 'existing'
    : statusWord ? 'proposed'
    : 'bare';
  const form: CbOccurrence['form'] = m?.[2] === '#' ? 'hash' : m?.[2] === '-' ? 'hyphen' : 'plain';
  return { form, status };
}

// ---------------------------------------------------------------------------
// Hydrant evidence (058/069/108 exact sub-fix; no-evidence stays policy)
// ---------------------------------------------------------------------------

export type HydrantEvidence = 'existing-only' | 'proposed' | 'none';

/**
 * Classify hydrant evidence blocks. A block is existing/removal
 * evidence when the hydrant is marked EX/EXISTING or the block is a
 * removal note — a removal-and-reinstatement note (069: "EXISTING FIRE
 * HYDRANT TO BE REMOVED … REINSTATE NEW HYDRANT IN PROPOSED LOCATION",
 * truth 0) stays removal evidence; the NEW inside it does not flip the
 * block to proposed. A hydrant lead, a PR/PROP/NEW hydrant, or a bare
 * hydrant label is proposed evidence. Two reference forms are not
 * hydrant-inventory evidence at all: a testing-source note (154:
 * "Ex. FIRE HYDRANT SOURCE OF WATER FOR WATERMAIN TESTING" — truth
 * carries 7 hydrants the transcript never labels; treating the note as
 * existing-only would drop a true hydrant) and a hydrant-tee fitting
 * reference. No evidence either way returns 'none' — the caller keeps
 * the hydrant (drop-unless-evidence is an SME policy call, not exact).
 */
export function classifyHydrantEvidence(blocks: string[]): HydrantEvidence {
  let existing = 0;
  let proposed = 0;
  for (const block of blocks) {
    const t = block.toUpperCase();
    if (!/HYDRANT/.test(t)) continue;
    if (/SOURCE OF WATER/.test(t) && /TESTING/.test(t)) continue;
    const mentions = [...t.matchAll(/(EX\.?|EXISTING|PROP(?:OSED)?\.?|PR\.?|NEW)?\s*(?:FIRE\s+)?HYDRANT(\s+LEAD|\s+TEE)?/g)];
    let blockExisting = false;
    let blockProposed = false;
    for (const m of mentions) {
      if (m[2]?.includes('TEE')) continue;
      const status = (m[1] ?? '').replace(/\.$/, '');
      if (status === 'EX' || status === 'EXISTING') blockExisting = true;
      else blockProposed = true; // PR/PROP/NEW, a lead, or a bare label
    }
    if (/TO BE REMOVED|REMOVAL|\bREMOVE\b/.test(t) && blockExisting) {
      blockProposed = false; // removal note: reinstatement wording is not a proposed label
    }
    if (blockExisting) existing++;
    if (blockProposed) proposed++;
  }
  if (existing > 0 && proposed === 0) return 'existing-only';
  if (proposed > 0) return 'proposed';
  return 'none';
}
