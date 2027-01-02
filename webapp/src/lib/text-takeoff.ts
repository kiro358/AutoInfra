/**
 * Deterministic spatial assembly of the PDF text layer into TakeoffFacts.
 * Composes Task 1 (pdf-text.ts positions) + Task 2 (callout-parser.ts grammar)
 * + Task 3 (reconcile.ts dedup) — no LLM, no vision, zero cost. See pdf-text.ts
 * for when this path is viable (isTextyPage) vs falling back to vision.
 */
import { PageText, PositionedText } from './pdf-text';
import {
  parseRunCallout, parseStructureLabel, parseElevation, parseWatermainCallout, parseWatermainSpecials,
  parseStructureSizeLine,
  isDanglingRunHead, isRunContinuation, isLengthOnlyRunHead, isDiameterBearingFragment,
  parseColFragJoin, parseSubdrainCallout, ParsedStructure,
  parseComponentStructures,
  structureDescription, chamberWarning,
} from './callout-parser';
import { isSpecialistDisabled } from './specialists';
import { applyChamberOgs, detectChamberLine, ChamberCandidate, ChamberSuspect, CHAMBER_OGS_ID } from './chamber-ogs';
import { reconcileTakeoff } from './reconcile';
import { withConfidence } from './confidence';
import { appendPhysicsWarnings } from './physics-checks';
import { normalizeLabel } from './compare-facts';
import {
  analyzeCbScope, cbOccurrenceForm, classifyHydrantEvidence, CbOccurrence,
} from './dedupe-scope';
import { detectTables, tableToSewers } from './schedule-table';
import { deriveWmLengths, applyWmGeometry, WM_GEOMETRY_ID, type ReferenceRun, type WmRoute, type GeoPoint } from './wm-geometry';
import { TakeoffFacts, StructureFact, SewerFact, WatermainFact, CatchbasinGroupFact, FactSource, SpecialistFiring, WithheldItem } from './types';

interface Line { text: string; x: number; y: number; }

const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

function cbKindType(kind: ParsedStructure['kind']): CatchbasinGroupFact['type'] | null {
  switch (kind) {
    case 'CB': return 'SINGLE_CB';
    case 'DCB': return 'DOUBLE_CB';
    case 'DICB': return 'DITCH_INLET_CB';
    case 'DDICB': return 'DOUBLE_DITCH_INLET_CB';
    default: return null;
  }
}

/** S4 COL-FRAG (PR58): the most items one fragmented callout may span —
 *  the head plus a diameter, a material/system and a slope fragment
 *  (Oakville's rotated stack is exactly four). */
const COL_FRAG_MAX_ITEMS = 4;
/** S4 COL-FRAG: per-step radius for the spatial fold — the generic
 *  merge's 40pt, applied step to step rather than head to tail. */
const COL_FRAG_RADIUS = 40;

/**
 * S4 COL-FRAG (PR58): try to reassemble a length-only head ("8.2m -")
 * from the fragments the text layer scattered around it. Fail-closed:
 * the first folded item must be diameter-bearing, each later item a run
 * continuation, every step within COL_FRAG_RADIUS of the previous one,
 * and the accumulated text is committed only when parseColFragJoin's
 * conjunction accepts it (complete not-existing parse WITH slope,
 * joined text fully consumed). Returns the items to consume, or null —
 * in which case nothing is consumed and the head stands alone.
 */
function tryColFragJoin(
  items: PositionedText[],
  headIndex: number,
  consumed: Set<number>,
): { text: string; indices: number[] } | null {
  const head = items[headIndex];
  // Step 1: the nearest diameter-bearing fragment.
  let firstJ = -1, firstD = Infinity;
  for (let j = 0; j < items.length; j++) {
    if (j === headIndex || consumed.has(j)) continue;
    if (!isDiameterBearingFragment(items[j].text)) continue;
    const d = dist(head, items[j]);
    if (d <= COL_FRAG_RADIUS && d < firstD) { firstD = d; firstJ = j; }
  }
  if (firstJ === -1) return null;
  const indices = [firstJ];
  let text = `${head.text} ${items[firstJ].text}`;
  if (parseColFragJoin(head.text, items[firstJ].text, text)) return { text, indices };
  // Later steps: nearest continuation to the last folded fragment.
  let anchor = items[firstJ];
  while (indices.length < COL_FRAG_MAX_ITEMS - 1) {
    let bestJ = -1, bestD = Infinity;
    for (let j = 0; j < items.length; j++) {
      if (j === headIndex || consumed.has(j) || indices.includes(j)) continue;
      if (!isRunContinuation(items[j].text)) continue;
      const d = dist(anchor, items[j]);
      if (d <= COL_FRAG_RADIUS && d < bestD) { bestD = d; bestJ = j; }
    }
    if (bestJ === -1) return null;
    indices.push(bestJ);
    text = `${text} ${items[bestJ].text}`;
    if (parseColFragJoin(head.text, items[firstJ].text, text)) return { text, indices };
    anchor = items[bestJ];
  }
  return null;
}

// Step 1: merge split callouts. A dangling run head ("45.0m - 250mmØ") is joined
// with its nearest unconsumed continuation ("PVC STM @ 0.50%") within 40pt.
function mergeLines(
  items: PositionedText[],
  colFragEnabled = false,
  onColFragJoin?: () => void,
): Line[] {
  const consumed = new Set<number>();
  const lines: Line[] = [];
  for (let i = 0; i < items.length; i++) {
    if (consumed.has(i)) continue;
    const head = items[i];
    // S4 COL-FRAG (PR58): a length-only head is folded ONLY through the
    // strict spatial fold above — never through the generic single-join
    // below, whose one-continuation grab cannot satisfy the conjunction
    // and could strand the fragments it consumed.
    if (colFragEnabled && isLengthOnlyRunHead(head.text)) {
      const joined = tryColFragJoin(items, i, consumed);
      if (joined) {
        consumed.add(i);
        for (const j of joined.indices) consumed.add(j);
        onColFragJoin?.();
        lines.push({ text: joined.text, x: head.x, y: head.y });
        continue;
      }
      consumed.add(i);
      lines.push({ text: head.text, x: head.x, y: head.y });
      continue;
    }
    if (isDanglingRunHead(head.text)) {
      let bestJ = -1, bestD = Infinity;
      for (let j = 0; j < items.length; j++) {
        if (j === i || consumed.has(j) || !isRunContinuation(items[j].text)) continue;
        const d = dist(head, items[j]);
        if (d <= 40 && d < bestD) { bestD = d; bestJ = j; }
      }
      if (bestJ !== -1) {
        consumed.add(i); consumed.add(bestJ);
        lines.push({ text: `${head.text} ${items[bestJ].text}`, x: head.x, y: head.y });
        continue;
      }
    }
    consumed.add(i);
    lines.push({ text: head.text, x: head.x, y: head.y });
  }
  return lines;
}

export function assembleTextTakeoff(
  pages: PageText[],
  projectName: string,
  statsOut?: { specialists: Record<string, SpecialistFiring> },
): TakeoffFacts {
  // PR58: S4's kill switch is consulted once per assembly (the
  // transcript assembler's convention); unset reproduces the registry
  // default (the specialist is on).
  const colFragEnabled = !isSpecialistDisabled('S4-col-frag');
  const s11Disabled = isSpecialistDisabled('S11-chamber-ogs');
  const chamberCandidates: ChamberCandidate[] = [];
  const chamberSuspects: ChamberSuspect[] = [];
  let colFragJoins = 0;
  const structures: StructureFact[] = [];
  const warnings: string[] = [];
  const withheld: WithheldItem[] = [];
  const catchbasinLabels = new Map<CatchbasinGroupFact['type'], Set<string>>();
  const catchbasinSource = new Map<CatchbasinGroupFact['type'], FactSource>();
  // PR97 CB scope occurrences (plain enumeration / EX-hash schedule) and
  // hydrant evidence lines, collected across pages for the scope pass
  // after assembly. Existing CB labels are evidence, never counted.
  const cbOccurrences: CbOccurrence[] = [];
  const hydrantLines: string[] = [];
  const sewers: SewerFact[] = [];
  const watermain: WatermainFact[] = [];
  const wmSpecials = new Map<string, number>();
  const wmValves = new Map<string, number>();
  // S12 Route A collectors: positioned anchors + schedule references per page.
  const s12Measurements: ReturnType<typeof deriveWmLengths> = [];

  for (const page of pages) {
    // Schedule tables first: an endpoint-labelled schedule row is strictly better
    // evidence than the same pipe's dimension callout, and reconcile.ts prefers it.
    const scheduleSewers: SewerFact[] = [];
    for (const table of detectTables(page)) scheduleSewers.push(...tableToSewers(table, page.page));
    sewers.push(...scheduleSewers);
    const wmAnchors = new Map<number, GeoPoint[]>();

    const lines = mergeLines(page.items, colFragEnabled, () => { colFragJoins++; });
    // S11 chamber/OGS census over the page's merged lines (PR70).
    if (!s11Disabled) {
      const texts = lines.map((l) => l.text);
      for (const line of lines) {
        const hit = detectChamberLine(line.text, texts);
        if (!hit) continue;
        if ('candidate' in hit) chamberCandidates.push({ ...hit.candidate, page: page.page });
        else chamberSuspects.push(hit.suspect);
      }
    }

    // Step 2: classify each merged line. Step 4 (filter existing) is applied inline.
    const liveStructures: { parsed: ParsedStructure; x: number; y: number; topElevation: number | null; inverts: number[]; pipeOutDiameter: number | null; diameterMm: number | null; evidence: string }[] = [];
    const elevations: { type: 'TG' | 'INV'; value: number; pipeDiameterMm?: number; x: number; y: number }[] = [];
    const sizeLines: { diameterMm: number; x: number; y: number }[] = [];

    for (const line of lines) {
      if (/HYDRANT/i.test(line.text)) hydrantLines.push(line.text);
      for (const sp of parseWatermainSpecials(line.text)) {
        const map = sp.kind === 'valve' ? wmValves : wmSpecials;
        map.set(sp.name, Math.max(map.get(sp.name) ?? 0, sp.quantity));
      }
      const run = parseRunCallout(line.text);
      if (run) {
        if ((run.rawDiameterMm ?? run.diameterMm) < 100 && !run.existing) {
          withheld.push({
            entity: `${run.length}m-${run.rawDiameterMm}mm`, field: 'diameter', kind: 'withheld',
            question: `Run "${line.text}" states ${run.rawDiameterMm}mm — below sewer pipe sizes, not formed as a sewer run (verify: service/drain?).`,
            defaultApplied: null,
          });
          warnings.push(`Scope: sub-100mm run not formed as sewer: "${line.text}"`);
        } else if (run.cityScope && !run.existing) {
          const label = `${run.length}m-${run.diameterMm}mm${run.system === 'SAN' ? ' SAN' : run.system === 'STORM' ? ' STM' : ''}`;
          withheld.push({
            entity: label, field: 'scope', kind: 'withheld',
            question: `Run "${line.text}" is marked BY CITY — municipal scope outside the property line (SME), excluded from this takeoff. Confirm the property-line segment (…-PL) length if part of it is ours.`,
            defaultApplied: null,
          });
          warnings.push(`Scope: city-scope run excluded (property-line rule): "${line.text}"`);
        } else if (!run.existing) {
          sewers.push({
            runLabel: `${run.length}m-${run.diameterMm}mm${run.system === 'SAN' ? ' SAN' : run.system === 'STORM' ? ' STM' : ''}${run.insulated ? ' /INS.' : ''}`,
            isLineItem: false,
            length: run.length,
            pipeDiameter: run.diameterMm,
            typeClass: run.typeClass,
            slope: run.slopePct,
            depth: null,
            source: { method: 'text-layer', page: page.page, evidence: line.text },
          });
        }
        continue;
      }
      const subdrain = parseSubdrainCallout(line.text);
      if (subdrain) {
        if (!subdrain.existing) {
          sewers.push({
            runLabel: 'SUBDRAIN',
            isLineItem: false,
            length: subdrain.length,
            pipeDiameter: subdrain.diameterMm,
            typeClass: null,
            slope: null,
            depth: null,
            source: { method: 'text-layer', page: page.page, evidence: line.text },
          });
        }
        continue;
      }
      const structure = parseStructureLabel(line.text);
      if (structure) {
        if (structure.existing) {
          const cbType = cbKindType(structure.kind);
          if (cbType) {
            const key = normalizeLabel(structure.label);
            const num = /(\d+)[A-Z]*$/.exec(key);
            cbOccurrences.push({
              type: cbType, key, num: num ? parseInt(num[1], 10) : null,
              form: cbOccurrenceForm(line.text).form, status: 'existing',
              context: false, cluster: `page ${page.page}`,
            });
          }
        }
        if (!structure.existing) {
          liveStructures.push({ parsed: structure, x: line.x, y: line.y, topElevation: null, inverts: [], pipeOutDiameter: null, diameterMm: structure.diameterMm, evidence: line.text });
          // PR25: component structures named in the host's callout parentheses
          // ("CBMH33 (OGS3-EF04)") are separate takeoff rows — see
          // parseComponentStructures. Same coordinates as the host; the host
          // was pushed first, so step 3's nearest-elevation attachment (first
          // wins on ties) keeps the block's readings on the host.
          for (const component of parseComponentStructures(line.text)) {
            liveStructures.push({ parsed: component, x: line.x, y: line.y, topElevation: null, inverts: [], pipeOutDiameter: null, diameterMm: component.diameterMm, evidence: line.text });
          }
        }
        continue;
      }
      const elevation = parseElevation(line.text);
      if (elevation) {
        elevations.push({ type: elevation.type, value: elevation.value, pipeDiameterMm: elevation.pipeDiameterMm, x: line.x, y: line.y });
        continue;
      }
      // PR96: stated size on its own line ("1200mm" beside the label).
      // The bare unit-less schedule form is refused here — in the text
      // layer a bare number is not size evidence (see callout-parser).
      const sizeLine = parseStructureSizeLine(line.text);
      if (sizeLine && !sizeLine.bare) {
        if (sizeLine.diameterMm !== null) sizeLines.push({ diameterMm: sizeLine.diameterMm, x: line.x, y: line.y });
        continue;
      }
      const wm = parseWatermainCallout(line.text);
      if (wm && !wm.existing) {
        // Emit even with no stated length. Most drawings label the main
        // ("200mmØ PVC WATERMAIN") and leave the length implied by the drawn
        // line, so requiring a length dropped the pipe entirely — scoring a
        // correct read as a miss. Detection and measurement are separate
        // failures; matchWatermain phase 3 pairs on diameter alone.
        // ocSc/avgCover are NOT stamped here: the callout never states them,
        // so the fact says null (unstated) and the estimator defaults are
        // applied — and recorded as withheld — at pricing (costing-rules.ts).
        const sizeAndType = `${wm.diameterMm}mm${wm.material ? ` ${wm.material}` : ''}`;
        if (wm.lengthM == null) {
          const pts = wmAnchors.get(wm.diameterMm) ?? [];
          pts.push({ x: line.x, y: line.y });
          wmAnchors.set(wm.diameterMm, pts);
        }
        watermain.push({
          sizeAndType,
          length: wm.lengthM ?? 0,
          pipeDiameter: wm.diameterMm,
          ocSc: null,
          avgCover: null,
          source: { method: 'text-layer', page: page.page, evidence: line.text },
        });
        if (wm.lengthM == null) {
          withheld.push({
            entity: sizeAndType,
            field: 'length',
            kind: 'withheld',
            question: `Length of the ${sizeAndType} watermain is not stated on the drawing — scale it off the plan. Left blank and not priced.`,
            defaultApplied: null,
          });
        }
      }
    }

    // Step 3: attach each elevation to the nearest live structure within 100pt.
    for (const e of elevations) {
      let best = -1, bestD = Infinity;
      for (let i = 0; i < liveStructures.length; i++) {
        const d = dist(e, liveStructures[i]);
        if (d <= 100 && d < bestD) { bestD = d; best = i; }
      }
      if (best === -1) continue;
      if (e.type === 'TG') liveStructures[best].topElevation = e.value;
      else {
        liveStructures[best].inverts.push(e.value);
        if (e.pipeDiameterMm !== undefined) {
          liveStructures[best].pipeOutDiameter = Math.max(liveStructures[best].pipeOutDiameter ?? 0, e.pipeDiameterMm);
        }
      }
    }
    // PR96: attach each stated size to the nearest structure still
    // missing one, same radius as elevations.
    for (const sz of sizeLines) {
      let best = -1, bestD = Infinity;
      for (let i = 0; i < liveStructures.length; i++) {
        if (liveStructures[i].diameterMm !== null) continue;
        const d = dist(sz, liveStructures[i]);
        if (d <= 100 && d < bestD) { bestD = d; best = i; }
      }
      if (best !== -1) liveStructures[best].diameterMm = sz.diameterMm;
    }

    // Step 5: CB/DCB/DICB/DDICB become catchbasin group counts; the rest are structures.
    for (const s of liveStructures) {
      const cbType = cbKindType(s.parsed.kind);
      if (cbType) {
        const key = normalizeLabel(s.parsed.label);
        const num = /(\d+)[A-Z]*$/.exec(key);
        const { form, status } = cbOccurrenceForm(s.evidence);
        cbOccurrences.push({
          type: cbType, key, num: num ? parseInt(num[1], 10) : null, form, status,
          context: s.inverts.length > 0, cluster: `page ${page.page}`,
        });
        const labels = catchbasinLabels.get(cbType) ?? new Set<string>();
        labels.add(normalizeLabel(s.parsed.label));
        catchbasinLabels.set(cbType, labels);
        if (!catchbasinSource.has(cbType)) {
          catchbasinSource.set(cbType, { method: 'text-layer', page: page.page, evidence: s.evidence });
        }
      } else {
        structures.push({
          description: structureDescription(s.parsed),
          topElevation: s.topElevation,
          lowInvert: s.inverts.length ? Math.min(...s.inverts) : null,
          highInvert: s.inverts.length >= 2 ? Math.max(...s.inverts) : null,
          pipeOutDiameter: s.pipeOutDiameter,
          structureType: s.parsed.kind === 'CHAMBER' ? 'CHAMBER' : null,
          depth: null,
          diameter: s.diameterMm,
          source: { method: 'text-layer', page: page.page, evidence: s.evidence },
        });
        if (s.parsed.kind === 'CHAMBER') warnings.push(chamberWarning(s.parsed.label, []));
      }
    }

    // S12 Route A: calibrate from schedule runs whose endpoint structure
    // anchors are both on this sheet; trace blank-length WM through its
    // callout anchors (nearest-neighbour order). Fail-closed in the core:
    // <2 references or spread >15% derives nothing.
    if (!isSpecialistDisabled(WM_GEOMETRY_ID) && wmAnchors.size > 0) {
      const anchorByLabel = new Map<string, GeoPoint>();
      for (const ls of liveStructures) {
        const key = normalizeLabel(ls.parsed.label);
        if (!anchorByLabel.has(key)) anchorByLabel.set(key, { x: ls.x, y: ls.y });
      }
      const references: ReferenceRun[] = [];
      for (const sw of scheduleSewers) {
        if (!(sw.length && sw.length > 0)) continue;
        const parts = sw.runLabel.split('-').map((p) => normalizeLabel(p.trim()));
        if (parts.length !== 2) continue;
        const a = anchorByLabel.get(parts[0]);
        const b = anchorByLabel.get(parts[1]);
        if (a && b) references.push({ label: `${sw.runLabel} ${sw.length}m`, statedLengthM: sw.length, points: [a, b] });
      }
      const routes: WmRoute[] = [];
      for (const [diameterMm, pts] of wmAnchors) {
        if (pts.length < 2) continue;
        const remaining = [...pts];
        const ordered: GeoPoint[] = [remaining.shift()!];
        while (remaining.length > 0) {
          const last = ordered[ordered.length - 1];
          let bi = 0, bd = Infinity;
          remaining.forEach((p, i) => { const d = dist(last, p); if (d < bd) { bd = d; bi = i; } });
          ordered.push(remaining.splice(bi, 1)[0]);
        }
        routes.push({ diameterMm, points: ordered });
      }
      s12Measurements.push(...deriveWmLengths(routes, references));
    }
  }

  // PR97 CB scope (129 plain enumeration / 094 EX-hash schedule) and
  // hydrant existing/removal-only evidence, under the S7 scope guard.
  if (!isSpecialistDisabled('S7-enumeration-scope')) {
    const cbScope = analyzeCbScope(cbOccurrences);
    for (const [type, excluded] of cbScope.excluded) {
      const labels = catchbasinLabels.get(type);
      if (labels) for (const k of excluded) labels.delete(k);
    }
    for (const reason of cbScope.reasons) {
      warnings.push(`Scope: ${reason} (PR97). If this contract covers the excluded catchbasins, count them manually.`);
    }
    for (const [type, cap] of cbScope.caps) {
      withheld.push({
        entity: type, field: 'scope', kind: 'withheld',
        question: `Catchbasin count for ${type} capped at the ${cap} label(s) carrying invert context or a proposed status; the remaining labels arrive only as a site-wide enumeration or existing-condition schedule (PR97). Confirm the catchbasin scope.`,
        defaultApplied: { value: cap, source: 'PR97 CB enumeration/EX-hash context count' },
      });
    }
    if (classifyHydrantEvidence(hydrantLines) === 'existing-only') {
      wmSpecials.delete('HYDRANT ASSEMBLY');
      withheld.push({
        entity: 'HYDRANT ASSEMBLY', field: 'scope', kind: 'withheld',
        question: 'Every hydrant mention in the text layer is existing/removal only, with no proposed hydrant (PR97) — no hydrant assembly counted. If a new hydrant is in scope, add it manually.',
        defaultApplied: { value: 0, source: 'PR97 hydrant existing/removal-only evidence' },
      });
      warnings.push('Scope: hydrant evidence is existing/removal only — no hydrant assembly counted (PR97).');
    }
  }

  const catchbasins: CatchbasinGroupFact[] = Array.from(catchbasinLabels.entries())
    .filter(([, labels]) => labels.size > 0)
    .map(([type, labels]) => ({
    type, quantity: labels.size, wallThickness: null, depth: null,
    source: catchbasinSource.get(type),
  }));

  // Step 8 — confidence is assessed from the reconciled facts' own signals
  // (provenance coverage, withheld questions, coverage warnings), never a
  // constant: the `confidence: 1` below is a placeholder withConfidence
  // immediately replaces. See confidence.ts. Physics notes
  // (physics-checks.ts) are appended after the assessment: they are not
  // confidence signals.
  // PR58: S4's firing record for diagnostics (see specialists.ts) —
  // listed only when it fired, the S2 convention. Counting only.
  if (statsOut && colFragJoins > 0) {
    statsOut.specialists['S4-col-frag'] = {
      fired: colFragJoins,
      detail: { joins: colFragJoins },
    };
  }

  const reconciled = reconcileTakeoff({
    projectName, jobNumber: '', date: '',
    structures, catchbasins, sewers, watermain,
    watermainSpecials: [...wmSpecials.entries()].map(([specialName, quantity]) => ({ specialName, quantity })),
    watermainValves: [...wmValves.entries()].map(([valveSize, quantity]) => ({ valveSize, quantity })),
    confidence: 1, warnings, withheld,
  });
  const s11 = s11Disabled
    ? { facts: reconciled, firing: null }
    : applyChamberOgs(reconciled, chamberCandidates, chamberSuspects);
  if (statsOut && s11.firing) statsOut.specialists[CHAMBER_OGS_ID] = s11.firing;
  const s12 = applyWmGeometry(s11.facts, s12Measurements, 'A-text-anchors');
  if (statsOut && s12.fired > 0) {
    statsOut.specialists[WM_GEOMETRY_ID] = { fired: s12.fired, detail: s12.detail };
  }
  return appendPhysicsWarnings(withConfidence(s12.facts));
}
