/**
 * Global consistency layer for TakeoffFacts. Every extraction path (text-layer,
 * vision transcript, legacy LLM) ends here: one entity per physical thing.
 * Pure — the offline re-assembly loop (assemble-from-transcripts.ts) depends on
 * being able to re-run this for free against cached inputs.
 */
import { recordDecision } from './observability';
import { TakeoffFacts, StructureFact, SewerFact, WatermainFact, WithheldItem } from './types';
import { normalizeLabel, runSignature, stripSystemPrefix } from './compare-facts';
import { isSpecialistDisabled } from './specialists';
import { mergeCatchbasinGroups } from './extraction';
import {
  mergeFingerprintSuffixDuplicates, mergePrefixVariantEnumeration,
  mergeIdenticalRows, dropImpossibleDiaRows,
} from './dedupe-scope';

const nonNullCount = (o: object) => Object.values(o).filter((v) => v !== null && v !== '').length;

// ---- PR27: fact-layer field completion (depths & the whole-metre rule) ----
//
// The field-accuracy census (pr27_census) attributed every missing/wrong
// scored field on matched entities across the 26 golden projects. Three
// clusters were recoverable at THIS layer — the values were read, but the
// fields were never populated or never expressed the way the takeoff
// records them:
//
// 1. structure.depth was null on every assembled fact (258/258 scored
//    losses) although 204 of those structures carried BOTH elevations the
//    depth is computed from. The estimator's own template defines the
//    field: its Depth column formula is (Top El. − Low Inv). Deriving it
//    here — fill-null only, flagged 'derived' in withheld — recovered
//    121/258 against truth within scorer tolerance in the census
//    simulation. The remainder are component misreads (83) and elevations
//    never transcribed at all (54) — transcription's problem, not this
//    layer's, and nothing here invents them.
// 2. Catchbasin-family structures (CBMH/DCBMH/DICBMH) price to the bottom
//    of the sump, which sits 0.30m below the lowest invert (OPSD
//    catchbasin sump). Measured on the corpus: for CB-family structures
//    the estimator's recorded depth minus (rim − low invert) has median
//    exactly +0.30 (n=89), vs median 0.00 for plain manholes (n=103).
//    Under scorer tolerance the plain formula passes 23/89 CB cases; the
//    sump formula passes 46/89.
// 3. Sewer lengths: the estimator records pipe in whole metres, always
//    rounding UP (623/623 truth lengths are integral; on 231 matched
//    pairs with a decimal stated length, truth == ceil(stated) in 204).
//    The assemblers carried the stated decimal verbatim, so 52 scored
//    lengths failed the 5% tolerance purely on the unit convention.
//    Normalizing here — after stitching, so merge identity still compares
//    stated values — expresses every measured run the way the takeoff
//    records it, and the dimension-style run label is rewritten to match
//    its length field.

/** Sump depth below the lowest invert for catchbasin-family structures. */
export const CATCHBASIN_SUMP_M = 0.3;

const CB_FAMILY_LEAD = /^(?:SAN|SANITARY|STM|STORM)?\s*(?:DDICBMH|DICBMH|DCBMH|CBMH)(?![A-Z])/;
const CB_FAMILY_TOKEN = /\s(?:DDICBMH|DICBMH|DCBMH|CBMH)(?![A-Z])/;

/** True for catchbasin-family structure descriptions ("CBMH 5", "SAN CBMH 3",
 *  "DCBMH 14"). Plain CBs never reach the structure list (they are grouped
 *  catchbasins), so this only ever fires on manhole-class rows. */
export function isCatchbasinFamilyStructure(description: string): boolean {
  const u = description.toUpperCase();
  return CB_FAMILY_LEAD.test(u) || CB_FAMILY_TOKEN.test(u);
}

/**
 * The structure depth the takeoff records, computed from the elevations
 * the fact itself carries: top elevation − low invert, plus the standard
 * catchbasin sump for CB-family structures. Null when the fact does not
 * carry both elevations or they are physically impossible (rim at/below
 * the invert — physics-checks reports those readings; a derivation must
 * not launder them into a plausible depth). Shared with physics-checks'
 * stated-depth cross-check so the two never disagree about the rule.
 */
export function derivedStructureDepth(s: StructureFact): number | null {
  if (s.topElevation == null || s.lowInvert == null) return null;
  const base = s.topElevation - s.lowInvert;
  if (!(base > 0)) return null;
  return +(base + (isCatchbasinFamilyStructure(s.description) ? CATCHBASIN_SUMP_M : 0)).toFixed(2);
}

/** Whole-metre normalization for measured sewer runs (see header, item 3).
 *  Line-item rows are fees, not measured pipe — untouched, as are null,
 *  zero and already-integral lengths.
 *
 *  One refusal: a dimension-style label embeds the length its own callout
 *  stated ("1.8m-300mm"). When the fact's length DISAGREES with that
 *  embedded value, the length is a merge artifact — mergeSewerFact's max()
 *  pooled two different reads of (allegedly) one pipe — and which read the
 *  estimator would have recorded is unknowable from here. Ceiling an
 *  artifact manufactures a number no callout stated (Future Park: label
 *  1.8m, merged length 2.1, estimator recorded 2 — ceil(2.1)=3 broke a
 *  matched pair). Label and length agreeing is the signature of a clean
 *  single stated read, which is the population the convention was
 *  measured on. */
function normalizeSewerLength(s: SewerFact): SewerFact {
  if (s.isLineItem || s.length == null || s.length <= 0 || Number.isInteger(s.length)) return s;
  // Vector-path lengths are scale MEASUREMENTS off drawn geometry, not
  // stated dimensions — the census that established the whole-metre rule
  // covered stated callouts and schedule rows (text/transcript/schedule
  // sources) only, and the calibration discipline treats a measured
  // length as data at its measured precision. Not extrapolated to them.
  if (s.source?.method === 'vector') return s;
  const embedded = /^(\d+(?:\.\d+)?)m(?=[- ])/.exec(s.runLabel);
  if (embedded && Math.abs(parseFloat(embedded[1]) - s.length) > 0.001) return s;
  const length = Math.ceil(s.length);
  const runLabel = embedded ? s.runLabel.replace(/^\d+(?:\.\d+)?m(?=[- ])/, `${length}m`) : s.runLabel;
  return { ...s, length, runLabel };
}

/**
 * Fill structure.depth where the fact's own elevations determine it
 * (header, items 1–2). A depth a path actually stated is never
 * overwritten, and a component is never borrowed from a neighbouring
 * structure — a fact missing either elevation keeps its null and stays
 * an honest question. Every filled depth is recorded in withheld as
 * 'derived' so the workbook's AUDIT sheet shows it as computed, never
 * as read. Idempotent: reconcile runs several times per pipeline, and a
 * fact already carrying a depth (stated or derived) is left alone.
 */
function deriveStructureDepths(
  structures: StructureFact[],
  withheld: WithheldItem[],
): StructureFact[] {
  const recorded = new Set(
    withheld.filter((w) => w.kind === 'derived' && w.field === 'depth').map((w) => w.entity),
  );
  return structures.map((s) => {
    if (s.depth != null) return s;
    const depth = derivedStructureDepth(s);
    if (depth == null) return s;
    if (!recorded.has(s.description)) {
      const cb = isCatchbasinFamilyStructure(s.description);
      withheld.push({
        entity: s.description,
        field: 'depth',
        kind: 'derived',
        question:
          `Structure depth not stated on the drawing; computed as top elevation (${s.topElevation}) ` +
          `− low invert (${s.lowInvert})${cb ? ` + ${CATCHBASIN_SUMP_M}m catchbasin sump (OPSD)` : ''} ` +
          `from the read elevations. Confirm the depth.`,
        defaultApplied: {
          value: depth,
          source: cb
            ? 'derived: topElevation − lowInvert + catchbasin sump'
            : 'derived: topElevation − lowInvert',
        },
      });
      recorded.add(s.description);
    }
    return { ...s, depth };
  });
}

// Construction features the estimator builds differently: a drop connection, a
// doghouse built over an existing pipe, an internal weir/orifice control, or a
// discharge outlet. They reach us as a note ON the label ("MH 5/EXT DROP") or in
// structureType — and normalizeLabel deliberately STRIPS those notes when grouping,
// so the plain reading of the same manhole from a neighbouring tile lands in the
// same group as the annotated one. That makes this merge the only place the feature
// can survive: without it, whichever tile happens to sort first silently decides
// whether the drop/doghouse/control note is kept or deleted.
const SPECIAL_FEATURE =
  /\b(?:(?:EXT|INT)\.?\s*DROP|DROP|DOGHOUSE|D\/?H|DIV(?:ERSION)?|CTRL|CONTROL|WEIR|ORIFICE|HEADWALL|OUTFALL|OUTLET|FLARED\s*END)\b/i;

// '' is as empty as null here. A tile that read a structure's label but not its type
// emits "" for structureType, which is NOT null and so used to block every later
// tile's real value from ever filling the field.
const isBlank = (v: unknown): boolean => v == null || (typeof v === 'string' && v.trim() === '');

/** How much a structureType string tells the estimator. A feature note outranks any length. */
const descriptiveness = (v: string): number => (SPECIAL_FEATURE.test(v) ? 1e6 : 0) + v.trim().length;

function mergeStructureGroup(group: StructureFact[]): StructureFact {
  const out = { ...group[0] };

  // Promote a description only to rescue a special-feature note the first reading
  // lacks — never merely because another reading is longer, which would churn labels
  // ("MH 1" -> "STMH 1") against the house convention for no information gained.
  //
  // Candidates are screened by the junk filters because those run AFTER this merge:
  // promoting a spec note into the description would make the whole merged row — a
  // REAL structure — get dropped as a note.
  if (!SPECIAL_FEATURE.test(out.description || '')) {
    const annotated = group.find(
      (s) =>
        SPECIAL_FEATURE.test(s.description || '') &&
        !isSpecNoteDescription(s.description) &&
        !isNonStructureFeature(s.description)
    );
    if (annotated) out.description = annotated.description;
  }

  for (const s of group.slice(1)) {
    // Fill every field the earlier readings left blank. Order is significance order:
    // the first row wins any field both read, which is what keeps mergeTakeoffs'
    // "primary wins" contract true for the exact text-layer path.
    for (const k of ['topElevation', 'lowInvert', 'highInvert', 'pipeOutDiameter', 'structureType', 'depth', 'diameter'] as const) {
      if (isBlank(out[k]) && !isBlank(s[k])) (out as any)[k] = s[k];
    }
    // structureType is the one field where later beats earlier, because the readings
    // are not competing values but different amounts of the same one: "DROP MH 1200Ø"
    // and "MH" are both correct, and the fuller string is strictly more useful.
    if (!isBlank(s.structureType) && descriptiveness(s.structureType!) > descriptiveness(out.structureType ?? '')) {
      out.structureType = s.structureType;
    }
  }
  return out;
}

/**
 * A structure row that carries NO reading at all: every measured field null and no
 * type text. It contributes a label and nothing else.
 */
const GEOMETRY_FIELDS = ['topElevation', 'lowInvert', 'highInvert', 'pipeOutDiameter', 'depth', 'diameter'] as const;
export function isFieldEmptyStructure(s: StructureFact): boolean {
  return GEOMETRY_FIELDS.every((k) => (s as any)[k] == null) && isBlank(s.structureType);
}

/**
 * Collapse field-empty phase-suffix re-reads into the structure they duplicate.
 *
 * A numbered structure is sometimes read twice: once as a real callout block (label
 * + elevations) and once as a bare suffixed echo — a legend/phase-list mention the
 * transcriber emitted as "MH61E" beside the real "MH61" (the Milton transcript
 * literally contains the garbled fragment "MH61EE61" next to MH61's full block).
 * Grouping by normalized label can't merge them: the suffix IS part of the label.
 * Left alone, the estimate prices the structure twice.
 *
 * The collapse is deliberately narrow, because a suffix letter can equally denote
 * a REAL second structure (the golden corpus's truth sets hold bare + A forms as
 * separate structures on 61 bases, usually both fully read). It fires only when a
 * (system, kind, number) base has EXACTLY ONE field-bearing form: every other
 * form of that base is field-empty, so merging it in loses no reading — the empty
 * row's label is the only thing it ever contributed. Two bearing forms (Ontario
 * Tech's MH106 / MH106A / MH106B, three distinct inverts) or zero (two bare
 * mentions, nothing read) both stay untouched: ambiguity resolves to NO merge.
 * Kind spellings are NOT unified here — CBMH15 vs MH15A are different bases;
 * same-number different-kind rows are usually distinct structures.
 */
export function collapseEmptySuffixReads(structures: StructureFact[]): {
  structures: StructureFact[];
  collapsed: string[];
} {
  const byBase = new Map<string, StructureFact[]>();
  for (const s of structures) {
    const norm = normalizeLabel(s.description);
    const m = LABEL_PARTS.exec(norm);
    if (!m) continue;
    const sys = /^\s*SAN(?:ITARY)?\b/i.test(s.description) ? 'SAN|' : '';
    const base = `${sys}${m[1]}:${Number(m[2])}`;
    (byBase.get(base) ?? byBase.set(base, []).get(base)!).push(s);
  }

  const collapsed: string[] = [];
  const removed = new Set<StructureFact>();
  const replaced = new Map<StructureFact, StructureFact>();
  for (const rows of byBase.values()) {
    // One entry per distinct label form (same-label rows were already one group
    // in reconcileTakeoff; if a caller hands us raw duplicates, skip the base —
    // which of them is "the" form is not this function's call).
    const forms = new Map<string, StructureFact>();
    for (const s of rows) forms.set(normalizeLabel(s.description), s);
    if (forms.size < 2 || forms.size !== rows.length) continue;
    const bearing = [...forms.values()].filter((s) => !isFieldEmptyStructure(s));
    if (bearing.length !== 1) continue;
    const keep = bearing[0];
    const empties = [...forms.values()].filter((s) => s !== keep);
    replaced.set(keep, mergeStructureGroup([keep, ...empties]));
    for (const e of empties) {
      removed.add(e);
      collapsed.push(`${e.description} → ${keep.description}`);
    }
  }
  if (collapsed.length === 0) return { structures, collapsed };
  return {
    structures: structures
      .filter((s) => !removed.has(s))
      .map((s) => replaced.get(s) ?? s),
    collapsed,
  };
}

// HW (headwall), OCS (outlet control structure) and FES (flared end section) are the
// terminal structures of a storm system. A run that discharges to one ("MH 8-HW 1") is
// a normal two-endpoint run, but without these tokens it read as having only ONE
// endpoint and so was excluded from endpoint-aware stitching and dedupe.
const ENDPOINT_TOKEN = /^(?:EX)?(?:DDICB|DCBMH|CBMH|DICB|DCB|CB|MH|OCS|HS|HW|OS|FES|JF|EF|ST|SA)\d|^CONN$/;
const STRUCTURE_TOKEN = /^(?:EX)?(?:DDICB|DCBMH|CBMH|DICB|DCB|CB|MH|OCS|HS|HW|OS|FES|JF|EF|ST|SA)\d/;
const LABEL_PARTS = /^([A-Z]+)0*(\d+)([A-Z]*)$/;

function normalizeEndpointToken(t: string): string {
  const stripped = stripSystemPrefix(t.replace(/[^A-Z0-9]/g, ''));
  if (/^(CONN|PLUG|OUTLET)/.test(stripped)) return 'CONN';
  const m = LABEL_PARTS.exec(stripped);
  return m ? `${m[1]}${Number(m[2])}${m[3]}` : stripped;
}

export function getEndpointSignature(label: string): string | null {
  let s = (label || '').toUpperCase();
  s = s.replace(/\bC\/W.*$/, '');
  s = s.replace(/\/.*$/, '');
  s = s.replace(/\bTO\b/g, '-');
  s = s.replace(/\s+/g, '');
  const tokens = s
    .split('-')
    .map(normalizeEndpointToken)
    .filter(Boolean);
  const endpoints = tokens.filter((t) => ENDPOINT_TOKEN.test(t));
  if (endpoints.length >= 2 && endpoints.some((t) => STRUCTURE_TOKEN.test(t))) {
    return Array.from(new Set(endpoints)).sort().join('|');
  }
  return null;
}

export const isEndpointPair = (s: SewerFact): boolean => {
  return getEndpointSignature(s.runLabel) !== null;
};

export function hasInsulation(label: string): boolean {
  return /\/P?\.?INS/i.test(label || '');
}

export function getSystem(label: string): 'STORM' | 'SAN' | 'UNKNOWN' {
  const upper = (label || '').toUpperCase();
  if (/\b(SAN|SANITARY)\b/.test(upper)) return 'SAN';
  if (/\b(STM|STORM)\b/.test(upper)) return 'STORM';
  return 'UNKNOWN';
}

export function compatibleSystem(labelA: string, labelB: string): boolean {
  const sysA = getSystem(labelA);
  const sysB = getSystem(labelB);
  if (sysA !== 'UNKNOWN' && sysB !== 'UNKNOWN' && sysA !== sysB) {
    return false;
  }
  return true;
}

export function closeLength(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return false;
  const diff = Math.abs(a - b);
  const maxLen = Math.max(a, b);
  return diff <= Math.max(0.5, 0.02 * maxLen);
}

export function compatibleSlope(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return true;
  const diff = Math.abs(a - b);
  const maxSlope = Math.max(Math.abs(a), Math.abs(b));
  return diff <= Math.max(0.2, 0.15 * maxSlope);
}

export function compatibleTypeClass(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return true;
  return a === b;
}

export function mergeRunLabels(labelA: string, labelB: string): string {
  const a = (labelA || '').trim();
  const b = (labelB || '').trim();
  if (!a) return b;
  if (!b) return a;

  const endA = getEndpointSignature(a);
  const endB = getEndpointSignature(b);

  let base: string;
  if (endA && !endB) {
    base = a;
  } else if (!endA && endB) {
    base = b;
  } else {
    const cleanA = a.replace(/\/.*$/, '').trim();
    const cleanB = b.replace(/\/.*$/, '').trim();
    base = cleanA.length >= cleanB.length ? a : b;
  }

  const isIns = hasInsulation(a) || hasInsulation(b);
  if (isIns && !hasInsulation(base)) {
    base = base.includes('/') ? base.replace(/\/.*$/, '/INS.') : `${base}/INS.`;
  }
  return base;
}

export function mergeSewerFact(a: SewerFact, b: SewerFact): SewerFact {
  let length: number | null = null;
  if (a.length != null && b.length != null) {
    length = Math.max(a.length, b.length);
  } else {
    length = a.length ?? b.length;
  }

  let pipeDiameter: number | null = null;
  if (a.pipeDiameter != null && b.pipeDiameter != null) {
    pipeDiameter = Math.max(a.pipeDiameter, b.pipeDiameter);
  } else {
    pipeDiameter = a.pipeDiameter ?? b.pipeDiameter;
  }

  let depth: number | null = null;
  if (a.depth != null && b.depth != null) {
    depth = Math.max(a.depth, b.depth);
  } else {
    depth = a.depth ?? b.depth;
  }

  return {
    runLabel: mergeRunLabels(a.runLabel, b.runLabel),
    isLineItem: a.isLineItem && b.isLineItem,
    lineItemType: a.lineItemType ?? b.lineItemType,
    length,
    pipeDiameter,
    typeClass: a.typeClass ?? b.typeClass,
    slope: a.slope ?? b.slope,
    depth,
    // Provenance follows the primary reading, like every other field here.
    source: a.source ?? b.source,
  };
}

const BARE_RUN_ID_RE = /^[A-Z]{1,4}\d+[A-Z]?$/;

/** The schedule id a bare run label reduces to ("ST 1" -> "ST1"), or null
 *  when the label is anything richer (endpoint pair, dimension callout). */
function bareRunId(label: string): string | null {
  const norm = normalizeLabel(label);
  return BARE_RUN_ID_RE.test(norm) ? norm : null;
}

export function canMergeSewerRuns(a: SewerFact, b: SewerFact): boolean {
  if (a === b) return false;
  if (a.isLineItem || b.isLineItem) return false;

  // 1. System check: SAN vs STM never merge
  if (!compatibleSystem(a.runLabel, b.runLabel)) return false;

  const sigA = getEndpointSignature(a.runLabel);
  const sigB = getEndpointSignature(b.runLabel);

  // 2. Both runs have endpoint signatures
  if (sigA && sigB) {
    // If endpoint signatures do not match, these are distinct runs (e.g. MH 1-MH 2 vs MH 3-MH 4)
    if (sigA !== sigB) {
      return false;
    }
    // Matching endpoints! Pipe diameters must match if both are present
    if (a.pipeDiameter != null && b.pipeDiameter != null && a.pipeDiameter !== b.pipeDiameter) {
      return false;
    }
    return true;
  }

  // 2b. Both runs carry a bare schedule id as their whole label ("ST1",
  // "SA2"). The id IS the run's identity: a pipe schedule lists
  // attribute-identical rows on purpose (two legs of the same size, length
  // and grade are different pipes), so distinct ids never merge — and the
  // same id re-read from an overlapping tile does, under the same diameter
  // agreement the endpoint case requires.
  const idA = bareRunId(a.runLabel);
  const idB = bareRunId(b.runLabel);
  if (idA && idB) {
    if (idA !== idB) return false;
    if (a.pipeDiameter != null && b.pipeDiameter != null && a.pipeDiameter !== b.pipeDiameter) return false;
    return true;
  }

  // 3. At least one run lacks an endpoint signature (dimension callout or schedule id)
  // Attribute-level duplicate deduplication:
  if (a.pipeDiameter == null || b.pipeDiameter == null || a.pipeDiameter !== b.pipeDiameter) {
    return false;
  }

  if (!closeLength(a.length, b.length)) {
    return false;
  }

  if (!compatibleSlope(a.slope, b.slope)) {
    return false;
  }
  if (!compatibleTypeClass(a.typeClass, b.typeClass)) {
    return false;
  }

  return true;
}

/**
 * Stitch sewer runs that represent the same physical pipe extracted from overlapping tiles.
 *
 * Two merging strategies:
 * 1. Endpoint match: same two structure IDs (order-insensitive, e.g. MH 1 & MH 2) + matching diameter
 *    → merge, taking max length, merging non-null fields, and preserving /INS. suffix
 * 2. Attribute match: same diameter + length within 2% (or 0.5m) + similar slope/typeClass
 *    → collapse to one run (unless they have distinct, non-matching endpoint structure IDs)
 */
export function stitchSewerRuns(sewers: SewerFact[]): SewerFact[] {
  if (!sewers || sewers.length === 0) return [];

  const result: SewerFact[] = [];

  for (const raw of sewers) {
    if (!raw) continue;
    const s = { ...raw };

    if (s.isLineItem) {
      const existingIdx = result.findIndex(
        (r) => r.isLineItem && r.runLabel === s.runLabel && r.lineItemType === s.lineItemType
      );
      if (existingIdx >= 0) {
        result[existingIdx] = mergeSewerFact(result[existingIdx], s);
      } else {
        result.push(s);
      }
      continue;
    }

    let merged = false;
    for (let i = 0; i < result.length; i++) {
      if (canMergeSewerRuns(result[i], s)) {
        result[i] = mergeSewerFact(result[i], s);
        merged = true;
        break;
      }
    }

    if (!merged) {
      result.push(s);
    }
  }

  // Iterative consolidation pass until fixed point
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        if (canMergeSewerRuns(result[i], result[j])) {
          result[i] = mergeSewerFact(result[i], result[j]);
          result.splice(j, 1);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }

  return result;
}

/**
 * Collapse watermain rows to one per pipe diameter, summing their lengths — the
 * shape the estimating workbook (and therefore the truth set) uses.
 *
 * Rows with no diameter can't be aggregated onto a size, so they pass through
 * untouched rather than being silently merged into an arbitrary bucket or dropped.
 * ocSc/avgCover are taken from the first row that states one; they describe the
 * installation, not the segment, so summing them would be meaningless.
 */
export function aggregateWatermainByDiameter(rows: WatermainFact[]): WatermainFact[] {
  const byDia = new Map<number, WatermainFact>();
  const passthrough: WatermainFact[] = [];

  for (const w of rows) {
    if (w.pipeDiameter == null) { passthrough.push(w); continue; }
    const prev = byDia.get(w.pipeDiameter);
    if (!prev) {
      byDia.set(w.pipeDiameter, { ...w, sizeAndType: `${w.pipeDiameter}mm`, length: w.length ?? 0 });
      continue;
    }
    prev.length += w.length ?? 0;
    if (prev.ocSc == null && w.ocSc != null) prev.ocSc = w.ocSc;
    if (prev.avgCover == null && w.avgCover != null) prev.avgCover = w.avgCover;
  }

  // Largest size first — how a watermain schedule is normally written.
  const aggregated = [...byDia.values()].sort((a, b) => b.pipeDiameter - a.pipeDiameter);
  return [...aggregated, ...passthrough];
}

// ---- junk filters (precision) ----
//
// Filters below answer the question — "is this row a reading of a physical
// thing, or is it something the model scraped off the sheet that isn't one?" — and
// are deliberately NARROW. Three broader structure filters (long-contiguous-run,
// missing-data, sewer-endpoint corroboration) were measured and REJECTED because each
// killed real structures; see CLAUDE.md. Do not widen these into those.

const BARE_HEADING =
  /^(?:(?:PROP|PROPOSED|EX|EXISTING)\.?\s*)?(?:\((?:STM|SAN|WTR|WATER|STORM|SANITARY)\)\s*)?(?:SANITARY|STORM|WATER|SEWER|SEWER\s+CONNECTION|WATER\s+METER|WATER\s+VAULT|GAS|HYDRO|ELECTRICAL)(?:\s*\((?:STM|SAN|WTR|WATER|STORM|SANITARY)\))?$/i;

const ELEVATION_EQUATION = /\b(?:INV|T\/?G)\s*=\s*\d/i;

const NON_STRUCTURE_KEYWORDS =
  /\b(?:BIKE\s+RACKS?|RETAINING\s+WALLS?|DEPRESSED\s+CURBS?|MUD\s+MATS?|SNOW\s+STORAGE|SEWER\s+CROSSINGS?|CROSSING\s+C|TRANSFORMERS?|LIGHT\s+POLES?|HYDRO\s+POLES?|SILT\s+FENCES?|TREE\s+PROTECTIONS?|HANDRAILS?|GUARDRAILS?|BOLLARDS?)\b/i;

/**
 * True when a structure description is a civil site feature, bare discipline heading,
 * or elevation equation rather than a structure identifier.
 */
export function isNonStructureFeature(description: string): boolean {
  const d = (description || '').trim();
  if (!d) return false;
  if (ELEVATION_EQUATION.test(d)) return true;
  if (NON_STRUCTURE_KEYWORDS.test(d)) return true;
  const stripped = d.replace(/^[^\w]+|[^\w]+$/g, '').trim();
  if (BARE_HEADING.test(stripped)) return true;
  return false;
}

export function dropNonStructureFeatures(structures: StructureFact[]): {
  structures: StructureFact[];
  dropped: string[];
} {
  const dropped: string[] = [];
  const kept = structures.filter((s) => {
    if (!isNonStructureFeature(s.description)) return true;
    dropped.push(s.description);
    return false;
  });
  return { structures: kept, dropped };
}

// A structure's description is an IDENTIFIER ("MH 12", "CBMH 4", "JELLYFISH UNIT",
// "STORMTRAP DOUBLETRAP DETENTION SYSTEM OOS"). It is never an instruction to the
// contractor. Drawings carry both, and vision reads them off the same sheet, so notes
// like "ADJUST MH BENCHING TO SUIT" arrive shaped exactly like a structure row.
//
// An instruction is recognised by GRAMMAR, not by vocabulary: it either opens with an
// imperative verb, or contains a directive/spec phrase. That distinction is what keeps
// noun-phrase equipment names — which look superficially similar and ARE real
// structures — out of the filter.
const IMPERATIVE_OPENER =
  /^(?:CORE|INSTALL|ADJUST|CONNECT|PROVIDE|REMOVE|RELOCATE|RESTORE|CAP|MAINTAIN|PROTECT|VERIFY|NOTIFY|CONFIRM|COORDINATE|SAWCUT|EXCAVATE|BACKFILL|ENSURE|CONTRACTOR)\b/i;
const DIRECTIVE_PHRASE =
  /\b(?:TO BE|TO SUIT|AS REQUIRED|IF REQUIRED|SHALL|MUST BE|PRIOR TO|BY OTHERS|REFER TO|SEE DETAIL)\b/i;
// A real structure id somewhere in the text (code + number). Only relaxes the
// prose-LENGTH test — an imperative or directive is a note regardless, because
// "CORE 150mmØ PVC SAN INTO EX. SAN. MH.38A" names a manhole but is still an instruction.
const HAS_STRUCTURE_ID =
  /\b(?:EX\.?\s*)?(?:DDICB|DICBMH|DCBMH|CBMH|DICB|DCB|CB|MH|OCS|HS|HW|OS|FES|JF|EF|TD|AD|STMH)\s*\.?\s*\d/i;
/** Word count at which a description stops reading as a name and starts reading as prose. */
const PROSE_WORDS = 7;

/**
 * True when a structure description is a spec note / instruction rather than a
 * structure identifier. Exported for direct use by extraction paths that do not
 * route through reconcileTakeoff.
 */
export function isSpecNoteDescription(description: string): boolean {
  const d = (description || '').trim();
  if (!d) return false; // an empty label is a different defect; not this filter's business
  if (IMPERATIVE_OPENER.test(d)) return true;
  if (DIRECTIVE_PHRASE.test(d)) return true;
  return d.split(/\s+/).length >= PROSE_WORDS && !HAS_STRUCTURE_ID.test(d);
}

export function dropSpecNoteStructures(structures: StructureFact[]): {
  structures: StructureFact[];
  dropped: string[];
} {
  const dropped: string[] = [];
  const kept = structures.filter((s) => {
    if (!isSpecNoteDescription(s.description)) return true;
    dropped.push(s.description);
    return false;
  });
  return { structures: kept, dropped };
}

/**
 * A catchbasin is a physical structure that must be drained by a pipe, so the number
 * of them is bounded by the size of the drainage network the same drawing shows. When
 * a group's quantity is far outside that bound it is not a takeoff count, and it must
 * not flow into the priced estimate. Two failure modes produce such quantities:
 *
 *  - A misread number (a station, an elevation, a dimension) read as a quantity: one
 *    golden project reports 249 single CBs on a site whose whole extracted network
 *    is 16 rows.
 *  - A site-wide numbering enumeration read as units: Panattoni's grading plan
 *    numbers every catchbasin on the site (CB0–CB805, a complete sequence; 915 of
 *    the blocks were transcribed from a single tile), and label-counting assembly
 *    summed the labels into an 806-unit SINGLE_CB group against an extracted
 *    network of 246 rows (3.3x) — while the estimator's servicing takeoff for the
 *    project counts 32 units in scoped groups. The earlier 4x ceiling never fired
 *    here because the same over-extraction that inflated the count also inflated
 *    the network it was measured against.
 *
 * The ceiling is 2x the extracted network (floor 10, so tiny drawings are not
 * squeezed). Calibration is corpus-bound: the highest genuine per-group ratio in
 * the golden truths is Eric Smith Way's 27 singles on a 25-row network (~1.1x), so
 * 2x leaves real headroom above anything genuine — including CB-dense lots whose
 * network extraction under-reads — while the enumeration failure sits at 3.3x.
 *
 * The offending group is CLAMPED to the ceiling with a warning, not dropped
 * (PR23 — a deliberate reversal of the earlier drop rule). Dropping zeroed the
 * whole group, and the group is scored per type: Panattoni's dropped 806-unit
 * SINGLE_CB group took the project's 4 genuinely matched singles with it, and
 * on the misread failure mode a group whose count was inflated by one bad
 * number lost every real unit it contained. Clamping keeps the plausible part
 * of the count — the part the network can actually carry — and the warning
 * records both numbers, so the estimator sees an flagged estimate to verify
 * rather than a silent zero. The clamped figure is a ceiling, not a claim:
 * the warning says so.
 */
export function clampImplausibleCatchbasinGroups(
  groups: TakeoffFacts['catchbasins'],
  networkSize: number
): {
  catchbasins: TakeoffFacts['catchbasins'];
  clamped: { type: string; quantity: number; clampedTo: number }[];
} {
  // PR47 Phase 1: the ceiling is S7's scope guard (see specialists.ts) —
  // with the specialist disabled the quantities pass through untouched.
  if (isSpecialistDisabled('S7-enumeration-scope')) return { catchbasins: groups, clamped: [] };
  const ceiling = 2 * Math.max(networkSize, 10);
  const clamped: { type: string; quantity: number; clampedTo: number }[] = [];
  const kept = groups.map((g) => {
    if ((g.quantity || 0) <= ceiling) return g;
    clamped.push({ type: g.type, quantity: g.quantity, clampedTo: ceiling });
    return { ...g, quantity: ceiling };
  });
  return { catchbasins: kept, clamped };
}

// A plain surface catchbasin ("CB 3", "DCB 101", "DICB 301", "DDICB 5") is NOT a
// structure in the estimator's schema. It is counted in the grouped `catchbasins`
// quantity block, by type — truth has ZERO surface catchbasins in `structures`
// across the whole golden corpus. Extraction nonetheless emits them as structure
// rows, where every one is an unmatched false positive and pure precision loss.
//
// The boundary that MUST hold: a catchbasin MANHOLE (CBMH / DCBMH / DICBMH) is a
// real structure and belongs in `structures` — truth carries 120 of them. So the
// filter is deliberately double-guarded: `(?!MH)` stops the id regex mid-token, and
// MANHOLE_TOKEN rejects the whole description if a manhole id appears ANYWHERE in it
// (a real "CBMH 5 C/W CB LEAD" must not be dropped because of its trailing CB lead).
const MANHOLE_TOKEN = /MH(?![A-Z])/;
// `(?:^|[^A-Z])` is a left boundary that cannot be satisfied inside DCBMH/DICBMH, so
// the CB of a manhole id can never start a match. The number is optional: a bare "CB"
// or "P. CB PER T-705.010" is still a surface catchbasin, not a structure.
const SURFACE_CB_ID = /(?:^|[^A-Z])(?:DDICB|DICB|DCB|CB)(?!MH)\s*\.?\s*#?\s*(?:\d+[A-Z]?)?(?![A-Z0-9])/;

/**
 * True when a structure description names a plain surface catchbasin, which the
 * estimator routes to the grouped `catchbasins` count block rather than `structures`.
 *
 * False for catchbasin manholes (CBMH/DCBMH/DICBMH) and every other structure type.
 */
export function isSurfaceCatchbasin(description: string): boolean {
  const d = (description || '').toUpperCase();
  if (!d.trim()) return false;
  if (MANHOLE_TOKEN.test(d)) return false;
  return SURFACE_CB_ID.test(d);
}

/**
 * Route surface catchbasins out of `structures`. They are NOT discarded information:
 * the reader saw them on the drawing, and the caller is told so in a warning, because
 * removing them from `structures` without a corresponding entry in the `catchbasins`
 * block can leave the catchbasin count understated. We do not invent a quantity to
 * compensate — a number nobody read is not a number we get to supply.
 */
export function dropSurfaceCatchbasinStructures(structures: StructureFact[]): {
  structures: StructureFact[];
  dropped: string[];
} {
  const dropped: string[] = [];
  const kept = structures.filter((s) => {
    if (!isSurfaceCatchbasin(s.description)) return true;
    dropped.push(s.description);
    return false;
  });
  return { structures: kept, dropped };
}

// PR25: a headwall ("HW 11", "HEADWALL 2") is NOT a structure row in the
// estimator's schema either — across the whole golden corpus, truth carries
// ZERO headwalls in `structures`; a headwall is the terminal of its outlet
// run and is priced with that run ("HW 11-MH 10" is a run label, its headwall
// end included). Extraction nonetheless emits fully-read headwall callouts
// (label + rim + invert, e.g. Crimson's HW1/HW2/HW3 blocks) as structure rows,
// where every one is an unmatched false positive. HS is deliberately NOT
// routed: the estimator DOES inventory HS structures ("HS 4/RIP RAP",
// "HS 6"), so the filter keys on the HW/HEADWALL spelling only, anchored at
// the start of the normalized label so a headwall note on a real structure
// ("MH 5 C/W HW") is never caught.
const HEADWALL_ID = /^(?:HW|HEADWALL)\d/;

/** True when a structure description is a headwall id (see above). */
export function isHeadwallStructure(description: string): boolean {
  return HEADWALL_ID.test(normalizeLabel(description || ''));
}

/**
 * Route headwalls out of `structures`, with the same contract as the surface
 * catchbasin routing above: the reader saw them on the drawing, the caller is
 * told so in a warning, and nothing is invented to compensate — the headwall's
 * cost rides on its outlet run, which extraction emits separately.
 */
export function dropHeadwallStructures(structures: StructureFact[]): {
  structures: StructureFact[];
  dropped: string[];
} {
  const dropped: string[] = [];
  const kept = structures.filter((s) => {
    if (!isHeadwallStructure(s.description)) return true;
    dropped.push(s.description);
    return false;
  });
  return { structures: kept, dropped };
}


/**
 * PR80 WM specials evidence gate. The 2026-12-30 model A/B: stronger
 * transcription models produced larger, more fragmented transcripts
 * and the watermain assembly invented specials/valves (Ultimate truth:
 * 0 specials, 0 valves; Hydrogen/Helium arms gained REDUCER/BEND +
 * gate valves). A fitting whose stated diameter matches NO formed
 * watermain diameter on the job has no pipe to attach to — it is a
 * spec-table read or an invention, not a plan count. Census of cached
 * corpus facts: 34/38 diameter-bearing specials/valves match a formed
 * WM diameter; the exceptions are 50mm service items (kept by the
 * service-size exemption) and one 200mm valve against a 100mm-only
 * main. Exemptions: no-diameter items (HYDRANT ASSEMBLY, TRACER),
 * service-size (<=50mm) items, 150mm valves when a hydrant assembly
 * is present (hydrant lead). No formed watermain at all = cannot
 * judge, keep everything. Kill switch: DISABLE_WM_SPECIALS_GATE.
 */
export function gateWatermainSpecials<T extends { watermain: { pipeDiameter: number | null }[]; watermainSpecials: { specialName: string; quantity: number }[]; watermainValves: { valveSize: string; quantity: number }[] }>(
  facts: T,
  env: Record<string, string | undefined> = process.env,
): { specials: T['watermainSpecials']; valves: T['watermainValves']; dropped: string[] } {
  const v = env.DISABLE_WM_SPECIALS_GATE;
  const disabled = v !== undefined && !['', 'false', '0', 'no'].includes(v.trim().toLowerCase());
  const wmDias = new Set(facts.watermain.map((w) => w.pipeDiameter).filter((d): d is number => d != null && d > 0));
  if (disabled || wmDias.size === 0) {
    return { specials: facts.watermainSpecials, valves: facts.watermainValves, dropped: [] };
  }
  const hasHydrant = facts.watermainSpecials.some((sp) => /HYDRANT/i.test(sp.specialName));
  const dropped: string[] = [];
  const keep = (name: string): boolean => {
    // PR96: a tapping sleeve attaches to the EXISTING main by
    // definition — its first diameter is never a formed watermain on
    // this job, so the every-diameter rule would drop every captured
    // connection ("300*150 T.S.,T.V.,B." against a formed 150 main).
    if (/T\.S\./.test(name)) return true;
    const dias = [...name.matchAll(/\d{2,4}/g)].map((m) => parseInt(m[0], 10)).filter((d) => d >= 50);
    if (dias.length === 0) return true;
    if (dias.every((d) => d <= 50)) return true;
    // Multi-diameter fittings (tee/reducer) need EVERY diameter to
    // attach to a formed main — a 300x200 reducer with no 300 main
    // is invented even though its 200 side matches.
    if (dias.filter((d) => d > 50).every((d) => wmDias.has(d) || (hasHydrant && d === 150))) return true;
    if (hasHydrant && dias.includes(150)) return true;
    dropped.push(name);
    return false;
  };
  const specials = facts.watermainSpecials.filter((sp) => keep(sp.specialName));
  const valves = facts.watermainValves.filter((vl) => keep(vl.valveSize));
  return { specials, valves, dropped };
}

export function reconcileTakeoff(facts: TakeoffFacts): TakeoffFacts {
  // 1. structures: merge by normalized label
  const byLabel = new Map<string, StructureFact[]>();
  for (const s of facts.structures) {
    // normalizeLabel strips the system prefix (the estimator's sheet does too), but storm
    // and sanitary networks number independently: "SAN MH 1" and "MH 1" are two
    // structures, so the merge key keeps the system.
    const base = normalizeLabel(s.description);
    if (!base) continue;
    const k = /^\s*SAN(?:ITARY)?\b/i.test(s.description) ? `SAN|${base}` : base;
    (byLabel.get(k) ?? byLabel.set(k, []).get(k)!).push(s);
  }
  const groupedStructures = Array.from(byLabel.values()).map(mergeStructureGroup);
  const mergedGroups = Array.from(byLabel.values()).filter((g) => g.length > 1);
  if (mergedGroups.length > 0) {
    recordDecision({
      kind: 'merge', reason: 'same-normalized-label',
      detail: `Merged ${mergedGroups.reduce((n, g) => n + g.length, 0)} structure reads into ${mergedGroups.length} structure(s) by normalized label (primary wins conflicts, fill-only)`,
      count: mergedGroups.length,
      labels: mergedGroups.slice(0, 20).map((g) => g[0].description),
    });
  }
  // 1b. collapse field-empty phase-suffix re-reads ("MH61E" echoing "MH61") into
  // the one field-bearing form of their base — see collapseEmptySuffixReads for
  // why this can only fire when there is exactly one.
  const suffixCollapse = collapseEmptySuffixReads(groupedStructures);
  // PR97 dedupe/scope: fingerprint+suffix duplicates (132 MH101-2400M
  // re-reads; twin guard MH101C/MH102C) and prefix-variant enumeration
  // rows (056 rim-only MH 3C beside priced SAN MH 3C; both-priced 146
  // twins survive). See dedupe-scope.ts for the exactness basis.
  const fingerprintMerge = mergeFingerprintSuffixDuplicates(suffixCollapse.structures);
  const prefixMerge = mergePrefixVariantEnumeration(fingerprintMerge.structures);
  const structures = prefixMerge.structures;

  // 2. sewers: multi-tile sewer run stitching & endpoint-aware consolidation
  // PR27: measured runs are recorded in whole metres (see the field-
  // completion note at the top of this file) — after stitching, so merge
  // identity compared the stated values.
  // PR74 city-duplicate kill (restored PR79: PR78 rebase clobbered it,
  // which failed CI verify and stalled deploys): a BY CITY run excluded
  // in one tile/path re-enters via another read without the tag. The
  // withheld scope items carry the excluded signature; drop any sewer
  // matching diameter + stated length + system, loudly.
  const citySigs = (facts.withheld ?? [])
    .filter((w) => w.field === 'scope')
    .map((w) => /^(\d+(?:\.\d+)?)m-(\d+)mm(?:\s+(SAN|STM))?/.exec(w.entity))
    .filter(Boolean)
    .map((m) => ({ length: parseFloat(m![1]), dia: parseInt(m![2], 10), system: m![3] ?? null }));
  const cityDropped: string[] = [];
  const sewersAfterCity = citySigs.length === 0 ? facts.sewers : facts.sewers.filter((sw) => {
    if (sw.isLineItem || sw.length == null || sw.pipeDiameter == null) return true;
    const hit = citySigs.some((sig) =>
      sig.dia === sw.pipeDiameter &&
      Math.ceil(sw.length!) === Math.ceil(sig.length) &&
      Math.abs(sw.length! - sig.length) <= 1 &&
      (sig.system == null || sw.runLabel.toUpperCase().includes(sig.system)));
    if (hit) cityDropped.push(sw.runLabel);
    return !hit;
  });
  if (cityDropped.length > 0) {
    facts.warnings.push(
      `Scope: ${cityDropped.length} city-scope duplicate run(s) removed at reconcile (same diameter/length as a BY CITY exclusion, re-read without the tag): ${cityDropped.join(', ')}.`,
    );
    recordDecision({ kind: 'drop', reason: 'city-scope-duplicate', detail: 'Dropped sewer re-reads matching a BY CITY exclusion signature', count: cityDropped.length, labels: cityDropped.slice(0, 20) });
  }
  const keptSewers = stitchSewerRuns(sewersAfterCity).map(normalizeSewerLength);
  if (keptSewers.length !== sewersAfterCity.length) {
    recordDecision({
      kind: 'merge', reason: 'sewer-stitch',
      detail: `Sewer runs ${sewersAfterCity.length} -> ${keptSewers.length} after multi-tile stitching/consolidation`,
      count: sewersAfterCity.length - keptSewers.length,
    });
  }

  // 3. watermain: exact dedupe, then AGGREGATE BY DIAMETER.
  //
  // The estimator's workbook carries one watermain row per pipe SIZE holding the
  // total metres of that size — you buy 195m of 200mmØ, not nine separate segments.
  // Every extraction path emits one row per callout, so they have to be summed here
  // or a correct read still scores as a pile of unmatched rows.
  //
  // Order matters: the exact (diameter, length) dedupe runs FIRST, because the same
  // physical callout read from two overlapping tiles must be dropped, not added
  // twice. Two genuinely distinct segments that share a diameter AND an identical
  // length collapse to one — the same trade-off this dedupe already made, and tile
  // overlap is by far the likelier cause of an exact duplicate.
  const wmSeen = new Set<string>();
  const watermain = aggregateWatermainByDiameter(
    facts.watermain.filter((w) => {
      const k = `${w.pipeDiameter}|${w.length}`;
      if (wmSeen.has(k)) return false;
      wmSeen.add(k);
      return true;
    })
  );

  // 5. junk filters. Structures first, so the network size the catchbasin ceiling is
  // measured against is the CLEANED one — spec notes and non-structure features must
  // not inflate the budget that decides whether a catchbasin count is plausible.
  const nonStruct = dropNonStructureFeatures(structures);
  const note = dropSpecNoteStructures(nonStruct.structures);
  const cb = clampImplausibleCatchbasinGroups(
    mergeCatchbasinGroups(facts.catchbasins) as TakeoffFacts['catchbasins'],
    note.structures.length + keptSewers.filter((s) => !s.isLineItem).length
  );
  // Surface catchbasins are re-ROUTED, not junk, so this runs AFTER the ceiling above.
  // They are real parts of the drainage network and must still count toward the budget
  // that decides whether a catchbasin quantity is plausible — shrinking that budget by
  // the very rows the catchbasin block is meant to hold would push it toward dropping
  // the legitimate counts.
  const surfaceCb = dropSurfaceCatchbasinStructures(note.structures);
  // Headwalls route out by the same convention (see dropHeadwallStructures):
  // real parts of the drainage network, never structure rows.
  const headwall = dropHeadwallStructures(surfaceCb.structures);

  const warnings = [...facts.warnings];
  if (suffixCollapse.collapsed.length > 0) {
    recordDecision({ kind: 'drop', reason: 'field-empty-suffix-collapse', detail: 'Collapsed field-empty phase-suffix re-reads into their base structure', count: suffixCollapse.collapsed.length, labels: suffixCollapse.collapsed.slice(0, 20) });
    warnings.push(
      `Collapsed ${suffixCollapse.collapsed.length} field-empty phase-suffix re-read(s) into the structure ` +
        `they duplicate (the suffixed rows carried no measurements of their own): ` +
        `${suffixCollapse.collapsed.slice(0, 8).join(' | ')}${suffixCollapse.collapsed.length > 8 ? ' | …' : ''}`
    );
  }
  if (fingerprintMerge.merged.length > 0) {
    recordDecision({ kind: 'drop', reason: 'fingerprint-suffix-duplicate', detail: 'Merged structure re-reads with identical fingerprint and digit/diameter-suffix label into their base structure (PR97)', count: fingerprintMerge.merged.length, labels: fingerprintMerge.merged.slice(0, 20) });
    warnings.push(
      `Merged ${fingerprintMerge.merged.length} structure duplicate(s) with identical rim/invert/diameter ` +
        `fingerprint and a digit/diameter-suffix label into their base structure (PR97): ` +
        `${fingerprintMerge.merged.slice(0, 8).join(' | ')}${fingerprintMerge.merged.length > 8 ? ' | …' : ''}`
    );
  }
  if (prefixMerge.merged.length > 0) {
    recordDecision({ kind: 'drop', reason: 'prefix-variant-enumeration', detail: 'Merged enumeration-only prefix-variant structure rows into the priced form (PR97)', count: prefixMerge.merged.length, labels: prefixMerge.merged.slice(0, 20) });
    warnings.push(
      `Merged ${prefixMerge.merged.length} enumeration-only prefix-variant structure row(s) ` +
        `(no invert/depth/diameter) into the priced form of the same structure (PR97): ` +
        `${prefixMerge.merged.slice(0, 8).join(' | ')}${prefixMerge.merged.length > 8 ? ' | …' : ''}`
    );
  }
  if (nonStruct.dropped.length > 0) {
    recordDecision({ kind: 'drop', reason: 'non-structure-feature', detail: 'Dropped structures that are civil site features/headings', count: nonStruct.dropped.length, labels: nonStruct.dropped.slice(0, 20) });
    warnings.push(
      `Dropped ${nonStruct.dropped.length} structure(s) whose description is a civil site feature or heading, not a structure: ` +
        `${nonStruct.dropped.slice(0, 8).join(' | ')}${nonStruct.dropped.length > 8 ? ' | …' : ''}`
    );
  }
  if (note.dropped.length > 0) {
    recordDecision({ kind: 'drop', reason: 'spec-note', detail: 'Dropped structures that are spec notes, not structure ids', count: note.dropped.length, labels: note.dropped.slice(0, 20) });
    warnings.push(
      `Dropped ${note.dropped.length} structure(s) whose description is a spec note, not a structure id: ` +
        `${note.dropped.slice(0, 8).join(' | ')}${note.dropped.length > 8 ? ' | …' : ''}`
    );
  }
  if (surfaceCb.dropped.length > 0) {
    recordDecision({ kind: 'drop', reason: 'surface-catchbasin-reroute', detail: 'Moved surface catchbasins out of structure list (not added to CB quantity)', count: surfaceCb.dropped.length, labels: surfaceCb.dropped.slice(0, 20) });
    warnings.push(
      `Moved ${surfaceCb.dropped.length} surface catchbasin(s) out of the structure list — the estimator ` +
        `counts these in the grouped catchbasin block, not as structures: ` +
        `${surfaceCb.dropped.slice(0, 8).join(' | ')}${surfaceCb.dropped.length > 8 ? ' | …' : ''}. ` +
        `They were read off the drawing but NOT added to any catchbasin quantity, so the catchbasin ` +
        `count may be understated by up to ${surfaceCb.dropped.length}. Verify it against the drawing.`
    );
  }
  if (headwall.dropped.length > 0) {
    recordDecision({ kind: 'drop', reason: 'headwall-reroute', detail: 'Moved headwalls out of structure list (priced with outlet run)', count: headwall.dropped.length, labels: headwall.dropped.slice(0, 20) });
    warnings.push(
      `Moved ${headwall.dropped.length} headwall(s) out of the structure list — the estimator ` +
        `prices a headwall with its outlet run, not as a structure row: ` +
        `${headwall.dropped.slice(0, 8).join(' | ')}${headwall.dropped.length > 8 ? ' | …' : ''}. ` +
        `They were read off the drawing; if this contract prices headwalls as separate ` +
        `structures, add them back manually.`
    );
  }
  for (const d of cb.clamped) {
    recordDecision({ kind: 'clamp', reason: 'implausible-catchbasin-qty', detail: `Clamped catchbasin group ${d.type} qty ${d.quantity} -> ${d.clampedTo}`, count: 1, labels: [d.type] });
    warnings.push(
      `Clamped catchbasin group ${d.type} qty ${d.quantity} → ${d.clampedTo} — the counted quantity is ` +
        `implausible against a drainage network of ` +
        `${note.structures.length + keptSewers.filter((s) => !s.isLineItem).length} rows; the excess is a ` +
        `misread or an out-of-scope enumeration, not a takeoff count. The clamped figure is a ceiling, ` +
        `not a count — verify these catchbasins against the drawing.`
    );
  }

  // PR27: fill structure depths from the facts' own elevations (see the
  // field-completion note at the top of this file). Runs on the final
  // structure list — after grouping has pooled every duplicate's readings,
  // so a rim read by one path and an invert read by another meet here.
  const withheld = [...(facts.withheld ?? [])];
  const derivedStructures = deriveStructureDepths(headwall.structures, withheld);

  // PR97 CB scope cap: an assembler that saw a plain enumeration (129)
  // or EX-hash schedule (094) records the surviving context-label count
  // as a withheld scope item; a group another path counted from the
  // enumeration/schedule is capped to it here, where paths merge
  // (mergeCatchbasinGroups' max would otherwise keep the leak).
  const cbCaps = new Map<string, number>();
  for (const w of facts.withheld ?? []) {
    if (w.field !== 'scope') continue;
    const cap = w.defaultApplied?.value;
    if (typeof cap === 'number' && /^(SINGLE|DOUBLE|DITCH_INLET|DOUBLE_DITCH_INLET)_CB$/.test(w.entity)) {
      cbCaps.set(w.entity, Math.min(cbCaps.get(w.entity) ?? Infinity, cap));
    }
  }
  const cappedCatchbasins = cb.catchbasins.flatMap((g) => {
    const cap = cbCaps.get(g.type);
    if (cap === undefined || g.quantity <= cap) return [g];
    recordDecision({ kind: 'clamp', reason: 'cb-enumeration-scope-cap', detail: `Capped catchbasin group ${g.type} qty ${g.quantity} -> ${cap} (PR97 enumeration/EX-hash scope)`, count: 1, labels: [g.type] });
    warnings.push(
      `Scope: catchbasin group ${g.type} qty ${g.quantity} capped to ${cap} — the excess labels arrive ` +
        `only as a site-wide enumeration or existing-condition schedule, not as servicing callouts (PR97). ` +
        `If this contract covers them, count them from the schedule manually.`
    );
    return cap > 0 ? [{ ...g, quantity: cap }] : [];
  });

  // PR97 identical-row merge + impossible-diameter validation, and the
  // hydrant existing/removal-only kill: an assembler whose hydrant
  // evidence is EX/REMOVE-only records a withheld scope item; a hydrant
  // another path invented from that evidence dies here (city-duplicate
  // precedent). No-evidence hydrants carry no such item and survive.
  // Specials only: valve rows are counts by size that routes may split
  // (154 truth 150mm x2 arrives as two qty-1 rows), so valves keep the
  // summing convention; identical SPECIAL rows are the audit-proven
  // cross-route duplicate (063 hydrant, 154 tees).
  const identicalSpecials = mergeIdenticalRows(facts.watermainSpecials ?? [], (r) => r.specialName);
  const diaSpecials = dropImpossibleDiaRows(identicalSpecials.rows, (r) => r.specialName);
  const diaValves = dropImpossibleDiaRows(facts.watermainValves ?? [], (r) => r.valveSize);
  const hydrantExistingOnly = (facts.withheld ?? []).some(
    (w) => w.field === 'scope' && w.entity === 'HYDRANT ASSEMBLY',
  );
  const hydrantDropped = hydrantExistingOnly
    ? diaSpecials.rows.filter((r) => /HYDRANT/i.test(r.specialName) && !/LEAD/i.test(r.specialName))
    : [];
  const scopedSpecials = hydrantExistingOnly
    ? diaSpecials.rows.filter((r) => !(/HYDRANT/i.test(r.specialName) && !/LEAD/i.test(r.specialName)))
    : diaSpecials.rows;
  if (identicalSpecials.merged.length > 0) {
    const merged = identicalSpecials.merged;
    recordDecision({ kind: 'merge', reason: 'identical-special-row', detail: 'Merged identical watermain special/valve rows across routes to max quantity (PR97)', count: merged.length, labels: merged.slice(0, 20) });
    warnings.push(
      `Merged ${merged.length} identical watermain special row(s) arriving via different routes ` +
        `to max quantity (PR97): ${merged.join(' | ')}.`
    );
  }
  if (diaSpecials.dropped.length + diaValves.dropped.length > 0) {
    const dropped = [...diaSpecials.dropped, ...diaValves.dropped];
    recordDecision({ kind: 'drop', reason: 'impossible-diameter', detail: 'Dropped watermain specials/valves with impossible (<50mm) diameter (PR97)', count: dropped.length, labels: dropped.slice(0, 20) });
    warnings.push(
      `Dropped ${dropped.length} watermain special/valve item(s) with an impossible diameter under 50mm ` +
        `(a bend angle read as a diameter, PR97): ${dropped.join(' | ')}. Verify the fitting against the drawing.`
    );
  }
  if (hydrantDropped.length > 0) {
    recordDecision({ kind: 'drop', reason: 'hydrant-existing-only-evidence', detail: 'Dropped hydrant assemblies whose only evidence is existing/removal (PR97)', count: hydrantDropped.length, labels: hydrantDropped.map((r) => r.specialName) });
    warnings.push(
      `Scope: dropped ${hydrantDropped.reduce((a, r) => a + r.quantity, 0)} hydrant assembl` +
        `${hydrantDropped.reduce((a, r) => a + r.quantity, 0) === 1 ? 'y' : 'ies'} — every hydrant mention ` +
        `in the evidence is existing/removal only, with no proposed hydrant (PR97). ` +
        `If a new hydrant is in scope, add it manually.`
    );
  }

  // PR80: WM specials/valves evidence gate (see gateWatermainSpecials).
  const wmGate = gateWatermainSpecials({ watermain, watermainSpecials: scopedSpecials, watermainValves: diaValves.rows });
  if (wmGate.dropped.length > 0) {
    recordDecision({ kind: 'drop', reason: 'wm-special-no-matching-main', detail: 'Dropped watermain specials/valves whose diameter matches no formed watermain diameter', count: wmGate.dropped.length, labels: wmGate.dropped.slice(0, 20) });
    warnings.push(
      `Dropped ${wmGate.dropped.length} watermain special/valve item(s) whose diameter matches no formed watermain on this job ` +
        `(spec-table read or invented fitting, not a plan count): ${wmGate.dropped.join(' | ')}. Verify against the drawing.`
    );
  }

  return {
    ...facts,
    structures: derivedStructures,
    sewers: keptSewers,
    watermainSpecials: wmGate.specials,
    watermainValves: wmGate.valves,
    // 3. catchbasins: merge duplicate label groups by type (see mergeCatchbasinGroups)
    catchbasins: cappedCatchbasins,
    watermain,
    warnings,
    ...(withheld.length > (facts.withheld?.length ?? 0) ? { withheld } : {}),
  };
}

/**
 * Combine two extraction paths' facts, `primary` winning conflicts.
 *
 * Secondary structures are appended WHOLE rather than dropped when their label
 * already appears in primary: reconcileTakeoff groups by normalized label and
 * mergeStructureGroup fills only the fields the first (primary) row left null.
 * Filtering them out instead discarded values that nothing else supplied — the
 * text layer reads the label + invert while the vector/topology path reads the
 * rim, and the rim was being thrown away. Primary still wins any field both read.
 */
export function mergeTakeoffs(primary: TakeoffFacts, secondary: TakeoffFacts): TakeoffFacts {
  return reconcileTakeoff({
    ...primary,
    structures: [...primary.structures, ...secondary.structures],
    sewers: [...primary.sewers, ...secondary.sewers],
    catchbasins: [...primary.catchbasins, ...secondary.catchbasins],
    watermain: [...primary.watermain, ...secondary.watermain],
    watermainSpecials: [...primary.watermainSpecials, ...secondary.watermainSpecials],
    watermainValves: [...primary.watermainValves, ...secondary.watermainValves],
    warnings: [...primary.warnings, ...secondary.warnings],
    withheld: [...(primary.withheld ?? []), ...(secondary.withheld ?? [])],
    // Only present when a vector page contributed records — spreading the
    // key unconditionally would add an empty array to text/transcript merges.
    ...(primary.calibrations || secondary.calibrations
      ? { calibrations: [...(primary.calibrations ?? []), ...(secondary.calibrations ?? [])] }
      : {}),
  });
}
