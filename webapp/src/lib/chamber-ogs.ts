/**
 * chamber-ogs.ts — S11 chamber/OGS specialist (PR70, Stage 1).
 *
 * Census (pr67_evidence.md): 11/26 golden projects carry chamber/OGS/
 * storage rows worth a median ~21% of job SALE$; extraction formed a
 * minority and priced none. Stage 1 is FORMING only: a labelled chamber
 * system becomes a structure row carrying its verbatim designation, any
 * stated bed area / storage volume, a blank price, and an explicit
 * withheld question for the estimator ("enter supplier price"). No
 * price is ever invented here (Stage 2 priors are a later PR).
 *
 * Detector (conjunctive, fail-closed): a chamber-family signal (brand,
 * model code, or system noun) AND callout shape (short, label-anchored
 * or block-headed) AND not existing / not by-other / not spec prose.
 * Suspect tier (brand in notes prose, MC/SC model codes, unnumbered
 * generic systems) records diagnostics and forms NOTHING. MC/SC codes
 * in particular never form structure rows (PR25: the estimator carries
 * them zero times as structures).
 *
 * SME scope (2026-12-30): drawn-but-unlabelled is out; capture
 * completeness is KR1, pricing KR2; label chambers as what they are.
 */
import { SpecialistFiring, StructureFact, TakeoffFacts, WithheldItem } from './types';
import { normalizeLabel } from './compare-facts';

export const CHAMBER_OGS_ID = 'S11-chamber-ogs';
export const CHAMBER_OGS_MAX_FACTS = 8;

export type ChamberShape = 'A' | 'B' | 'C';

/**
 * PR75 (Kiro 2026-12-30): Jellyfish, valve chamber and BFP are priced
 * as regular manholes (manhole-proxy), flagged, in their own workbook
 * section — not storm/sanitary. CULTEC and other chamber systems stay
 * blank + supplier-quote question. This predicate is the single
 * definition costing + spreadsheet share.
 */
export function isManholeProxyChamber(description: string): boolean {
  const d = description.toUpperCase();
  return /\bJELLYFISH\b/.test(d)
    || /^JF\s*-?\s*\d/.test(d)
    || /\bVALVE\s+CHAMBER\b/.test(d)
    || /^BFP\b/.test(d)
    || /\bBACKFLOW\s+PREVENTER\b/.test(d);
}

/** PR82: split chamber/OGS rows into truly blank-priced (supplier quote)
 * vs manhole-proxy priced (JF/valve/BFP). The debug bundle previously
 * listed proxy rows as blank, overstating the unpriced gap. */
export function chamberPriceFlags(descriptions: string[]): {
  blank: string[];
  proxyPriced: string[];
} {
  const blank: string[] = [];
  const proxyPriced: string[] = [];
  for (const d of descriptions) {
    if (!/CHAMBER|CULTEC|JELLYFISH|\bJF\b|BFP|OGS/i.test(d)) continue;
    (isManholeProxyChamber(d) ? proxyPriced : blank).push(d);
  }
  return { blank, proxyPriced };
}

export interface ChamberCandidate {
  label: string;
  model: string | null;
  shape: ChamberShape;
  structureType: 'CHAMBER' | 'OGS';
  signals: string[];
  bedAreaM2: number | null;
  storageVolumeM3: number | null;
  topElevation: number | null;
  lowInvert: number | null;
  evidence: string;
  page?: number;
  tile?: number;
}

export interface ChamberSuspect {
  evidence: string;
  reason: string;
}

const PROSE_RE = /\b(SHALL|SEE\s+DETAIL|ASTM|AWWA|DRAWING\s+OF|PER\s+T-\d|AS\s+PER|NOTES?\b.*\bSEE)\b/i;
const EXISTING_RE = /^\s*(EX|EXIST(?:ING)?)\.?\s/i;
const BY_OTHER_RE = /\bBY\s+OTHER/i;
// MC/SC proprietary arch/separator codes: PR25 non-forming, suspect only.
const MC_SC_RE = /\b(?:MC|SC)[-\s]?\d{3,4}\b/i;

function num(s: string): number {
  return parseFloat(s.replace(/,/g, ''));
}

/** Stated bed/system area + storage volume + chamber elevations from a
 *  candidate's block context lines. Stated only — never derived. */
export function chamberContext(lines: string[]): {
  bedAreaM2: number | null; storageVolumeM3: number | null;
  topElevation: number | null; lowInvert: number | null;
} {
  const text = lines.join(' ');
  const area = /(?:BED|SYSTEM|FOOT\s*PRINT|FOOTPRINT)\s*AREA\s*[:=]?\s*([\d,]+(?:\.\d+)?)\s*(?:SQ\.?\s*M|M2|M²)/i.exec(text)
    ?? /([\d,]+(?:\.\d+)?)\s*(?:SQ\.?\s*M|M2|M²)\s*(?:FOOT\s*PRINT|FOOTPRINT|BED|SYSTEM)/i.exec(text);
  const vol = /(?:DETENTION|RETENTION|STORAGE|TOTAL\s+CHAMBER|CHAMBER)\s*(?:VOLUME)?\s*[:=]?\s*([\d,]+(?:\.\d+)?)\s*(?:M3|M³|CU\.?\s*M)/i.exec(text);
  const top = /TOP\s+OF\s+CHAMBERS?\s*[:=]?\s*(\d{2,3}(?:\.\d{1,3})?)/i.exec(text);
  const bot = /BOTTOM\s+OF\s+CHAMBERS?\s*[:=]?\s*(\d{2,3}(?:\.\d{1,3})?)/i.exec(text);
  return {
    bedAreaM2: area ? num(area[1]) : null,
    storageVolumeM3: vol ? num(vol[1]) : null,
    topElevation: top ? num(top[1]) : null,
    lowInvert: bot ? num(bot[1]) : null,
  };
}

/**
 * Classify one line (with its block context) as a chamber/OGS candidate,
 * a suspect (recorded, never formed), or neither.
 */
export function detectChamberLine(
  line: string,
  contextLines: string[] = [],
): { candidate: ChamberCandidate } | { suspect: ChamberSuspect } | null {
  const raw = line.trim();
  if (!raw || raw.length > 90) return null;
  const upper = raw.toUpperCase();
  const ctx = chamberContext([raw, ...contextLines]);
  const base = { ...ctx, evidence: raw };
  const suspect = (reason: string) => ({ suspect: { evidence: raw, reason } });

  const familySignal =
    /\b(CULTEC|JELLYFISH|STORMCEPTOR|STORMTECH|STORMTRAP|CONTECH|TRITON|RECHARGER|CONTACTOR|OGS|OIL[\s-]*GRIT|GALLERY|TANK|CHAMBER|BFP|BACKFLOW)\b/i.test(raw)
    || /\b(JF|EF|STC|DCVC)[-\s]?\d/i.test(raw);
  if (!familySignal && !MC_SC_RE.test(raw)) return null;

  if (MC_SC_RE.test(raw)) return suspect('MC/SC model code — PR25 non-forming (priced outside structures table)');
  if (EXISTING_RE.test(raw) || /\bEX\.\s*(STC|JF|OGS|CHAMBER|TANK)/i.test(raw)) return suspect('existing system — recorded, not formed');
  if (BY_OTHER_RE.test(raw)) return suspect('by other — out of scope');
  if (PROSE_RE.test(raw)) return suspect('spec/notes prose — suspect tier, dispatches nothing');

  // CULTEC product: "CULTEC RECHARGER 150XLHD", "RECHARGER 902HD".
  // The XL grade is the Keele form the old grammar missed (pr67).
  let m = /\b(?:CULTEC\s+)?(?:RECHARGER|CONTACTOR)\s*(\d{2,4})\s*-?\s*(XL)?HD\b/i.exec(raw);
  if (m) {
    const model = `${m[1]}${m[2] ? 'XL' : ''}HD`;
    return { candidate: { ...base, label: `CULTEC ${model}`, model, shape: 'B', structureType: 'CHAMBER', signals: ['cultec-product'] } };
  }
  // CULTEC C-code with brand: "CULTEC C100HD CHAMBERS".
  m = /\bCULTEC\s+(C[-\s]?\d{2,4}(?:[-\s]?HD)?)\b/i.exec(raw);
  if (m) {
    const model = m[1].replace(/[\s-]/g, '').toUpperCase();
    return { candidate: { ...base, label: model, model, shape: 'B', structureType: 'CHAMBER', signals: ['cultec-brand-code'] } };
  }
  // Brand + Jellyfish id: "JELLYFISH JF4-1-1", "PROPOSED JELLYFISH JF4-1-1 UNIT".
  m = /\bJELLYFISH\s+(?:UNIT\s+)?JF\s*-?\s*(\d+(?:-\d+)+)\b/i.exec(raw);
  if (m) {
    const model = `JF ${m[1]}`;
    return { candidate: { ...base, label: model, model, shape: 'A', structureType: 'OGS', signals: ['brand-jellyfish'] } };
  }
  // Jellyfish size form inside a host block: "JF4 (JELLYFISH FILTER,
  // INLET MANHOLE)" (Keele live read). The hyphenated cartridge id was
  // not transcribed; form the unit under its stated JF size designation
  // rather than inventing the -1-1 suffix.
  m = /\bJF\s*-?\s*(\d+)\b[^\n]*\bJELLYFISH\b/i.exec(raw)
    ?? /\bJELLYFISH\b[^\n]*\bJF\s*-?\s*(\d+)\b/i.exec(raw);
  if (m) {
    const model = `JF${m[1]}`;
    return { candidate: { ...base, label: model, model, shape: 'A', structureType: 'OGS', signals: ['jellyfish-size-form'] } };
  }
  // OGS end-of-flow component named as its own label: "OGS EF04".
  m = /^\s*(?:PROP(?:OSED)?\.?\s+)?OGS\s*\d*\s*[- ]\s*EF\s*-?\s*(\d+)\s*$/i.exec(raw);
  if (m) {
    const label = `EF ${m[1].padStart(2, '0')}`;
    return { candidate: { ...base, label, model: label, shape: 'A', structureType: 'OGS', signals: ['ogs-ef-component'] } };
  }
  // Numbered gallery: "INFILTRATION GALLERY # 1", "INF.GALLERY 2".
  // Unnumbered gallery is suspect (Wigmore negative: no truth row).
  m = /\b(?:INFILTRATION|INF)\.?\s+GALLERY\s*(?:#|NO\.?)?\s*(\d+)\b/i.exec(raw);
  if (m) {
    const label = `INFILTRATION GALLERY ${m[1]}`;
    return { candidate: { ...base, label, model: label, shape: 'B', structureType: 'CHAMBER', signals: ['numbered-gallery'] } };
  }
  if (/\bGALLERY\b/i.test(raw)) return suspect('unnumbered gallery — suspect tier');
  // Tank systems: numbered, or whole-line noun with stated area/volume
  // in the block. Bare "STORM TANK" / "DETENTION CHAMBER" stay suspect
  // (Georgian / Orillia negatives carry no truth row).
  m = /\b(INFILTRATION|DETENTION|RETENTION|STORAGE|STM|STORM)\.?\s+TANK\s*(?:#|NO\.?)?\s*(\d+)\b/i.exec(raw);
  if (m) {
    const label = `${m[1].toUpperCase()} TANK ${m[2]}`;
    return { candidate: { ...base, label, model: label, shape: 'B', structureType: 'CHAMBER', signals: ['numbered-tank'] } };
  }
  m = /^\s*(?:PROP(?:OSED)?\.?\s+)?(INFILTRATION|DETENTION|RETENTION|STORAGE)\s+TANK\s*$/i.exec(raw);
  if (m && (ctx.bedAreaM2 != null || ctx.storageVolumeM3 != null)) {
    const label = `${m[1].toUpperCase()} TANK`;
    return { candidate: { ...base, label, model: label, shape: 'B', structureType: 'CHAMBER', signals: ['tank-with-stated-size'] } };
  }
  if (/\bTANK\b/i.test(raw) && !/\b(TANK\s+(?:AND|VENT|COMPACTED)|CONCRETE\s+TANK\s+AIR)/i.test(raw)) {
    return suspect('tank mention without number or stated size — suspect tier');
  }
  // Shape C: numbered valve/meter chamber, or bare BFP label.
  m = /^\s*(?:PROP(?:OSED)?\.?\s+)?(VALVE|METER|SAMPLING|MAINTENANCE)\s+CHAMBER\s*(?:#|NO\.?)?\s*(\d+[A-Z]?)\s*$/i.exec(raw);
  if (m) {
    const label = `${m[1].toUpperCase()} CHAMBER ${m[2].toUpperCase()}`;
    return { candidate: { ...base, label, model: label, shape: 'C', structureType: 'CHAMBER', signals: ['numbered-valve-chamber'] } };
  }
  // PR74: unnumbered whole-line valve/meter chamber (Keele desired
  // "VALVE CHAMBER", -$13,544 when missed). Whole-line anchoring is
  // the guard, same as bare BFP below; numbered form above wins first.
  m = /^\s*(?:PROP(?:OSED)?\.?\s+)?(VALVE|METER|SAMPLING|MAINTENANCE)\s+CHAMBER\s*$/i.exec(raw);
  if (m) {
    const label = `${m[1].toUpperCase()} CHAMBER`;
    return { candidate: { ...base, label, model: label, shape: 'C', structureType: 'CHAMBER', signals: ['unnumbered-valve-chamber'] } };
  }
  if (/^\s*(?:PROP(?:OSED)?\.?\s+)?BFP\s*$/i.test(raw)
    || /^\s*(?:PROP(?:OSED)?\.?\s+)?BACKFLOW\s+PREVENTER\s*$/i.test(raw)) {
    return { candidate: { ...base, label: 'BFP', model: 'BFP', shape: 'C', structureType: 'CHAMBER', signals: ['bfp-label'] } };
  }
  if (/\bCHAMBER\b/i.test(upper)) return suspect('chamber mention without model/number — suspect tier');
  return null;
}

/** Is this existing fact already a chamber-family row S11 owns? */
export function isChamberFact(s: StructureFact): boolean {
  if (s.structureType === 'CHAMBER' || s.structureType === 'OGS') return true;
  return /^(JF|EF)\s*-?\d/i.test(s.description)
    || /\b(CULTEC|OGS|OIL\s*GRIT|GALLERY|TANK|CHAMBER|BFP)\b/i.test(s.description)
    || /^\d{2,4}\s*(XL)?HD$/i.test(s.description.trim());
}

function modelCore(label: string): string | null {
  const m = /\b([A-Z]{1,3})[- ]?(\d{2,5})(?:XL)?(?:HD)?\b/i.exec(label.toUpperCase());
  return m ? `${m[1]}${m[2]}` : null;
}

function sameSystem(a: string, b: string): boolean {
  if (normalizeLabel(a) === normalizeLabel(b)) return true;
  // Cultec product designation, with or without brand: "150 XLHD" is
  // "CULTEC 150XLHD".
  const prod = (s: string) => {
    const m = /\b(\d{2,4})\s*(XL)?HD\b/i.exec(s);
    return m ? `${m[1]}${m[2] ? 'XL' : ''}HD` : null;
  };
  const pa = prod(a); const pb = prod(b);
  if (pa && pb) return pa === pb;
  const ca = modelCore(a); const cb = modelCore(b);
  return ca != null && ca === cb;
}

function priceQuestion(c: {
  label: string; model: string | null; shape: ChamberShape;
  bedAreaM2?: number | null; storageVolumeM3?: number | null;
}): WithheldItem {
  const stated = [
    c.model && c.model !== c.label ? `model ${c.model}` : null,
    c.bedAreaM2 != null ? `stated area ${c.bedAreaM2} m²` : null,
    c.storageVolumeM3 != null ? `stated volume ${c.storageVolumeM3} m³` : null,
  ].filter(Boolean).join(', ');
  if (isManholeProxyChamber(c.label)) {
    return {
      entity: c.label,
      field: 'price',
      kind: 'defaulted',
      question:
        `⚠ MANHOLE-PROXY PRICE: ${c.label}${stated ? ` (${stated})` : ''} is priced as a regular ` +
        `manhole (precast lookup by diameter/depth) in the separate CHAMBERS section, per Kiro ` +
        `2026-12-30 — this is a proxy, not a supplier quote. Confirm/replace with the supplier price.`,
      defaultApplied: { value: 'regular manhole pricing', source: 'Kiro direction 2026-12-30 (PR75): JF/valve chamber/BFP as regular manholes, flagged, separate section' },
    };
  }
  return {
    entity: c.label,
    field: 'price',
    kind: 'withheld',
    question:
      `Chamber/OGS system ${c.label}${stated ? ` (${stated})` : ''} — shape ${c.shape} row, ` +
      `price left blank: enter the supplier price. No price was read off the drawings and none was invented.`,
    defaultApplied: null,
  };
}

export interface ChamberOgsResult {
  facts: TakeoffFacts;
  firing: SpecialistFiring | null;
}

/**
 * Apply S11 to assembled facts: form candidates not already present,
 * enrich/rename chamber rows the generalist formed (S11 owns the
 * chamber-family label/model/area/volume fields), attach the blank-
 * price question to every chamber row, enforce the ≤8 budget.
 * Pure: returns new facts only when something changed.
 */
export function applyChamberOgs(
  facts: TakeoffFacts,
  candidates: ChamberCandidate[],
  suspects: ChamberSuspect[] = [],
): ChamberOgsResult {
  const structures = facts.structures.map((s) => ({ ...s }));
  const withheld = [...(facts.withheld ?? [])];
  const warnings = [...facts.warnings];
  let formed = 0; let enriched = 0; let budgetRefused = 0;
  const shapes: Record<string, number> = { A: 0, B: 0, C: 0 };

  const chamberCount = () => structures.filter(isChamberFact).length;

  // Enrich generalist-formed chamber rows from matching candidates
  // (e.g. parser-formed "150 XLHD" -> "CULTEC 150XLHD" + stated area).
  for (const c of candidates) {
    const hit = structures.find((s) => isChamberFact(s) && sameSystem(s.description, c.label));
    if (!hit) continue;
    let changed = false;
    if (normalizeLabel(hit.description) !== normalizeLabel(c.label)
      && /^\d{2,4}\s*(XL)?HD$/i.test(hit.description.trim())) {
      hit.description = c.label; changed = true;
    }
    if (hit.structureType !== 'CHAMBER' && hit.structureType !== 'OGS') {
      hit.structureType = c.structureType; changed = true;
    }
    if (hit.systemModel == null && c.model) { hit.systemModel = c.model; changed = true; }
    if (hit.chamberShape == null) { hit.chamberShape = c.shape; changed = true; }
    if (hit.bedAreaM2 == null && c.bedAreaM2 != null) { hit.bedAreaM2 = c.bedAreaM2; changed = true; }
    if (hit.storageVolumeM3 == null && c.storageVolumeM3 != null) { hit.storageVolumeM3 = c.storageVolumeM3; changed = true; }
    if (hit.topElevation == null && c.topElevation != null) { hit.topElevation = c.topElevation; changed = true; }
    if (hit.lowInvert == null && c.lowInvert != null) { hit.lowInvert = c.lowInvert; changed = true; }
    if (changed) enriched++;
  }

  // Form candidates with no existing row.
  const seen = new Set<string>();
  for (const c of candidates) {
    const key = normalizeLabel(c.label);
    if (seen.has(key)) continue;
    seen.add(key);
    if (structures.some((s) => sameSystem(s.description, c.label))) continue;
    if (chamberCount() >= CHAMBER_OGS_MAX_FACTS) { budgetRefused++; continue; }
    structures.push({
      description: c.label,
      topElevation: c.topElevation,
      lowInvert: c.lowInvert,
      highInvert: null,
      pipeOutDiameter: null,
      structureType: c.structureType,
      depth: null,
      diameter: null,
      systemModel: c.model,
      chamberShape: c.shape,
      bedAreaM2: c.bedAreaM2,
      storageVolumeM3: c.storageVolumeM3,
      source: {
        method: c.tile != null ? 'transcript' : 'text-layer',
        ...(c.page != null ? { page: c.page } : {}),
        ...(c.tile != null ? { tile: c.tile } : {}),
        evidence: c.evidence,
        producer: CHAMBER_OGS_ID,
        family: 'chamber-ogs',
      },
    });
    formed++;
    shapes[c.shape]++;
    warnings.push(isManholeProxyChamber(c.label)
      ? `⚠ ${c.label} formed by S11 (shape ${c.shape}) — priced as a regular manhole (proxy) in the ` +
        `separate CHAMBERS section; confirm the supplier price.`
      : `Chamber/OGS system ${c.label} formed by S11 (shape ${c.shape}) — listed as a structure row ` +
        `with no price; enter the supplier price.`);
  }

  // Every chamber row carries the blank-price question (AUDIT), once.
  let questions = 0;
  for (const s of structures) {
    if (!isChamberFact(s)) continue;
    if (s.chamberShape == null) {
      s.chamberShape = /\b(VALVE|METER|BFP|BACKFLOW)\b/i.test(s.description) ? 'C'
        : /\b(JF|OGS|OIL|EF)\b/i.test(s.description) || /^(JF|EF)/i.test(s.description) ? 'A' : 'B';
      if (s.structureType == null) s.structureType = s.chamberShape === 'A' ? 'OGS' : 'CHAMBER';
    }
    if (!withheld.some((w) => w.entity === s.description && w.field === 'price')) {
      withheld.push(priceQuestion({
        label: s.description, model: s.systemModel ?? null, shape: s.chamberShape,
        bedAreaM2: s.bedAreaM2, storageVolumeM3: s.storageVolumeM3,
      }));
      questions++;
    }
  }

  // PR74: suspect mentions are named in AUDIT, not just counted —
  // a missing BFP/valve/2400-class row must be visible as a question,
  // never a silent absence (PR73). Deduped, capped.
  const suspectSeen = new Set<string>();
  let suspectQuestions = 0;
  for (const suspect of suspects) {
    const key = normalizeLabel(suspect.evidence);
    if (!key || suspectSeen.has(key) || suspectQuestions >= 8) continue;
    suspectSeen.add(key);
    if (withheld.some((w) => w.entity === suspect.evidence && w.field === 'forming')) continue;
    withheld.push({
      entity: suspect.evidence,
      field: 'forming',
      kind: 'withheld',
      question: `Chamber/OGS mention "${suspect.evidence}" was NOT formed as a structure row (${suspect.reason}). Verify against the plan — if it is a priced structure/chamber, add it by hand.`,
      defaultApplied: null,
    });
    suspectQuestions++;
  }

  const fired = formed + enriched;
  if (fired === 0 && questions === 0 && suspectQuestions === 0 && budgetRefused === 0) {
    return { facts, firing: null };
  }
  return {
    facts: { ...facts, structures, withheld, warnings },
    firing: {
      fired,
      detail: {
        candidates: candidates.length,
        formed,
        enriched,
        suspect: suspects.length,
        budgetRefused,
        shapeA: shapes.A, shapeB: shapes.B, shapeC: shapes.C,
        questions,
      },
    },
  };
}
