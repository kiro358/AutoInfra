/**
 * Costing stage (deterministic).
 *
 * The extraction stage (extraction.ts) returns only physical facts read off the
 * drawings. Every dollar amount, labor rate, and standard fee is applied here,
 * from one explicit, versioned, unit-tested rule table — never guessed by the LLM.
 *
 * priceTakeoff(facts, rules) is a pure function: TakeoffFacts -> ExtractionResult.
 */
import {
  TakeoffFacts,
  ExtractionResult,
  Manhole,
  CatchbasinSummary,
  SewerRun,
  WatermainRun,
  WatermainSpecial,
  WatermainValve,
  WithheldItem,
} from './types';
import { snapToMHSize } from './geometry';
import { isManholeProxyChamber } from './chamber-ogs';
import { assessConfidence } from './confidence';
import { TEMPLATE_LAYOUT, blockCapacity, MH_DIAMETERS } from './constants';
import { classifySystems } from './system-classification';
import { deriveRunDepth } from './run-depth';

export interface CostingRules {
  /** Per-structure material/labor surcharges, matched by token in the description. */
  structureSurcharge: {
    token: string;
    addMaterials: number;
    addLE: number;
  }[];
  catchbasin: {
    defaultWallThickness: number;
    defaultDepth: number;
    defaultAddMaterials: number;
  };
  laborRates: {
    scbLabor: number;
    dcbLabor: number;
    dicbFC: number;
    ddicbFC: number;
  };
  pipeAddOns: {
    insulation: { mtrlPerM: number; lePerM: number };
    connection: { mtrl: number; le: number };
    wye: { mtrl: number };
  };
  standardFees: {
    videoPerM: number;
    layout: number;
    asBuilt: number;
  };
  watermain: {
    specialAnodeCost: number;
    valveBoxCost: number;
    valveAnodeCost: number;
    valveLaborPerValve: number;
  };
}

/**
 * Default costing rules — ported verbatim from the magic numbers that previously
 * lived inside extraction.ts (parseRawExtraction + applyDeterministicHeuristics).
 * These are estimator defaults and SHOULD be tuned per client / from a price book.
 * The order of structureSurcharge matters: first matching token wins.
 */
export const DEFAULT_COSTING: CostingRules = {
  structureSurcharge: [
    // PR99 SME (2027-01-02): $900 material adder on ALL catch basin
    // manholes — CBMH and DCBMH alike (corpus: CBMH 900 x364, DCBMH
    // 900 x18, DCBMH 1800 x0; the old DCBMH 1800 was prod-invented).
    { token: 'DCBMH', addMaterials: 900, addLE: 0 },
    { token: 'CBMH', addMaterials: 900, addLE: 0 },
    { token: 'EXT.DROP', addMaterials: 3000, addLE: 3000 },
    { token: 'DROP', addMaterials: 3000, addLE: 3000 },
    { token: 'VALVE CHAMBER', addMaterials: 3000, addLE: 3000 },
    { token: 'DCVC', addMaterials: 3000, addLE: 3000 },
    // PR98 exact-formula batch: orifice plate $1,500 + $500 (SME
    // 2026-12-30 round 3; corpus (1500,500) pair x15, e.g. "MH 3/O.P.").
    // "/O.P" requires the slash form so initials cannot trigger it.
    { token: 'ORIFICE', addMaterials: 1500, addLE: 500 },
    { token: '/O.P', addMaterials: 1500, addLE: 500 },
    { token: 'OCS', addMaterials: 1500, addLE: 500 },
  ],
  catchbasin: {
    defaultWallThickness: 4,
    defaultDepth: 2.2,
    defaultAddMaterials: 900,
  },
  laborRates: {
    scbLabor: 200,
    dcbLabor: 250,
    dicbFC: 465,
    ddicbFC: 715,
  },
  pipeAddOns: {
    // SME 2026-12-30 round 3: insulation $100/m material + $50/m labour.
    insulation: { mtrlPerM: 100, lePerM: 50 },
    // PR98: CONN. adder $3,000 + $3,000 (corpus 67/81 rows, 60/73
    // deduped; the old 500/250 was the corpus's rarest exception, 1 row).
    connection: { mtrl: 3000, le: 3000 },
    wye: { mtrl: 880 },
  },
  standardFees: {
    videoPerM: 15, // SME $15/linear metre (PR72)
    layout: 5000,
    asBuilt: 5000,
  },
  watermain: {
    specialAnodeCost: 100,
    valveBoxCost: 285,
    valveAnodeCost: 150,
    // PR98: template $LAB/V column is blank and corpus implied labour
    // is modal $0 at every size (exactly $150 in 1/122 rows) — the
    // $150/valve was prod-invented. Leave blank.
    valveLaborPerValve: 0,
  },
};

/**
 * Sewer type/class factor by pipe diameter — an estimator convention, not a
 * reading (PR 2's experiment H2): across the golden truths, a
 * majority-per-diameter lookup explains 92.0% of stated typeClass values
 * (573/623 runs), so when a run's class is unstated it is derived from this
 * table at pricing and recorded on the AUDIT sheet as `derived`. Agreement
 * is per-diameter — the small diameters are unanimous, the trunk sizes are
 * bare majorities — and the agreement travels with each derived value so
 * the estimator can see how far to trust it. Every diameter in the table
 * holds a strict majority of its census runs; a diameter outside the table
 * gets NO value (the class stays blank and the run is recorded as a
 * withheld question instead). A class stated on the drawing always wins:
 * the table only fills nulls.
 *
 * Census: truth workbooks of all 26 golden projects (PR 11, 2026-10-13) —
 * the same cross-tab as H2, reproduced exactly (573/623 = 92.0%).
 */
export interface TypeClassTableEntry {
  typeClass: number;
  /** Truth runs at this diameter that stated a class. */
  censusRuns: number;
  /** Share of those runs whose stated class equals the table value. */
  agreement: number;
}

export const TYPECLASS_BY_DIAMETER: Readonly<Record<number, TypeClassTableEntry>> = {
  100: { typeClass: 2.35, censusRuns: 9, agreement: 1 },
  150: { typeClass: 2.35, censusRuns: 60, agreement: 1 },
  200: { typeClass: 2.35, censusRuns: 93, agreement: 1 },
  250: { typeClass: 2.35, censusRuns: 125, agreement: 1 },
  300: { typeClass: 2.35, censusRuns: 112, agreement: 0.982 },
  375: { typeClass: 2.35, censusRuns: 59, agreement: 0.966 },
  450: { typeClass: 2.35, censusRuns: 43, agreement: 0.744 },
  525: { typeClass: 1.3, censusRuns: 43, agreement: 0.651 },
  600: { typeClass: 1.3, censusRuns: 32, agreement: 0.531 },
  675: { typeClass: 1.3, censusRuns: 20, agreement: 0.85 },
  750: { typeClass: 1.3, censusRuns: 11, agreement: 0.818 },
  825: { typeClass: 1.3, censusRuns: 10, agreement: 1 },
  975: { typeClass: 1.4, censusRuns: 1, agreement: 1 },
  1050: { typeClass: 1.3, censusRuns: 3, agreement: 1 },
  1500: { typeClass: 1.3, censusRuns: 2, agreement: 1 },
};

/** The standard per-project sewer fees, in the order they are appended. */
export const STANDARD_FEE_KINDS = ['VIDEO', 'LAYOUT', 'AS BUILT'] as const;
export type StandardFeeKind = (typeof STANDARD_FEE_KINDS)[number];

/** Which standard fee (if any) a sewer row label names. */
export function standardFeeKind(runLabel: string | null | undefined): StandardFeeKind | null {
  const upper = (runLabel || '').toUpperCase();
  return STANDARD_FEE_KINDS.find((k) => upper.includes(k)) ?? null;
}

/**
 * SHORT vs LONG template selection. SHORT is used only when EVERYTHING fits its
 * fixed rows (see constants.ts::TEMPLATE_LAYOUT) — otherwise rows would be dropped.
 *
 * @param sewerRows  sewer rows that need their own run row, i.e. EXCLUDING the
 *                   standard VIDEO/LAYOUT/AS BUILT fees (SHORT has dedicated rows for those)
 */
export function determineTemplateType(
  sewerRows: number,
  structures = 0,
  watermainRuns = 0
): 'SHORT' | 'LONG' {
  const short = TEMPLATE_LAYOUT.SHORT;
  const fits =
    sewerRows <= blockCapacity(short.sewers) &&
    structures <= blockCapacity(short.manholes) &&
    watermainRuns <= blockCapacity(short.watermainRuns);
  return fits ? 'SHORT' : 'LONG';
}

/** Normalize a structure/run label into comparable manhole tokens. */
function getCleanMHTokens(label: string): string[] {
  if (!label || typeof label !== 'string') return [];
  const upper = label.toUpperCase();
  const withHyphen = upper.replace(/\bTO\b/gi, '-');
  const withoutSpaces = withHyphen.replace(/\s+/g, '');
  const cleanLabel = withoutSpaces.replace(/\/INS/g, '').replace(/CONN/g, '');
  return cleanLabel.split('-').filter(Boolean);
}

/** PR72 SME display naming: spaced structure/run endpoint labels
 *  ("MH 8", "CBMH 6", "JF 4-1-1", "MH 10-MH 9 /INS.") in the workbook,
 *  without changing fact identity/scoring upstream. */
export function displayLabel(label: string): string {
  return (label || '')
    // PR85: desired-sheet insulated suffix style "A-B /INS.".
    .replace(/\s*\/\s*INS\.?\s*$/i, ' /INS.')
    .replace(/\b(DDICB|DCBMH|DICB|CBMH|DCB|STMH|SANMH|MHTEE|OCS|FES|CB|MH|HS|HW|OS|JF|EF)(\d)/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Apply costing rules and deterministic geometry derivation to raw facts,
 * producing a fully-priced ExtractionResult ready for the spreadsheet template.
 */
export function priceTakeoff(
  facts: TakeoffFacts,
  rules: CostingRules = DEFAULT_COSTING
): ExtractionResult {
  // Withheld/derived bookkeeping: carried in from the facts (values the
  // assembly never read) and extended below with every default or derivation
  // THIS function applies, so the workbook's AUDIT sheet can show the
  // estimator every number that was not read off the drawings. Recording
  // never changes a value — the defaults below are exactly the ones that
  // were always applied; they just stop being silent.
  const withheld: WithheldItem[] = [...(facts.withheld ?? [])];

  // PR72 SME convention: V/|| = 1.1 native backfill, recorded once.
  // PR85 run depth: derived per run from endpoint structures where the
  // label names them (run-depth.ts — mean endpoint pipe depth, nearest
  // 0.1m; corpus MAE 0.114 excl. chamber endpoints); the PR72 flat
  // 1.5m remains only as the flagged fallback for runs whose endpoints
  // cannot be resolved (dimension-only labels, ambiguous tokens,
  // chamber-only ends). No 1.5m floor on derived depths: tested
  // against the corpus and it worsened the fit (INS MAE 0.202->0.250).
  if (facts.sewers.some((s) => !s.isLineItem)) {
    withheld.push({
      entity: 'Sewer runs', field: 'ocSc', kind: 'defaulted',
      question: 'V/|| backfill factor priced at 1.1 native backfill for every run (SME default; soil report governs in reality).',
      defaultApplied: { value: 1.1, source: 'SME convention default (PR72)' },
    });
  }
  let sewerDepthDefaulted = 0;
  // PR98: estimator lengths are integer metres, rounded UP (truth
  // 966/966 sewer + 79/79 WM integer; corpus 2,020/2,020). Ceil at
  // pricing so pipe, insulation, VIDEO and tracer all use the same
  // integer length. Null/zero lengths stay blank (never invented).
  let lengthsCeiled = 0;
  const ceilLength = (len: number | null | undefined): number | null => {
    if (len == null || !(len > 0)) return len ?? null;
    const c = Math.ceil(len);
    if (c !== len) lengthsCeiled++;
    return c;
  };

  // --- Sewers first (manhole diameters depend on connected pipe sizes) ---
  const sewers: SewerRun[] = facts.sewers.map((s, i) => {
    const length = s.isLineItem ? s.length : ceilLength(s.length);
    let addMaterials = 0;
    let addLE = 0;
    if (length && !s.isLineItem) {
      const label = (s.runLabel || '').toUpperCase();
      // PR98 branch-precedence fix: adders STACK. The old if/else chain
      // took only the first branch, so a CONN+INS run got insulation
      // only and missed the $6,000 connection adder (corpus stacks:
      // CONN+INS rows carry insulation on top of 3000/3000).
      if (label.includes('/INS')) {
        addMaterials += length * rules.pipeAddOns.insulation.mtrlPerM;
        addLE += length * rules.pipeAddOns.insulation.lePerM;
      }
      if (label.includes('CONN')) {
        addMaterials += rules.pipeAddOns.connection.mtrl;
        addLE += rules.pipeAddOns.connection.le;
      }
      if (label.includes('WYE')) {
        addMaterials += rules.pipeAddOns.wye.mtrl;
      }
    }
    // Type/class factor: the workbooks state it by diameter convention (H2),
    // not as an independent reading. A stated class passes through untouched
    // and unrecorded; an unstated one is derived from the census table when
    // the diameter is in it, and recorded either way it resolves — a derived
    // value with its census agreement, or a withheld question when the
    // diameter is outside the calibrated table.
    // PR94: a stated class outside the template's 1.x/2.x factor range is
    // a misparse (baseline: SDR35/28/65/18 read as the class on 95 runs),
    // not a class — treat it as unstated so the census derivation below
    // prices the run, and record the substitution on the AUDIT sheet.
    let typeClass = s.typeClass;
    if (typeClass != null && !(typeClass >= 1 && typeClass < 3)) {
      withheld.push({
        entity: s.runLabel || `Sewer run ${i + 1}`, field: 'typeClass', kind: 'defaulted',
        question: `Pipe class factor read as ${typeClass}, which is outside the template's 1.x/2.x class range (likely an SDR rating misread as the class) — re-derived from the diameter convention instead. Confirm the class.`,
        defaultApplied: null,
      });
      typeClass = null;
    }
    if (typeClass == null && !s.isLineItem && s.pipeDiameter != null) {
      const entry = TYPECLASS_BY_DIAMETER[s.pipeDiameter];
      const entity = s.runLabel || `Sewer run ${i + 1}`;
      if (entry) {
        typeClass = entry.typeClass;
        withheld.push({
          entity,
          field: 'typeClass',
          kind: 'derived',
          question: `Pipe class factor not stated for this run; taken from the diameter convention table (Ø${s.pipeDiameter}mm → ${entry.typeClass}). Confirm.`,
          defaultApplied: { value: entry.typeClass, source: `derived: typeClass-by-diameter census table (Ø${s.pipeDiameter}mm: ${entry.censusRuns} truth runs, ${Math.round(entry.agreement * 100)}% agreement)` },
        });
      } else {
        withheld.push({
          entity,
          field: 'typeClass',
          kind: 'withheld',
          question: `Pipe class factor not stated for this Ø${s.pipeDiameter}mm run, and the diameter is outside the calibrated convention table — left blank. Confirm the class.`,
          defaultApplied: null,
        });
      }
    }
    // PR85 depth: stated wins; else derive from endpoint structures;
    // else the flagged 1.5m fallback. Provenance recorded per run.
    // PR94: a non-positive stated depth cannot price (dig-rate HLOOKUP
    // floor is 1.0m; 0/negative errors the row) — treat as unstated so
    // endpoint derivation / the flagged 1.5m fallback applies.
    let depth = s.depth != null && s.depth > 0 ? s.depth : null;
    if (depth == null && !s.isLineItem) {
      const derived = deriveRunDepth(s.runLabel, facts.structures);
      const entity = displayLabel(s.runLabel) || `Sewer run ${i + 1}`;
      if (derived) {
        depth = derived.depth;
        withheld.push({
          entity, field: 'depth', kind: 'derived',
          question: `Run depth not stated; derived as the mean endpoint pipe depth (${derived.endpoints.map((e, k) => `${displayLabel(e)} ${derived.endpointDepths[k].toFixed(2)}m`).join(', ')}) rounded to nearest 0.1m${derived.endpoints.length === 1 ? ' — single endpoint only, other end unresolved' : ''}. Confirm.`,
          defaultApplied: { value: derived.depth, source: 'derived: mean endpoint pipe depth (rim - low invert; CBMH sump excluded), nearest 0.1m (PR85)' },
        });
      } else {
        depth = 1.5;
        sewerDepthDefaulted++;
      }
    }
    return {
      item: i + 1,
      runLabel: displayLabel(s.runLabel),
      length,
      pipeDiameter: s.pipeDiameter,
      typeClass,
      slope: s.slope,
      ocSc: 1.1,
      depth: s.isLineItem ? s.depth : depth,
      addMaterials,
      addLE,
      isLineItem: s.isLineItem,
      lineItemType: s.lineItemType,
      source: s.source,
    };
  });

  if (sewerDepthDefaulted > 0) {
    withheld.push({
      entity: 'Sewer runs', field: 'depth', kind: 'defaulted',
      question: `Run depth could not be derived for ${sewerDepthDefaulted} sewer run(s) (endpoints not named/resolvable on the label) — the desired-sheet default 1.5m was priced so trench/labour calculate. Confirm depths (insulation upvert<1.2m check needs them).`,
      defaultApplied: { value: 1.5, source: 'SME/desired-sheet convention default (PR72), PR85 fallback only' },
    });
  }

  const connectedSewerDiameters = (mhDesc: string): number[] => {
    const normalizedMH = (mhDesc || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!normalizedMH) return [];
    const out: number[] = [];
    for (const sw of sewers) {
      if (sw.isLineItem || !sw.runLabel || !sw.pipeDiameter) continue;
      if (getCleanMHTokens(sw.runLabel).includes(normalizedMH)) {
        out.push(sw.pipeDiameter);
      }
    }
    return out;
  };

  // --- Manholes / structures ---
  const sizeWarnings: string[] = [];
  const manholes: Manhole[] = facts.structures.map((st, i) => {
    const inv =
      st.lowInvert !== null && st.highInvert !== null
        ? Math.min(st.lowInvert, st.highInvert)
        : st.lowInvert !== null
        ? st.lowInvert
        : st.highInvert;

    let depth = st.depth;
    if (st.topElevation !== null && inv !== null && inv !== undefined) {
      // PR72 SME: CBMH depth = TG/rim to lowest invert + 0.3m sump.
      const sump = /CBMH/i.test(st.description) ? 0.3 : 0;
      const calc = Math.round((st.topElevation - inv + sump) * 100) / 100;
      if (calc > 0) {
        depth = calc;
        withheld.push({
          entity: st.description,
          field: 'depth',
          kind: 'derived',
          question: `Depth not stated as such; computed from the read rim and invert elevations (top − low invert${/CBMH/i.test(st.description) ? ' + 0.3m CBMH sump (SME)' : ''}).`,
          defaultApplied: { value: calc, source: /CBMH/i.test(st.description) ? 'derived: topElevation − lowInvert + 0.3 (SME CBMH sump)' : 'derived: topElevation − lowInvert' },
        });
      }
    }

    const connected = connectedSewerDiameters(st.description);
    const maxPipe = connected.length > 0 ? Math.max(...connected) : 0;
    const effectivePipeOutDia = Math.max(st.pipeOutDiameter || 0, maxPipe);

    const desc = (st.description || '').toUpperCase();
    // A chamber system (Cultec, StormTech) is not a precast manhole: giving it a diameter
    // makes the template price it as one. It is priced by hand (see chamberWarning).
    const isChamber = st.structureType === 'CHAMBER' || st.structureType === 'OGS';
    // PR75 (Kiro 2026-12-30): JF / valve chamber / BFP price as regular
    // manholes (proxy, flagged, separate section). CULTEC etc. stay blank.
    const isProxy = isManholeProxyChamber(st.description);
    if (isProxy && (depth == null || depth <= 0)) {
      // Census: valve/BFP truth depth 3.0m (Keele + 060); JF varies and
      // normally carries elevations. Default only when nothing was read.
      depth = 3.0;
      withheld.push({
        entity: st.description, field: 'depth', kind: 'defaulted',
        question: `⚠ MANHOLE-PROXY: no depth/elevations read for ${st.description} — priced as a regular manhole at the 3.0m census default depth. Confirm depth and supplier price.`,
        defaultApplied: { value: 3.0, source: 'PR75 proxy default: valve/BFP truth depth 3.0m (Keele, 060 census)' },
      });
    }
    // The size stated on the drawing ("MH 2 (1800mmØ)") wins; inferring from connected
    // pipes is the fallback, and it can only ever under-size (a 300mm pipe says 1200).
    // Only a real manhole size counts as stated: a misread "(180mmØ)" for 1800 would price a
    // size the template has no row for (#N/A), so fall back to the pipe-inferred size.
    const stated = st.diameter && MH_DIAMETERS.includes(st.diameter) ? st.diameter : null;
    if (st.diameter && !stated) {
      sizeWarnings.push(`${st.description}: stated size ${st.diameter}mm is not a manhole size — sized from connected pipes instead; check the drawing.`);
    }
    const diameter = isChamber && !isProxy
      ? null
      : stated
      ? stated
      : desc.includes('DCBMH') ? 1500
      : effectivePipeOutDia > 0 ? snapToMHSize(effectivePipeOutDia)
      : isProxy && /VALVE\s+CHAMBER|BFP|BACKFLOW/.test(desc) ? 1500
      : snapToMHSize(effectivePipeOutDia);

    // An unstated diameter is never a read value: record how it was arrived
    // at (convention for DCBMH, derivation from the connected pipes, or the
    // bare fallback invention) so the AUDIT sheet can show it.
    if ((!isChamber || isProxy) && !stated && diameter !== null) {
      if (desc.includes('DCBMH')) {
        withheld.push({
          entity: st.description,
          field: 'diameter',
          kind: 'defaulted',
          question: `Structure size not stated on the drawing — priced as a 1500mm DCBMH by convention. Confirm the size.`,
          defaultApplied: { value: diameter, source: 'costing convention: unstated DCBMH = 1500mm' },
        });
      } else if (effectivePipeOutDia > 0) {
        withheld.push({
          entity: st.description,
          field: 'diameter',
          kind: 'derived',
          question: `Structure size not stated on the drawing; sized from the largest connected pipe (${effectivePipeOutDia}mm).`,
          defaultApplied: { value: diameter, source: 'derived: snapToMHSize(largest connected pipe)' },
        });
      } else {
        withheld.push({
          entity: st.description,
          field: 'diameter',
          kind: 'defaulted',
          question: `Structure size not stated on the drawing and no connected pipe was read — priced as 1200mm. Confirm the size.`,
          defaultApplied: { value: diameter, source: 'snapToMHSize fallback (no size evidence)' },
        });
      }
    }

    let addMaterials = 0;
    let addLE = 0;
    for (const rule of rules.structureSurcharge) {
      if (desc.includes(rule.token)) {
        addMaterials = rule.addMaterials;
        addLE = rule.addLE;
        break;
      }
    }

    // PR99 SME (2027-01-02): CBMH/DCBMH +$3,000 labour when depth > 5m
    // OR the structure sits on the property line. Depth is a read/
    // derived value here; property-line position is only known when the
    // captured label says so (PL / PROPERTY LINE token) — otherwise the
    // adder is withheld and flagged, never assumed either way.
    if (desc.includes('CBMH')) {
      const onPropertyLine = /\bPROPERTY\s+LINE\b|\bPROP\.?\s+LINE\b|\bON\s+P\.?L\.?\b/.test(desc);
      if ((depth !== null && depth !== undefined && depth > 5) || onPropertyLine) {
        addLE += 3000;
        withheld.push({
          entity: st.description, field: 'addLE', kind: 'derived',
          question: `+$3,000 CBMH labour adder applied (SME: depth > 5m or on property line; ${onPropertyLine ? 'property-line label captured' : `depth ${depth}m`}).`,
          defaultApplied: { value: 3000, source: 'PR99 SME CBMH labour adder: depth>5m or property line' },
        });
      } else {
        withheld.push({
          entity: st.description, field: 'addLE', kind: 'withheld',
          question: `CBMH labour adder not applied: depth ${depth ?? 'unknown'}m is not > 5m and property-line position was not captured. If this CBMH is on the property line, add $3,000 labour (SME rule).`,
          defaultApplied: null,
        });
      }
    }

    // Manhole drop — the fall through the structure, high invert − low
    // invert. Both inverts are read values when present, so the drop is a
    // derivation and is recorded as one. When the readings contradict each
    // other (high below low — the same condition the physics checks flag)
    // or an invert was not read, no number is invented: the cell stays
    // blank and the absence is recorded as a withheld question.
    let drop: number | null = null;
    if (st.lowInvert !== null && st.highInvert !== null) {
      const rawDrop = Math.round((st.highInvert - st.lowInvert) * 100) / 100;
      if (rawDrop >= 0) {
        drop = rawDrop;
        withheld.push({
          entity: st.description,
          field: 'drop',
          kind: 'derived',
          question: `Drop not stated as such; computed from the read high and low inverts (high − low).`,
          defaultApplied: { value: rawDrop, source: 'derived: highInvert − lowInvert' },
        });
      } else {
        withheld.push({
          entity: st.description,
          field: 'drop',
          kind: 'withheld',
          question: `Drop cannot be computed: the read high invert (${st.highInvert}) sits below the low invert (${st.lowInvert}) — the invert readings contradict each other; verify them against the profile.`,
          defaultApplied: null,
        });
      }
    } else {
      const missing =
        st.lowInvert === null && st.highInvert === null
          ? 'neither invert was read'
          : st.lowInvert === null
          ? 'the low invert was not read'
          : 'the high invert was not read';
      withheld.push({
        entity: st.description,
        field: 'drop',
        kind: 'withheld',
        question: `Drop not shown: ${missing} for this structure, so no drop can be computed — left blank.`,
        defaultApplied: null,
      });
    }

    return {
      item: i + 1,
      description: displayLabel(st.description),
      topElevation: st.topElevation,
      lowInvert: st.lowInvert,
      highInvert: st.highInvert,
      pipeOutDiameter: effectivePipeOutDia || st.pipeOutDiameter,
      structureType: st.structureType,
      addMaterials,
      addLE,
      depth,
      drop,
      diameter,
      source: st.source,
    };
  });

  // --- Catchbasins ---
  const catchbasins: CatchbasinSummary = {
    groups: facts.catchbasins
      .filter((g) => g.quantity > 0)
      .map((g) => {
        const entity = `Catchbasins ${g.type} ×${g.quantity}`;
        if (g.wallThickness == null) {
          withheld.push({
            entity,
            field: 'wallThickness',
            kind: 'defaulted',
            question: `Catchbasin wall thickness not read off the drawings — the standard ${rules.catchbasin.defaultWallThickness} was priced. Confirm.`,
            defaultApplied: { value: rules.catchbasin.defaultWallThickness, source: 'estimator default (costing-rules catchbasin.defaultWallThickness)' },
          });
        }
        if (g.depth == null) {
          withheld.push({
            entity,
            field: 'depth',
            kind: 'defaulted',
            question: `Catchbasin depth not read off the drawings — the standard ${rules.catchbasin.defaultDepth}m was priced. Confirm.`,
            defaultApplied: { value: rules.catchbasin.defaultDepth, source: 'estimator default (costing-rules catchbasin.defaultDepth)' },
          });
        }
        return {
          type: g.type,
          quantity: g.quantity,
          wallThickness: g.wallThickness ?? rules.catchbasin.defaultWallThickness,
          depth: g.depth ?? rules.catchbasin.defaultDepth,
          grateEach: 0,
          addMaterials: rules.catchbasin.defaultAddMaterials,
          source: g.source,
        };
      }),
    laborRates: { ...rules.laborRates },
  };

  // --- Standard sewer fees (once per project) ---
  // PR98 fee floor: LAYOUT/AS BUILT are per-project fees (corpus
  // 110/114 exact $5,000 each), not per-sewer — gating on sewers>0
  // dropped $10,000 from every empty/failed extraction. Always emit;
  // VIDEO stays $15 x sewer length ($0 when none captured).
  // A fee row the drawing already lists (e.g. an extracted "VIDEO" line item) is priced
  // in place rather than duplicated; missing ones are appended.
  {
    const totalSewerLength = sewers.reduce(
      (sum, s) => (!s.isLineItem && s.length ? sum + s.length : sum),
      0
    );
    const feeAmount: Record<StandardFeeKind, number> = {
      VIDEO: totalSewerLength * rules.standardFees.videoPerM,
      LAYOUT: rules.standardFees.layout,
      'AS BUILT': rules.standardFees.asBuilt,
    };
    const feeLabel: Record<StandardFeeKind, string> = {
      VIDEO: `VIDEO ($${rules.standardFees.videoPerM}/m)`,
      LAYOUT: 'LAYOUT',
      'AS BUILT': 'AS BUILT',
    };
    const present = new Set<StandardFeeKind>();
    for (const s of sewers) {
      const kind = s.isLineItem ? standardFeeKind(s.runLabel) : null;
      if (!kind) continue;
      present.add(kind);
      s.addMaterials = feeAmount[kind];
      s.addLE = 0;
    }
    for (const kind of STANDARD_FEE_KINDS) {
      if (present.has(kind)) continue;
      sewers.push({
        item: sewers.length + 1,
        runLabel: feeLabel[kind],
        isLineItem: true,
        lineItemType: undefined,
        length: null,
        pipeDiameter: null,
        typeClass: null,
        slope: null,
        depth: null,
        addMaterials: feeAmount[kind],
        addLE: 0,
      });
    }
  }

  // Never mutate the caller's facts.warnings — priced output gets its own copy.
  const warnings = [...(facts.warnings || []), ...sizeWarnings];

  // --- Watermain ---
  for (const w of facts.watermain) {
    if (!(w.length > 0)) {
      warnings.push(
        `Watermain "${w.sizeAndType}": length not found on the drawing — left blank in the workbook and NOT priced on the quote (length TBD; scale it off the plan).`
      );
    }
  }
  const watermain: WatermainRun[] = facts.watermain.map((w, i) => {
    // Facts carry null when the drawing/truth never stated these; the
    // estimator defaults live HERE, at pricing, where they always belonged —
    // and from now on each application is recorded as a withheld item.
    if (w.ocSc == null) {
      withheld.push({
        entity: w.sizeAndType,
        field: 'ocSc',
        kind: 'defaulted',
        question: `Overburden class (OC/SC) for the ${w.sizeAndType} watermain was not stated — the standard 1.1 was priced. Confirm.`,
        defaultApplied: { value: 1.1, source: 'estimator default (costing-rules)' },
      });
    }
    if (w.avgCover == null) {
      withheld.push({
        entity: w.sizeAndType,
        field: 'avgCover',
        kind: 'defaulted',
        question: `Average cover for the ${w.sizeAndType} watermain was not stated — the standard 1.8m was priced. Confirm.`,
        defaultApplied: { value: 1.8, source: 'estimator default (costing-rules)' },
      });
    }
    return {
      item: i + 1,
      sizeAndType: w.sizeAndType,
      length: ceilLength(w.length) ?? 0,
      pipeDiameter: w.pipeDiameter,
      ocSc: w.ocSc ?? 1.1,
      addMaterials: 0,
      addLE: 0,
      avgCover: w.avgCover ?? 1.8,
      source: w.source,
    };
  });

  // PR98: T.S./chamber-class specials carry $3,000 labour each
  // (corpus (total-qty*unit)/qty = $3,225 = $225 anode+thrust +
  // $3,000 labour: T.S. 43/48, CHAMBER 16/17, DCV 9/10, METER 10/12,
  // CHECK VALVE 3/3). Fittings stay $225, one-locks $100 (already exact).
  const CHAMBER_CLASS_SPECIAL = /T\.S\.|TAPPING|CHAMBER|\bDCV\b|METER|CHECK\s+VALVE/i;
  const watermainSpecials: WatermainSpecial[] = facts.watermainSpecials.map((sp, i) => ({
    item: i + 1,
    specialName: sp.specialName,
    quantity: sp.quantity,
    costEach: 0,
    thrustBlock: 1, // desired-sheet convention (PR72)
    anodeCost: rules.watermain.specialAnodeCost,
    laborEach: CHAMBER_CLASS_SPECIAL.test(sp.specialName) ? 3000 : 0,
  }));
  const chamberClassSpecials = watermainSpecials.filter((sp) => sp.laborEach > 0);
  if (chamberClassSpecials.length > 0) {
    withheld.push({
      entity: 'Watermain specials', field: 'laborEach', kind: 'derived',
      question: `T.S./chamber-class special(s) (${chamberClassSpecials.map((sp) => sp.specialName).join(', ')}) priced with $3,000 labour each on top of anode+thrust — corpus convention (total = qty x (unit + $3,225)). Fitting unit price itself is still blank. Confirm.`,
      defaultApplied: { value: 3000, source: 'PR98 exact formula: T.S./chamber-class specials labour $3,000 (corpus 43/48 T.S., 16/17 chamber)' },
    });
  }
  if (lengthsCeiled > 0) {
    withheld.push({
      entity: 'Pipe runs', field: 'length', kind: 'derived',
      question: `${lengthsCeiled} run length(s) rounded UP to the next integer metre — estimator convention (truth lengths are integer metres). Confirm.`,
      defaultApplied: { value: 'ceil to integer metre', source: 'PR98 exact formula: length ceil (truth 966/966 sewer, 79/79 WM integer)' },
    });
  }

  // PR90 tracer convention (audit pr90_work/audit.md): TRACER qty =
  // total pipe metres in 22/22 priced golden projects (template formula
  // =C20 on Keele, 79m on 79m of pipe). The PR74 half-length derivation
  // contradicted the golden set; full length is the estimator basis.
  // Only when lengths are known and no tracer was captured.
  const wmTotalLength = watermain.reduce((a, w) => a + (w.length > 0 ? w.length : 0), 0);
  // PR95 exact-formula batch (Kiro 2027-01-02: deterministic only):
  // tracer = WM length exactly — the template's own formula (=C20
  // SHORT / =C21 LONG), corpus qty==WM length 84/86. Correct a
  // captured tracer quantity to the formula value.
  const capturedTracer = watermainSpecials.find((sp) => /TRACER/i.test(sp.specialName));
  if (wmTotalLength > 0 && capturedTracer && capturedTracer.quantity !== wmTotalLength) {
    withheld.push({
      entity: 'TRACER', field: 'quantity', kind: 'derived',
      question: `Tracer wire quantity corrected from ${capturedTracer.quantity}m to the full watermain length (${wmTotalLength}m) — template formula tracer = WM length. Confirm.`,
      defaultApplied: { value: wmTotalLength, source: 'PR95 exact formula: tracer = full WM length (template =C20, corpus 84/86)' },
    });
    capturedTracer.quantity = wmTotalLength;
  }
  if (wmTotalLength > 0 && !watermainSpecials.some((sp) => /TRACER/i.test(sp.specialName))) {
    const qty = wmTotalLength;
    watermainSpecials.push({
      item: watermainSpecials.length + 1,
      specialName: 'TRACER',
      quantity: qty,
      costEach: 0,
      thrustBlock: 0,
      anodeCost: 0,
      laborEach: 0,
    });
    withheld.push({
      entity: 'TRACER', field: 'quantity', kind: 'derived',
      question: `Tracer wire quantity derived as the full watermain length (${qty}m) per desired-sheet template convention (22/22 golden projects) — confirm.`,
      defaultApplied: { value: qty, source: 'derived: tracer = full WM length (PR90 audit, 22/22 golden)' },
    });
  }

  const watermainValves: WatermainValve[] = facts.watermainValves.map((v, i) => ({
    item: i + 1,
    valveSize: v.valveSize,
    quantity: v.quantity,
    valveCost: 0,
    boxCost: rules.watermain.valveBoxCost,
    anodeCost: rules.watermain.valveAnodeCost,
    laborPerValve: rules.watermain.valveLaborPerValve,
  }));

  const pricedWithheld = dedupeWithheld(withheld);
  // The estimator-facing confidence is assessed HERE, on the priced picture:
  // only at this point does the full withheld list exist, so only here can
  // the defaulted-values deduction (the strongest measured predictor of
  // field accuracy — see confidence.ts) fire. The facts-level score the
  // assembly computed is superseded, not averaged. The assessment counts the
  // RAW withheld list: dedupeWithheld is an AUDIT-sheet presentation
  // concern (600 identical unmeasured callouts shown once, "[600
  // callouts]"), but the score must feel all 600 firings — assessing the
  // deduped list let Panattoni's 636 unmeasured callouts nearly vanish.
  const assessed = assessConfidence({ ...facts, withheld });

  return {
    projectName: facts.projectName,
    jobNumber: facts.jobNumber,
    date: facts.date,
    // PR85 layout (spreadsheet.ts): MANHOLES = storm block (no header) /
    // blank / extras-chambers block / SANITARY heading / sanitary /
    // UNSPECIFIED heading; SEWERS = STORM: header / blank / SANITARY /
    // blank / UNSPECIFIED / blank / fee tail. Each blank separator and
    // each mid-sheet heading can consume one block slot, so the SHORT
    // fit test counts them (conservative bound: a separator/heading at
    // a sheet top costs none) — otherwise a job that exactly filled
    // SHORT would lose its last row(s) to separators.
    templateType: (() => {
      const cls = classifySystems(manholes, sewers);
      const sewerFitIdx = sewers
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => !(s.isLineItem && standardFeeKind(s.runLabel)));
      const runSystems = sewerFitIdx.filter(({ s }) => !s.isLineItem).map(({ i }) => cls.sewerSystems[i]);
      // Separator/heading slots only for sections after the first
      // non-empty one (a first section's heading sits in the header row
      // and its separator is skipped).
      const afterFirst = (present: boolean[], costs: number[]) => {
        let seen = false, extra = 0;
        present.forEach((p, i) => { if (p) { if (seen) extra += costs[i]; seen = true; } });
        return extra;
      };
      const sewerExtra = afterFirst(
        [runSystems.includes('STORM'), runSystems.includes('SAN'), runSystems.includes('UNKNOWN'),
         sewerFitIdx.some(({ s }) => s.isLineItem)],
        [0, 1, 1, 0] // headings only; blank separators are capacity-aware in planSections
      );
      const isExtras = (m: Manhole) =>
        isManholeProxyChamber(m.description) || m.structureType === 'CHAMBER' || m.structureType === 'OGS';
      const structExtra = afterFirst(
        [manholes.some((m, i) => !isExtras(m) && cls.structureSystems[i] === 'STORM'),
         manholes.some(isExtras),
         manholes.some((m, i) => !isExtras(m) && cls.structureSystems[i] === 'SAN'),
         manholes.some((m, i) => !isExtras(m) && cls.structureSystems[i] === 'UNKNOWN')],
        [0, 0, 1, 1] // headings only; blank separators are capacity-aware in planSections
      );
      return determineTemplateType(
        sewerFitIdx.length + sewerExtra,
        manholes.length + structExtra,
        watermain.length
      );
    })(),
    manholes,
    catchbasins,
    sewers,
    watermain,
    watermainSpecials,
    watermainValves,
    confidence: assessed.score,
    confidenceFactors: assessed.factors,
    warnings,
    withheld: pricedWithheld,
    locatorIndex: facts.locatorIndex ?? null,
    diagnostics: facts.diagnostics,
  };
}

/**
 * Collapse repeated withheld items before they reach the workbook. Assembly
 * records one item per unmeasured callout, but pricing aggregates (watermain
 * is summed by diameter), and a repetitive plan can carry hundreds of
 * identical unmeasured labels for what becomes one priced row — the AUDIT
 * sheet should ask the question once, with the count, not 600 times.
 */
function dedupeWithheld(items: WithheldItem[]): WithheldItem[] {
  const seen = new Map<string, { item: WithheldItem; count: number }>();
  for (const item of items) {
    const key = [
      item.entity, item.field, item.kind, item.question,
      item.defaultApplied ? `${item.defaultApplied.value}|${item.defaultApplied.source}` : '',
    ].join('|');
    const ex = seen.get(key);
    if (ex) ex.count++;
    else seen.set(key, { item, count: 1 });
  }
  return [...seen.values()].map(({ item, count }) =>
    count > 1 ? { ...item, question: `${item.question} [${count} callouts]` } : item
  );
}
