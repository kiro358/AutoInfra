import ExcelJS from 'exceljs';
import path from 'path';
import { ExtractionResult, GlobalParams, WithheldItem, WorkbookTotals } from './types';
import { DEFAULT_PARAMS, TEMPLATE_LAYOUT, RowBlock, blockCapacity } from './constants';
import { standardFeeKind } from './costing-rules';
import { classifySystems, groupBySystem, SystemClassification } from './system-classification';
import { endpointTokens } from './run-depth';
import { chamberPriceFlags, isManholeProxyChamber } from './chamber-ogs';
import { recalculateWorkbook } from './formula-evaluator';

import fs from 'fs';

let TEMPLATES_DIR = path.resolve(__dirname, '../../../empty_templates');
if (!fs.existsSync(TEMPLATES_DIR)) {
  TEMPLATES_DIR = path.join(process.cwd(), '..', 'empty_templates');
  if (!fs.existsSync(TEMPLATES_DIR)) {
    TEMPLATES_DIR = path.join(process.cwd(), 'empty_templates');
  }
}

export interface PopulateReport {
  /** Cached numeric cells on SUMMARY OF ESTIMATE after server-side recalc. */
  summaryCells: Record<string, number>;
  summaryErrors: string[];
  /** PR82 headline totals parsed from SUMMARY cached values. */
  totals?: WorkbookTotals;
}

/**
 * PR82: parse the headline money bridge from SUMMARY OF ESTIMATE cached
 * values (post-recalc). SHORT: labels col C, sale totals col M (markup
 * already inside section totals), grand = TOTALS row. LONG: labels col D,
 * subtotals col Q (pre-markup), grand = row below the M.U. % row.
 * Returns undefined when the layout does not match — caller falls back
 * to the extraction-derived headline rather than showing a wrong total.
 */
export function parseSummaryTotals(
  summary: ExcelJS.Worksheet,
  templateType: 'SHORT' | 'LONG',
  descriptions: string[]
): WorkbookTotals | undefined {
  const labelCol = templateType === 'SHORT' ? 3 : 4;
  const totalCol = templateType === 'SHORT' ? 13 : 17;
  const num = (row: number, col: number): number | undefined => {
    const v = summary.getCell(row, col).value as { result?: unknown } | number | null;
    const n = typeof v === 'number' ? v : v && typeof v === 'object' ? v.result : undefined;
    return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
  };
  const families = new Map<string, number>();
  const incomplete = new Set<string>();
  let subtotal: number | undefined;
  let grandTotal: number | undefined;
  for (let row = 1; row <= 40; row++) {
    const label = String(summary.getCell(row, labelCol).value ?? '').trim().toUpperCase();
    const fam = /^(SEWER|MANHOLES|WATERMAIN)\b/.exec(label)?.[1];
    if (fam) {
      const v = num(row, totalCol);
      if (v !== undefined) families.set(fam, (families.get(fam) ?? 0) + v);
      else incomplete.add(fam); // PR89: error/missing section total
    } else if (label === 'TOTALS') {
      subtotal = num(row, totalCol);
      if (templateType === 'SHORT') grandTotal = subtotal;
    }
    // LONG: grand total sits one row below the M.U. % row, same column.
    for (let col = 1; col <= totalCol; col++) {
      if (String(summary.getCell(row, col).value ?? '').trim().toUpperCase() === 'M.U. %') {
        if (templateType === 'LONG') grandTotal = num(row + 1, totalCol);
      }
    }
  }
  if (families.size === 0) return undefined;
  const sectionSum = [...families.values()].reduce((a, b) => a + b, 0);
  // PR89: a section evaluating to #N/A (e.g. derived depth below the
  // template HLOOKUP floor) poisoned SUMMARY M14, so grandTotal was
  // undefined and the UI silently fell back to the extraction headline.
  // Return the priced sections as a partial total, flagged incomplete.
  if (grandTotal === undefined) grandTotal = sectionSum;
  const flags = chamberPriceFlags(descriptions);
  return {
    grandTotal,
    sections: [...families.entries()].map(([label, total]) => ({ label, total })),
    markup: Math.max(0, grandTotal - sectionSum),
    blankPriceCount: flags.blank.length,
    proxyPricedCount: flags.proxyPriced.length,
    ...(incomplete.size ? { incompleteSections: [...incomplete] } : {}),
  };
}

export async function populateTemplate(
  extraction: ExtractionResult,
  params: GlobalParams = DEFAULT_PARAMS as unknown as GlobalParams,
  report?: PopulateReport
): Promise<Buffer> {
  const layout = TEMPLATE_LAYOUT[extraction.templateType === 'LONG' ? 'LONG' : 'SHORT'];
  const templatePath = path.join(TEMPLATES_DIR, layout.file);
  // Anything that cannot be placed is reported here (never silently dropped). The
  // caller returns `extraction` after this, so the warnings reach the user.
  if (!Array.isArray(extraction.warnings)) extraction.warnings = [];

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(templatePath);
  // PR72 pricing chain: ExcelJS writes formulas with the template's stale
  // cached values (zeros), so a viewer that trusts cached values shows
  // $0 totals. Force a full recalculation on open in Excel/LibreOffice.
  workbook.calcProperties.fullCalcOnLoad = true;

  // Break shared formula chains in columns that forceSetCellValue will write to.
  // This must happen BEFORE any fill functions are called.
  ['MANHOLES (1)', 'MANHOLES (2)', 'MANHOLES (3)'].forEach(name => {
    const ws = workbook.getWorksheet(name);
    if (ws) {
      breakSharedFormulas(ws, ['J', 'K', 'L'], 11, 50);
    }
  });

  // Storm/sanitary classification drives the sectioned layout of the MANHOLES
  // and SEWERS sheets (the estimator's workbooks keep the systems in headed
  // sections — storm first, sanitary second). Classed once here so both fills
  // and the AUDIT note agree. Unclassed entities are never dropped or filed
  // under a guessed system: they get their own UNSPECIFIED section, a warning,
  // and an AUDIT note (see system-classification.ts for the evidence rules).
  const classification = classifySystems(extraction.manholes, extraction.sewers);
  const unspecifiedStructures = classification.structureSystems.filter((c, i) => c === 'UNKNOWN' && !isManholeProxyChamber(extraction.manholes[i].description)).length;
  const unspecifiedRuns = extraction.sewers.filter(
    (s, i) => !s.isLineItem && classification.sewerSystems[i] === 'UNKNOWN'
  ).length;
  if (unspecifiedStructures + unspecifiedRuns > 0) {
    extraction.warnings.push(
      `${unspecifiedStructures} structure(s) and ${unspecifiedRuns} sewer run(s) could not be classed storm or sanitary from their labels — they are listed under UNSPECIFIED at the end of the MANHOLES / SEWERS sheets, not filed under either system. Check each one's system before relying on the split.`
    );
  }

  // PR72: summary M.U. % = SME 10% default (template ships 15%).
  const summary = workbook.getWorksheet('SUMMARY OF ESTIMATE');
  if (summary) forceSetCellValue(summary, 'J19', 0.1);

  fillManholes(workbook, extraction, params, layout, classification);
  fillSewers(workbook, extraction, params, layout, classification);
  fillWatermain(workbook, extraction, params, layout);
  addAuditSheet(workbook, extraction, { unspecifiedStructures, unspecifiedRuns });

  // PR74 money fix 1: write TRUE cached values. fullCalcOnLoad alone
  // left preview/Google/LibreOffice-default views showing the
  // template's stale cache ($18,150 summary on Keele, PR73). Evaluate
  // every formula server-side and store {formula, result}; the
  // formula stays live for Excel edits. Evaluator errors are loud.
  const recalc = recalculateWorkbook(workbook);
  // Blank/heading template rows legitimately evaluate to #N/A in
  // Excel too; only summary-sheet errors mean the headline total is
  // broken — those are loud. (PR74 Keele validation: cached summary
  // $140,076 == LibreOffice forced recalc, PR73.)
  const summaryErrors = recalc.errorCells.filter((c) => c.startsWith('SUMMARY'));
  if (summaryErrors.length > 0) {
    extraction.warnings.push(
      `Pricing check: summary total evaluates to an Excel error (${summaryErrors.join(', ')}) — ` +
      'the headline total is NOT reliable until the error rows are fixed.',
    );
  }

  if (report) {
    report.summaryErrors = summaryErrors;
    report.summaryCells = {};
    const summarySheet = workbook.getWorksheet('SUMMARY OF ESTIMATE');
    summarySheet?.eachRow((row) => {
      row.eachCell((cell) => {
        const v = cell.value as { result?: unknown } | number | null;
        const n = typeof v === 'number' ? v : v && typeof v === 'object' ? v.result : undefined;
        if (typeof n === 'number' && Number.isFinite(n)) {
          report.summaryCells[cell.address] = n;
        }
      });
    });
  }

  // PR82: SUMMARY first — the total is the first thing seen on open,
  // not a MANHOLES labour subtotal (Keele 2026-12-31 "$26k" report).
  const summaryWs = workbook.getWorksheet('SUMMARY OF ESTIMATE');
  if (summaryWs) {
    // ExcelJS persists sheet order via orderNo, not array position.
    workbook.worksheets.forEach((ws, i) => {
      (ws as unknown as { orderNo: number }).orderNo = ws === summaryWs ? 0 : i + 1;
    });
    workbook.views = (workbook.views?.length ? workbook.views : [{} as never]).map(
      (v) => ({ ...v, activeTab: 0 })
    );
    if (report) {
      report.totals = parseSummaryTotals(
        summaryWs,
        extraction.templateType === 'LONG' ? 'LONG' : 'SHORT',
        extraction.manholes.map((m) => m.description)
      );
      if (!report.totals) {
        extraction.warnings.push('Pricing check: workbook SUMMARY totals could not be parsed — headline total is NOT the workbook total. Check SUMMARY OF ESTIMATE for error cells.');
      } else if (report.totals.incompleteSections?.length) {
        extraction.warnings.push(`Pricing check: ${report.totals.incompleteSections.join(', ')} section total evaluated to an error — headline total is PARTIAL (priced sections only). Check the SEWERS/MANHOLES/WATERMAIN sheets for #N/A rows.`);
      }
    }
  }

  // Write to buffer
  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

/**
 * The AUDIT sheet: every number in this workbook that was NOT read off the
 * drawings, in one place. Two sections, both rendered from the extraction's
 * withheld list (see WithheldItem in types.ts):
 *   1. Withheld & defaulted — values the estimator must confirm; where a
 *      convention default was applied so pricing could proceed, the value
 *      used and its source are shown next to the question.
 *   2. Derived — values computed at pricing from read values (rim − invert
 *      depths, pipe-inferred structure sizes).
 * A legacy extraction (no withheld list at all) says so explicitly rather
 * than presenting an empty sheet as a clean bill of health.
 */
function addAuditSheet(
  workbook: ExcelJS.Workbook,
  extraction: ExtractionResult,
  separation?: { unspecifiedStructures: number; unspecifiedRuns: number }
): void {
  const ws = workbook.addWorksheet('AUDIT');
  ws.getColumn(1).width = 34;
  ws.getColumn(2).width = 16;
  ws.getColumn(3).width = 26;
  ws.getColumn(4).width = 78;
  ws.getColumn(5).width = 14;
  ws.getColumn(6).width = 52;

  let row = 1;
  const title = ws.getCell(`A${row++}`);
  title.value = 'AUDIT — values not read off the drawings';
  title.font = { bold: true, size: 13 };
  const sub = ws.getCell(`A${row++}`);
  sub.value = 'Every value below was missing from the drawings and was withheld, defaulted by convention, or derived at pricing. Confirm each one before relying on this estimate.';
  row++;

  // Pipeline diagnostics summary (PR18): where this run could have lost
  // content — pages located, tiles planned vs rendered vs transcribed, and
  // entity counts per source path vs the final merged facts. Present only
  // when the extraction recorded diagnostics (legacy runs carry none).
  const diag = extraction.diagnostics;
  if (diag) {
    const dh = ws.getCell(`A${row++}`);
    dh.value = 'PIPELINE DIAGNOSTICS — where content could have been lost';
    dh.font = { bold: true, size: 11 };
    const loc = diag.locator;
    const unionNote = loc.unionAdded.length > 0
      ? `; locator union added ${loc.unionAdded.map((a) => `p${a.page} (${a.reason})`).join(', ')}`
      : '';
    const fallbackNote = loc.tileAllFallback ? '; locator returned nothing — all pages tiled' : '';
    ws.getCell(`A${row++}`).value =
      `Located pages: ${loc.finalPages.length > 0 ? loc.finalPages.join(', ') : 'none'} (mode ${diag.mode})${unionNote}${fallbackNote}.`;
    // Vision fallbacks (PR #41 / PR24): pages the text layer could not read
    // — nothing at all, or structures but no pipe runs — that were ALSO
    // vision-transcribed. Named per page so the routing is never silent.
    const zyPages = diag.pages.filter((p) => p.zeroYieldFallback).map((p) => p.page);
    const zrPages = diag.pages.filter((p) => p.zeroRunYieldFallback).map((p) => p.page);
    if (zyPages.length > 0 || zrPages.length > 0) {
      const parts: string[] = [];
      if (zyPages.length > 0) parts.push(`p${zyPages.join(', p')} yielded no entities from the text layer`);
      if (zrPages.length > 0) parts.push(`p${zrPages.join(', p')} yielded structures but no pipe runs from the text layer (text+vision)`);
      ws.getCell(`A${row++}`).value = `Vision fallback: ${parts.join('; ')} — also vision-transcribed.`;
    }
    if (diag.tiles.planned != null) {
      const t = diag.tiles;
      ws.getCell(`A${row++}`).value =
        `Tiles: ${t.planned} planned, ${t.rendered ?? '—'} rendered, ${t.transcribed ?? '—'} transcribed` +
        ` (${t.missingAfterRetry ?? 0} lost after retry, ${t.degenerateDiscarded ?? 0} discarded as degenerate, ${t.blocks ?? '—'} transcript blocks).`;
    }
    // Dense-raster tiling (PR66): image-only office-paper pages (the
    // print-to-PDF class) were rendered at a boosted DPI so their
    // tiles carry full-size content density — named per page with the
    // scale used, so a small-box set is never silently read coarse.
    const densePages = diag.pages.filter((p) => p.denseRasterDpi != null);
    if (densePages.length > 0) {
      ws.getCell(`A${row++}`).value =
        `Dense-raster tiling: ${densePages.map((p) => `p${p.page} @${p.denseRasterDpi} DPI (${p.tilesPlanned ?? '—'} tiles)`).join(', ')}` +
        ` — image-only office-paper page(s) (print-to-PDF class) rendered at full-size content density.`;
    }
    // S11 chamber/OGS (PR70 Stage 1): formed systems are blank-price
    // rows with a supplier-price question below — name the count here
    // so a chamber-heavy job never reads as fully priced.
    const s11 = diag.specialists?.['S11-chamber-ogs'];
    if (s11 && (s11.fired > 0 || (s11.detail?.suspect ?? 0) > 0)) {
      ws.getCell(`A${row++}`).value =
        `Chamber/OGS (S11): ${s11.detail?.formed ?? 0} formed, ${s11.detail?.enriched ?? 0} enriched, ` +
        `${s11.detail?.suspect ?? 0} suspect mention(s) recorded only — JF/valve/BFP rows are ` +
        `manhole-proxy priced in the MANHOLES extras block after the storm structures (flagged); other chamber rows ` +
        `carry no price, enter supplier prices (see withheld questions).`;
    }
    const fmtCounts = (c: { structures: number; sewers: number; watermain: number; catchbasins: number }) =>
      `${c.structures} structures / ${c.sewers} sewer runs / ${c.watermain} watermain / ${c.catchbasins} catchbasin groups`;
    const srcNote = diag.assembly.sources.map((s) => `${s.path}: ${fmtCounts(s.counts)}`).join('; ');
    ws.getCell(`A${row++}`).value = `Entities by source — ${srcNote} → final: ${fmtCounts(diag.assembly.final)}.`;
    // Model fallback (PR34): the configured model was unavailable on
    // Vertex (404) mid-job and a role family finished on the fallback
    // model — name both, so a mixed-model job is never silent.
    if (diag.modelFallback && diag.modelFallback.length > 0) {
      for (const fb of diag.modelFallback) {
        ws.getCell(`A${row++}`).value =
          `Model fallback: the ${fb.role} model ${fb.from} was unavailable on Vertex AI (404) — this job ran those calls on ${fb.to} instead.`;
      }
    }
    row++;
  }

  // PR72 pricing check: never let an uncalculated/blank-price section
  // read as a priced estimate. Formulas recalculate on open
  // (fullCalcOnLoad); rows below carry no price until the estimator acts.
  {
    const ph = ws.getCell(`A${row++}`);
    ph.value = 'PRICING CHECK — read before relying on totals';
    ph.font = { bold: true, size: 11 };
    ws.getCell(`A${row++}`).value =
      'Totals below are calculated server-side and stored in the file (formulas stay live in Excel). Any section named below is NOT fully priced — its total understates the job until the blank prices/lengths are entered.';
    const unpriced: string[] = [];
    const chamberRows = extraction.manholes.filter((m) => (m.structureType === 'CHAMBER' || m.structureType === 'OGS') && !isManholeProxyChamber(m.description));
    if (chamberRows.length > 0) unpriced.push(`MANHOLES: ${chamberRows.length} chamber/OGS row(s) blank-price (supplier price required): ${chamberRows.map((m) => m.description).join(', ')}`);
    const proxyRows = extraction.manholes.filter((m) => isManholeProxyChamber(m.description));
    if (proxyRows.length > 0) unpriced.push(`MANHOLES extras: ${proxyRows.length} row(s) priced as regular manholes (MANHOLE-PROXY — confirm supplier price): ${proxyRows.map((m) => m.description).join(', ')}`);
    const noDepth = extraction.manholes.filter((m) => m.structureType !== 'CHAMBER' && m.structureType !== 'OGS' && !(m.depth != null && m.depth > 0));
    if (noDepth.length > 0) unpriced.push(`MANHOLES: ${noDepth.length} structure(s) with no depth — precast not priced: ${noDepth.map((m) => m.description).join(', ')}`);
    const blankWm = extraction.watermain.filter((w) => !(w.length > 0));
    if (blankWm.length > 0) unpriced.push(`WATERMAIN: ${blankWm.length} run(s) with blank length — not priced: ${blankWm.map((w) => w.sizeAndType).join(', ')}`);
    // PR74: flag each missing fitting family separately — one captured
    // hydrant assembly must not suppress the specials warning (PR73).
    if (extraction.watermain.length > 0) {
      const spNames = extraction.watermainSpecials.map((sp) => sp.specialName.toUpperCase());
      const missing: string[] = [];
      if (!spNames.some((n) => /TEE|BEND|REDUCER|CAP|COUPLING/.test(n))) missing.push('tees/bends');
      if (extraction.watermainValves.length === 0) missing.push('valves');
      if (!spNames.some((n) => /ONE LOCK/.test(n))) missing.push('One Locks/restraints');
      if (!spNames.some((n) => /TRACER/.test(n))) missing.push('tracer wire');
      if (!spNames.some((n) => /RISER/.test(n))) missing.push('risers');
      if (!spNames.some((n) => /HYDRANT/.test(n))) missing.push('hydrant assemblies (count only)');
      if (missing.length > 0) {
        unpriced.push(`WATERMAIN: no ${missing.join(', ')} captured — those fittings are NOT in the total; count them off the plan (SME: count every fitting).`);
      }
    }
    if (unpriced.length === 0) ws.getCell(`A${row++}`).value = 'All sections carry prices/lengths; totals are calculated and stored in the file.';
    for (const u of unpriced) {
      ws.getCell(`A${row++}`).value = `⚠ NOT FULLY PRICED — ${u}`;
      extraction.warnings.push(`Pricing check: ${u}`);
    }
    row++;
  }

  // Storm/sanitary separation note: present only when something could not be
  // classed. The MANHOLES / SEWERS sheets group entities under STORM and
  // SANITARY headings like the estimator's workbooks; anything unclassed sits
  // under UNSPECIFIED instead of being silently filed under a system.
  if (separation && separation.unspecifiedStructures + separation.unspecifiedRuns > 0) {
    const sh = ws.getCell(`A${row++}`);
    sh.value = 'STORM / SANITARY SEPARATION — entities whose system is not recorded';
    sh.font = { bold: true, size: 11 };
    ws.getCell(`A${row++}`).value =
      `${separation.unspecifiedStructures} structure(s) and ${separation.unspecifiedRuns} sewer run(s) could not be classed storm or sanitary from their labels. ` +
      'They are listed under the UNSPECIFIED heading at the end of the MANHOLES / SEWERS sheets — check each one\'s system before relying on the storm/sanitary split.';
    row++;
  }

  const items = extraction.withheld;
  if (!items) {
    ws.getCell(`A${row}`).value = 'No audit trail was recorded for this extraction (it predates provenance/withheld recording). Re-run the extraction to produce one.';
    return;
  }
  if (items.length === 0) {
    ws.getCell(`A${row}`).value = 'Nothing withheld: no defaults or derivations were applied at pricing beyond the costing rule table.';
    return;
  }

  const sections: { heading: string; kinds: WithheldItem['kind'][] }[] = [
    { heading: 'WITHHELD & DEFAULTED — questions for the estimator', kinds: ['withheld', 'defaulted'] },
    { heading: 'DERIVED — computed at pricing from read values', kinds: ['derived'] },
  ];
  for (const section of sections) {
    const rows = items.filter((i) => section.kinds.includes(i.kind));
    if (rows.length === 0) continue;
    const h = ws.getCell(`A${row++}`);
    h.value = section.heading;
    h.font = { bold: true, size: 11 };
    const header = ws.getRow(row++);
    ['Entity', 'Field', 'Status', 'Question / note', 'Value used', 'Value source'].forEach((t, c) => {
      const cell = header.getCell(c + 1);
      cell.value = t;
      cell.font = { bold: true };
    });
    for (const item of rows) {
      const r = ws.getRow(row++);
      r.getCell(1).value = item.entity;
      r.getCell(2).value = item.field;
      r.getCell(3).value =
        item.kind === 'withheld' ? 'WITHHELD — left blank'
        : item.kind === 'defaulted' ? 'DEFAULTED — default applied'
        : 'DERIVED';
      r.getCell(4).value = item.question;
      if (item.defaultApplied) {
        r.getCell(5).value = item.defaultApplied.value;
        r.getCell(6).value = item.defaultApplied.source;
      } else {
        r.getCell(5).value = '—';
        r.getCell(6).value = '—';
      }
    }
    row++;
  }
}

type Layout = (typeof TEMPLATE_LAYOUT)['SHORT'];

/** The (sheet, row) for the idx-th item of a block, or null when the block is full. */
function slotFor(
  workbook: ExcelJS.Workbook,
  block: RowBlock,
  idx: number
): { sheet: ExcelJS.Worksheet; row: number } | null {
  const perSheet = block.lastRow - block.firstRow + 1;
  const sheetName = block.sheets[Math.floor(idx / perSheet)];
  const sheet = sheetName ? workbook.getWorksheet(sheetName) : undefined;
  if (!sheet) return null;
  return { sheet, row: block.firstRow + (idx % perSheet) };
}

function warnOverflow(extraction: ExtractionResult, what: string, total: number, capacity: number) {
  if (total > capacity) {
    extraction.warnings.push(
      `${total - capacity} of ${total} ${what} did not fit the ${extraction.templateType} template (max ${capacity}) and were NOT written to the workbook.`
    );
  }
}

/** One headed section of a data block, in workbook order. `heading: null` is a
 *  heading-less tail (sewer line items) that simply follows the last section. */
interface BlockSection<T> {
  heading: string | null;
  items: T[];
  /** PR85: one blank, numeric-free separator row before this section
   *  (desired-sheet block separation without a heading interrupting). */
  separatorBefore?: boolean;
}

/**
 * PR85 network traversal order for sewer runs: desired sheets walk the
 * network from the outlet/control end through branches, not capture
 * order and not diameter order. Deterministic DFS over the endpoint
 * graph (edges in capture order; start at control/outlet/degree-1
 * nodes in first-appearance order, then any unvisited component).
 * Runs whose labels name no endpoints keep capture order after the
 * traversed runs; with fewer than two endpoint-named runs the input
 * order is returned unchanged (capture-order fallback).
 */
export function traversalOrder<T extends { runLabel: string }>(items: readonly T[]): T[] {
  const tokens = items.map((it) => endpointTokens(it.runLabel));
  if (tokens.filter((t) => t.length > 0).length < 2) return [...items];
  const adjacency = new Map<string, number[]>();
  const nodeOrder: string[] = [];
  tokens.forEach((ts, i) => {
    for (const t of ts) {
      if (!adjacency.has(t)) { adjacency.set(t, []); nodeOrder.push(t); }
      adjacency.get(t)!.push(i);
    }
  });
  const emitted = new Array<boolean>(items.length).fill(false);
  const out: T[] = [];
  const visit = (node: string) => {
    for (const i of adjacency.get(node) ?? []) {
      if (emitted[i]) continue;
      emitted[i] = true;
      out.push(items[i]);
      for (const t of tokens[i]) if (t !== node) visit(t);
    }
  };
  const controlNodes: string[] = [];
  items.forEach((it, i) => {
    if (/\b(CTL|CTRL|CONTROL|OUTLET)\b|\bPL\b/.test(it.runLabel.toUpperCase())) {
      tokens[i].forEach((t) => { if (!controlNodes.includes(t)) controlNodes.push(t); });
    }
  });
  const starts = [
    ...controlNodes,
    ...nodeOrder.filter((n) => (adjacency.get(n) ?? []).length === 1),
    ...nodeOrder,
  ];
  for (const n of starts) visit(n);
  items.forEach((it, i) => { if (!emitted[i]) out.push(it); });
  return out;
}

interface BlockPlan<T> {
  /** In-flow cells in slot order: data rows and mid-sheet heading rows. */
  cells: { sheet: ExcelJS.Worksheet; row: number; heading?: string; item?: T }[];
  /** Heading written in the row ABOVE a sheet's data block, per sheet. */
  headerHeadings: Map<ExcelJS.Worksheet, string>;
  placedItems: number;
  droppedItems: number;
}

/**
 * Lay sections out over a block's sheets the way the estimator's workbooks do:
 * sections in order; a section whose items begin a sheet (first section, a
 * section starting exactly at a sheet boundary, or one continuing onto the
 * next sheet) carries its heading in the row above the data block (MANHOLES
 * row 10 / SEWERS row 13 — the SHORT template even pre-fills "STORM:" there),
 * which costs no data slot; a section starting mid-sheet takes one in-flow
 * heading row. A heading never orphans on a sheet's last row — it moves to
 * the next sheet's header row, leaving that slot blank. Items that run past
 * the last sheet are counted as dropped (the caller warns with the real
 * numbers) — never silently truncated.
 */
function planSections<T>(
  workbook: ExcelJS.Workbook,
  block: RowBlock,
  sections: BlockSection<T>[]
): BlockPlan<T> {
  const perSheet = block.lastRow - block.firstRow + 1;
  const sheets = block.sheets
    .map((name) => workbook.getWorksheet(name))
    .filter(Boolean) as ExcelJS.Worksheet[];
  const totalSlots = perSheet * sheets.length;
  const headerHeadings = new Map<ExcelJS.Worksheet, string>();
  const cells: BlockPlan<T>['cells'] = [];
  let placedItems = 0;
  let totalItems = 0;
  let slot = 0;

  const allItems = sections.reduce((a, sec) => a + sec.items.length, 0);
  let itemsSeen = 0;
  sections.forEach((section, sectionIdx) => {
    totalItems += section.items.length;
    // Capacity-aware separator: a blank row is presentation, an entity
    // is money — when the block is tight the separator is dropped
    // (never the entity, and never a SHORT->LONG template switch with
    // its different pricing; Project Crimson cached A/B, PR85).
    const remainingItems = allItems - itemsSeen;
    const remainingHeadings = sections
      .slice(sectionIdx)
      .filter((sec) => sec.heading && sec.items.length > 0).length;
    if (
      section.separatorBefore && section.items.length > 0 && slot > 0 &&
      slot % perSheet !== 0 && slot + 1 + remainingItems + remainingHeadings <= totalSlots
    ) {
      // Blank separator slot: numeric-free, summed as zero by template
      // totals, never parses back as an entity.
      if (slot < totalSlots) {
        cells.push({ sheet: sheets[Math.floor(slot / perSheet)], row: block.firstRow + (slot % perSheet) });
      }
      slot++;
    }
    section.items.forEach((item, i) => {
      let sheetIdx = Math.floor(slot / perSheet);
      let pos = slot % perSheet;
      if (pos === 0 && sheetIdx < sheets.length) {
        // This item heads its sheet: the section's heading goes in the header
        // row (section start at a boundary, or continuation from last sheet).
        // A heading-less section clears any template pre-fill there
        // (PR85: no STORM header on MANHOLES).
        headerHeadings.set(sheets[sheetIdx], section.heading ?? '');
      }
      if (i === 0 && pos !== 0 && section.heading) {
        if (pos === perSheet - 1 && sheetIdx < sheets.length - 1) {
          // Orphan avoidance: leave the last slot blank; the section starts
          // at the next sheet's top under its header-row heading.
          slot++;
          sheetIdx = Math.floor(slot / perSheet);
          pos = slot % perSheet;
          headerHeadings.set(sheets[sheetIdx], section.heading);
        } else {
          if (slot < totalSlots) {
            cells.push({ sheet: sheets[sheetIdx], row: block.firstRow + pos, heading: section.heading });
          }
          slot++;
          sheetIdx = Math.floor(slot / perSheet);
          pos = slot % perSheet;
        }
      }
      if (slot < totalSlots) {
        cells.push({ sheet: sheets[sheetIdx], row: block.firstRow + pos, item });
        placedItems++;
      }
      slot++;
    });
    itemsSeen += section.items.length;
  });

  return { cells, headerHeadings, placedItems, droppedItems: totalItems - placedItems };
}

/** Write a plan's header-row headings and in-flow heading rows (column B only). */
function writePlanHeadings<T>(block: RowBlock, plan: BlockPlan<T>) {
  for (const [sheet, text] of plan.headerHeadings) {
    if (text) setCellValue(sheet, `B${block.firstRow - 1}`, text);
    else sheet.getCell(`B${block.firstRow - 1}`).value = null;
  }
  for (const cell of plan.cells) {
    if (cell.heading) setCellValue(cell.sheet, `B${cell.row}`, cell.heading);
  }
}

function fillManholes(
  workbook: ExcelJS.Workbook,
  extraction: ExtractionResult,
  params: GlobalParams,
  layout: Layout,
  classification: SystemClassification
) {
  const sheets = layout.manholes.sheets
    .map(name => workbook.getWorksheet(name))
    .filter(Boolean) as ExcelJS.Worksheet[];

  if (sheets.length === 0) return;

  // Fill header / project info and global params on all sheets
  sheets.forEach(sheet => {
    setCellValue(sheet, 'B2', extraction.projectName);
    setCellValue(sheet, 'B3', extraction.jobNumber);
    setCellValue(sheet, 'B5', extraction.date);

    setCellValue(sheet, 'F3', params.manholes.truckingPerCM);
    setCellValue(sheet, 'F4', params.manholes.concretePerCM);
    // F5 is "%DISCOUNT". PR74 census: the estimator's desired sheets write
    // it in percent points in the LONG template (Keele F5 = 0.4 with
    // formula (100-F5)/100 -> factor 0.996; corpus LONG sheets 45) while
    // SHORT's formula is (1-F5). params.manholes.discount is in percent
    // points as written on the desired sheet (0.4 = 0.4%); write each
    // template's own convention so the EFFECTIVE factor is identical:
    // LONG gets 0.4, SHORT gets 0.004. (PR72 wrote 0.4 into SHORT,
    // silently scaling every precast material to 60% — PR73.)
    const percent = discountIsPercent(sheet);
    const d = params.manholes.discount;
    setCellValue(sheet, 'F5', percent ? d : d / 100);
    // SHORT's catchbasin factor L6 is written in the percent convention while its own
    // precast column uses the fraction one, so catchbasins got ~0.35% off, not 35%.
    const l6 = sheet.getCell('L6');
    if (!percent && /\(100-F\$?5\)\/100/.test(String(l6.formula ?? ''))) {
      l6.value = { formula: '(1-F5)*I3*I4' } as ExcelJS.CellFormulaValue;
    }
    setCellValue(sheet, 'F6', params.manholes.marginFactor);
    setCellValue(sheet, 'F7', params.manholes.metric ? 1 : 0);
    setCellValue(sheet, 'I3', params.manholes.fstFactor);
    setCellValue(sheet, 'I4', params.manholes.pstFactor);
    setCellValue(sheet, 'I5', params.manholes.modPerM);
    setCellValue(sheet, 'I6', params.manholes.mhFC);
    setCellValue(sheet, 'I7', params.manholes.cbFC);
    setCellValue(sheet, 'L4', params.manholes.laborPerHr);
    setCellValue(sheet, 'L7', params.manholes.frameCoverM);
  });

  // PR85 desired-sheet grouping (census: 32/32 corpus workbooks): storm
  // structures first with NO STORM header, blank separator, extras/
  // chambers block (JF/valve/BFP proxy-priced + CULTEC/chamber/OGS —
  // blank separation, no CHAMBERS header interrupting, still never
  // filed storm/sanitary per PR75), SANITARY header + sanitary, then
  // UNSPECIFIED last if any. Within a block the facts' order is kept.
  const groups = groupBySystem(extraction.manholes, classification.structureSystems);
  const isExtras = (m: (typeof extraction.manholes)[number]) =>
    isManholeProxyChamber(m.description) || m.structureType === 'CHAMBER' || m.structureType === 'OGS';
  const extras = extraction.manholes.filter(isExtras);
  const notExtras = (arr: typeof extraction.manholes) => arr.filter((m) => !isExtras(m));
  const plan = planSections(workbook, layout.manholes, [
    { heading: null, items: notExtras(groups.storm) },
    { heading: null, items: extras, separatorBefore: true },
    { heading: 'SANITARY', items: notExtras(groups.sanitary), separatorBefore: true },
    { heading: 'UNSPECIFIED', items: notExtras(groups.unspecified), separatorBefore: true },
  ]);
  if (plan.droppedItems > 0) {
    warnOverflow(extraction, 'structures', extraction.manholes.length, plan.placedItems);
  }
  writePlanHeadings(layout.manholes, plan);
  plan.cells.forEach((cell) => {
    const mh = cell.item;
    if (!mh) return; // heading row — written by writePlanHeadings
    const { sheet, row } = cell;

    setCellValue(sheet, `B${row}`, mh.description);
    // The template derives depth as Top El - Low Inv. Writing only one of the pair gives a
    // depth of minus the invert (MH 13 on 460 Bayly: -85.1), the precast VLOOKUP returns
    // #N/A, and that #N/A takes out the MANHOLES and SUMMARY totals. Write the pair only
    // when it makes a real depth; otherwise leave both blank and say so.
    const top = mh.topElevation, low = mh.lowInvert;
    const hasPair = Boolean(top && low && top > low);
    if (hasPair) {
      setCellValue(sheet, `C${row}`, top!);
      setCellValue(sheet, `D${row}`, low!);
    } else if (mh.structureType !== 'CHAMBER' && mh.structureType !== 'OGS') {
      extraction.warnings.push(`${mh.description}: top elevation and low invert not both read — depth left blank, price it by hand.`);
    }
    // No depth means no precast price, and a diameter alone breaks it: LONG's lookup row for
    // 1200mm at 0m is a literal #N/A (SHORT's silently priced it ~$1,045). Leave L blank.
    const hasDepth = hasPair || (mh.depth != null && mh.depth > 0);
    setCellValue(sheet, `E${row}`, mh.highInvert || undefined);
    setCellValue(sheet, `F${row}`, mh.pipeOutDiameter || undefined);
    if (mh.structureType !== 'CHAMBER' && mh.structureType !== 'OGS') setCellValue(sheet, `G${row}`, mh.structureType ?? undefined);
    if (mh.addMaterials) setCellValue(sheet, `H${row}`, mh.addMaterials);
    if (mh.addLE) setCellValue(sheet, `I${row}`, mh.addLE);
    if (mh.depth != null) forceSetCellValue(sheet, `J${row}`, mh.depth);
    if (mh.drop != null) forceSetCellValue(sheet, `K${row}`, mh.drop);
    if (mh.diameter != null && hasDepth) forceSetCellValue(sheet, `L${row}`, mh.diameter);
  });

  // Fill catchbasin groups (Rows 53-56) - only on MANHOLES (1)
  const primarySheet = sheets[0];
  if (extraction.catchbasins && extraction.catchbasins.groups) {
    const cbMap: Record<string, number> = {
      'SINGLE_CB': 53,
      'DOUBLE_CB': 54,
      'DITCH_INLET_CB': 55,
      'DOUBLE_DITCH_INLET_CB': 56
    };
    extraction.catchbasins.groups.forEach(g => {
      const row = cbMap[g.type];
      if (row) {
        setCellValue(primarySheet, `C${row}`, g.quantity || undefined);
        setCellValue(primarySheet, `D${row}`, g.wallThickness || undefined);
        setCellValue(primarySheet, `E${row}`, g.depth || undefined);
        setCellValue(primarySheet, `F${row}`, g.grateEach || undefined);
        setCellValue(primarySheet, `G${row}`, g.addMaterials || undefined);
      }
    });
  }

  // Fill catchbasin labor rates (Rows 59-60) - only on MANHOLES (1)
  if (extraction.catchbasins && extraction.catchbasins.laborRates) {
    const lr = extraction.catchbasins.laborRates;
    setCellValue(primarySheet, `C59`, lr.scbLabor || undefined);
    setCellValue(primarySheet, `C60`, lr.dcbLabor || undefined);
    setCellValue(primarySheet, `F59`, lr.dicbFC || undefined);
    setCellValue(primarySheet, `F60`, lr.ddicbFC || undefined);
  }
}

function fillSewers(
  workbook: ExcelJS.Workbook,
  extraction: ExtractionResult,
  params: GlobalParams,
  layout: Layout,
  classification: SystemClassification
) {
  const sheets = layout.sewers.sheets
    .map(name => workbook.getWorksheet(name))
    .filter(Boolean) as ExcelJS.Worksheet[];

  if (sheets.length === 0) return;

  // Fill header params on all sheets
  sheets.forEach(sheet => {
    setCellValue(sheet, 'F3', params.sewers.minTrenchWidth);
    setCellValue(sheet, 'F4', params.sewers.pipeCover);
    setCellValue(sheet, 'F5', params.sewers.mFinGrade);
    setCellValue(sheet, 'F6', params.sewers.dayCostPerDay);
    setCellValue(sheet, 'F7', params.sewers.extraPerDay);
    setCellValue(sheet, 'F8', params.sewers.productionMPerDay);
    setCellValue(sheet, 'I3', params.sewers.stoneImpT);
    setCellValue(sheet, 'I4', params.sewers.stoneMt);
    setCellValue(sheet, 'I5', params.sewers.granImpTn);
    setCellValue(sheet, 'I6', params.sewers.granMt);
    setCellValue(sheet, 'I7', params.sewers.truckingPerCM);
    setCellValue(sheet, 'P3', params.sewers.efficiency);
    setCellValue(sheet, 'P4', params.sewers.metric ? 1 : 0);
    setCellValue(sheet, 'P5', params.sewers.marginFactor);
    setCellValue(sheet, 'P6', params.sewers.openCutFactor);
    setCellValue(sheet, 'P7', params.sewers.dualTrSep);
    setCellValue(sheet, 'P8', params.sewers.concPipePct);
    setCellValue(sheet, 'P9', params.sewers.trenchClear);
    setCellValue(sheet, 'V3', params.sewers.provTax);
    setCellValue(sheet, 'V4', params.sewers.fedTax);
    if (params.sewers.cpFactor != null) forceSetCellValue(sheet, 'V5', params.sewers.cpFactor);
  });

  // SHORT pre-fills its own VIDEO / LAYOUT / AS BUILT rows. Route our standard fee
  // rows INTO those cells instead of appending duplicates (which double-counted them).
  // costing-rules.ts is the only source of dollars, so its amount OVERWRITES the
  // template's cell — including the template's `=15*C57` video formula, which
  // contradicts its own "$25/m" label. A template fee row with no matching priced fee
  // (no sewers => costing charges no fees) is zeroed for the same reason.
  const feeRows = layout.sewerFeeRows;
  const runRows = feeRows
    ? extraction.sewers.filter(sw => !(sw.isLineItem && standardFeeKind(sw.runLabel)))
    : extraction.sewers;

  if (feeRows) {
    const primary = sheets[0];
    const written = new Set<string>();
    for (const sw of extraction.sewers) {
      const kind = sw.isLineItem ? standardFeeKind(sw.runLabel) : null;
      if (!kind || written.has(kind)) continue;
      written.add(kind);
      const row = feeRows[kind];
      setCellValue(primary, `B${row}`, sw.runLabel);
      forceSetCellValue(primary, `H${row}`, sw.addMaterials || 0);
      if (sw.addLE) forceSetCellValue(primary, `I${row}`, sw.addLE);
    }
    for (const [kind, row] of Object.entries(feeRows)) {
      if (!written.has(kind)) forceSetCellValue(primary, `H${row}`, 0);
    }
  }

  // Data rows grouped into the estimator's sections, storm first: "STORM:"
  // (the heading the truth workbooks and the SHORT template itself use at the
  // top of the sheet), then "SANITARY", then unclassed runs under
  // "UNSPECIFIED". Line items are not network runs — they follow the last
  // section unheaded, as the estimator's fee rows do. runRows holds the same
  // object references as extraction.sewers, so the shared classification
  // (computed in populateTemplate) applies by identity.
  const systemOf = new Map(extraction.sewers.map((s, i) => [s, classification.sewerSystems[i]] as const));
  const runsOnly = runRows.filter((sw) => !sw.isLineItem);
  const groups = groupBySystem(runsOnly, runsOnly.map((sw) => systemOf.get(sw) ?? 'UNKNOWN'));
  // PR85: STORM: header, runs in network traversal order where the
  // endpoint graph allows (capture-order fallback), blank, SANITARY,
  // sanitary runs, UNSPECIFIED if any, blank, fee/line-item tail.
  const plan = planSections(workbook, layout.sewers, [
    { heading: 'STORM:', items: traversalOrder(groups.storm) },
    { heading: 'SANITARY', items: traversalOrder(groups.sanitary), separatorBefore: true },
    { heading: 'UNSPECIFIED', items: traversalOrder(groups.unspecified), separatorBefore: true },
    { heading: null, items: runRows.filter((sw) => sw.isLineItem), separatorBefore: true },
  ]);
  if (plan.droppedItems > 0) {
    warnOverflow(extraction, 'sewer rows', runRows.length, plan.placedItems);
  }
  writePlanHeadings(layout.sewers, plan);
  plan.cells.forEach((cell) => {
    const sw = cell.item;
    if (!sw) return; // heading row — written by writePlanHeadings
    const { sheet, row } = cell;

    setCellValue(sheet, `B${row}`, sw.runLabel);
    setCellValue(sheet, `C${row}`, sw.length || undefined);
    setCellValue(sheet, `D${row}`, sw.pipeDiameter || undefined);
    setCellValue(sheet, `E${row}`, sw.typeClass || undefined);
    // PR72: column F is V/|| (open-cut/backfill factor, SME 1.1 native),
    // NOT pipe slope — writing slope here zeroed trench/labour formulas.
    forceSetCellValue(sheet, `F${row}`, sw.ocSc ?? 1.1);
    // PR89: template labour HLOOKUP table starts at depth 1.0m; a derived
    // depth below that (PR85 endpoint-mean, e.g. 0.7/0.9 on Keele) returns
    // #N/A and poisons the whole SUMMARY. Floor the written depth at the
    // lookup minimum and say so — pricing at 1.0m beats an error total.
    if (sw.depth != null && sw.depth > 0 && sw.depth < 1) {
      extraction.warnings.push(`${sw.runLabel}: derived depth ${sw.depth}m is below the template pricing floor — priced at 1.0m depth. Confirm shallow-run pricing.`);
      forceSetCellValue(sheet, `G${row}`, 1);
    } else {
      forceSetCellValue(sheet, `G${row}`, sw.depth || undefined);
    }
    if (sw.addMaterials) setCellValue(sheet, `H${row}`, sw.addMaterials);
    if (sw.addLE) setCellValue(sheet, `I${row}`, sw.addLE);
  });
}

function fillWatermain(
  workbook: ExcelJS.Workbook,
  extraction: ExtractionResult,
  params: GlobalParams,
  layout: Layout
) {
  const sheets = layout.watermainRuns.sheets
    .map(name => workbook.getWorksheet(name))
    .filter(Boolean) as ExcelJS.Worksheet[];

  if (sheets.length === 0) return;

  // Fill header params on all sheets
  sheets.forEach(sheet => {
    setCellValue(sheet, 'F3', params.watermain.minTrenchWidth);
    setCellValue(sheet, 'F4', params.watermain.pipeCover);
    setCellValue(sheet, 'F5', params.watermain.mFinGrade);
    setCellValue(sheet, 'F6', params.watermain.dayCostPerDay);
    setCellValue(sheet, 'F7', params.watermain.extraPerDay);
    setCellValue(sheet, 'F8', params.watermain.productionMPerDay);
    setCellValue(sheet, 'I3', params.watermain.stoneImpTon);
    setCellValue(sheet, 'I4', params.watermain.stoneMtne);
    setCellValue(sheet, 'I5', params.watermain.granImpTon);
    setCellValue(sheet, 'I6', params.watermain.granMtne);
    setCellValue(sheet, 'I7', params.watermain.truckingPerCM);
    setCellValue(sheet, 'I8', params.watermain.peelRegionCover);
    setCellValue(sheet, 'O3', params.watermain.efficiency);
    setCellValue(sheet, 'O4', params.watermain.metric ? 1 : 0);
    setCellValue(sheet, 'O6', params.watermain.openCutFactor);
    setCellValue(sheet, 'O7', params.watermain.dualTrSep);
    setCellValue(sheet, 'O8', params.watermain.trenchClear);
    setCellValue(sheet, 'R4', params.watermain.precastPct);
    setCellValue(sheet, 'R7', params.watermain.modulocPerM);
    setCellValue(sheet, 'L3', params.watermain.c900_100);
    setCellValue(sheet, 'L4', params.watermain.c900_150);
    setCellValue(sheet, 'L5', params.watermain.c900_200);
    setCellValue(sheet, 'L6', params.watermain.c900_250);
    setCellValue(sheet, 'L7', params.watermain.c900_300);
    setCellValue(sheet, 'L8', params.watermain.concPerCM);
    setCellValue(sheet, 'U3', params.watermain.provTax);
    setCellValue(sheet, 'U4', params.watermain.fedTax);
  });

  // Runs: SHORT 13..18, LONG 14..19 (per TEMPLATE_LAYOUT).
  warnOverflow(extraction, 'watermain runs', extraction.watermain.length, blockCapacity(layout.watermainRuns));
  extraction.watermain.forEach((wm, idx) => {
    const slot = slotFor(workbook, layout.watermainRuns, idx);
    if (!slot) return; // over capacity — reported by warnOverflow above
    const { sheet, row } = slot;

    // PR85 census: desired WM pipe rows carry a blank col-B label
    // (26/26 corpus sheets) — length + diameter only. Per-leg rows are
    // NOT fabricated: facts arrive aggregated by diameter (reconcile),
    // so legs cannot be recovered here without aggregation loss.
    if (typeof sheet.getCell(`B${row}`).value === 'string') sheet.getCell(`B${row}`).value = null;
    setCellValue(sheet, `C${row}`, wm.length || undefined);
    setCellValue(sheet, `D${row}`, wm.pipeDiameter || undefined);
    setCellValue(sheet, `F${row}`, wm.ocSc);
    if (wm.addMaterials) setCellValue(sheet, `G${row}`, wm.addMaterials);
    if (wm.addLE) setCellValue(sheet, `H${row}`, wm.addLE);
    forceSetCellValue(sheet, `J${row}`, wm.avgCover);
  });

  // Specials: SHORT 24..53, LONG 25..54 — stops before the pre-filled "One Locks" rows.
  const sp = layout.watermainSpecials;
  const spSheet = workbook.getWorksheet(sp.sheet);
  const spCapacity = sp.lastRow - sp.firstRow + 1;
  warnOverflow(extraction, 'watermain specials', extraction.watermainSpecials.length, spCapacity);
  if (spSheet) {
    // PR72: One Locks / TRACER have template-owned rows below the specials
    // block — route them there instead of consuming specials slots.
    const routed = extraction.watermainSpecials.filter((special) => {
      const ol = /^(\d+) One Locks$/i.exec(special.specialName);
      if (ol) {
        for (let r = sp.lastRow + 1; r <= sp.lastRow + 12; r++) {
          if (String(spSheet.getCell(`B${r}`).value ?? '').trim().toLowerCase() === `${ol[1]} one locks`) {
            forceSetCellValue(spSheet, `C${r}`, special.quantity);
            return false;
          }
        }
      }
      if (/^TRACER$/i.test(special.specialName)) {
        for (let r = sp.lastRow + 1; r <= sp.lastRow + 16; r++) {
          if (String(spSheet.getCell(`B${r}`).value ?? '').trim().toUpperCase() === 'TRACER') {
            forceSetCellValue(spSheet, `C${r}`, special.quantity);
            return false;
          }
        }
      }
      return true;
    });
    // PR85 census: specials grouped diameter-descending, then fitting
    // type (desired Keele: 300 T.S. / valve chamber / BFP / 150 tee /
    // 150 bend / 50 bend). Stable within a group; structure only.
    const specialDia = (name: string) => Math.max(0, ...(name.match(/\d+/g) ?? []).map(Number));
    const typeRank = (name: string) => {
      const u = name.toUpperCase();
      if (/T\.S\.|TAPPING|TIE/.test(u)) return 0;
      if (/VALVE CHAMBER|BFP|BACKFLOW/.test(u)) return 1;
      if (/TEE/.test(u)) return 2;
      if (/BEND|ELBOW/.test(u)) return 3;
      if (/REDUCER/.test(u)) return 4;
      if (/HYDRANT/.test(u)) return 5;
      return 6;
    };
    const sortedSpecials = routed
      .map((special, i) => ({ special, i }))
      .sort((a, b) =>
        specialDia(b.special.specialName) - specialDia(a.special.specialName) ||
        typeRank(a.special.specialName) - typeRank(b.special.specialName) ||
        a.i - b.i)
      .map(({ special }) => special);
    sortedSpecials.slice(0, spCapacity).forEach((special, idx) => {
      const row = sp.firstRow + idx;
      setCellValue(spSheet, `B${row}`, special.specialName);
      setCellValue(spSheet, `C${row}`, special.quantity || undefined);
      setCellValue(spSheet, `D${row}`, special.costEach || undefined);
      setCellValue(spSheet, `E${row}`, special.thrustBlock);
      setCellValue(spSheet, `F${row}`, special.anodeCost || undefined);
      setCellValue(spSheet, `G${row}`, special.laborEach || undefined);
    });
  }

  fillValves(workbook, extraction, layout);
}

/** First integer in a size label ("50 mm" -> 50, "200mm GV" -> 200), else null. */
export function parseSizeMm(label: unknown): number | null {
  const m = String(label ?? '').match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

/**
 * Valves go into the template's FIXED size table (O = size label, P = qty, Q = $/valve
 * for that size). The size column is never overwritten: each valve is matched to its
 * row by size and its quantity is ADDED into P, so the row's own $/valve applies.
 * A size with no row is reported, not written.
 */
function fillValves(workbook: ExcelJS.Workbook, extraction: ExtractionResult, layout: Layout) {
  const vt = layout.valveTable;
  const sheet = workbook.getWorksheet(vt.sheet);
  if (!sheet) return;

  const rowBySize = new Map<number, number>();
  for (let r = vt.firstRow; r <= vt.lastRow; r++) {
    const size = parseSizeMm(sheet.getCell(`O${r}`).value);
    if (size != null && !rowBySize.has(size)) rowBySize.set(size, r);
  }

  for (const v of extraction.watermainValves) {
    if (!(v.quantity > 0)) continue;
    const size = parseSizeMm(v.valveSize);
    const row = size != null ? rowBySize.get(size) : undefined;
    if (row === undefined) {
      const known = [...rowBySize.keys()].join('/');
      extraction.warnings.push(
        `Valve "${v.valveSize}" x${v.quantity}: size not in the template's valve table (${known} mm) — NOT written to the workbook.`
      );
      continue;
    }
    const pCell = sheet.getCell(`P${row}`);
    const existing = typeof pCell.value === 'number' ? pCell.value : 0;
    pCell.value = existing + v.quantity;
    if (v.valveCost) setCellValue(sheet, `Q${row}`, v.valveCost); // 0 => keep template's price
    setCellValue(sheet, `R${row}`, v.boxCost || undefined);
    setCellValue(sheet, `S${row}`, v.anodeCost || undefined);
    setCellValue(sheet, `T${row}`, v.laborPerValve || undefined);
  }
}

/**
 * Set a cell value WITHOUT destroying formulas in other cells.
 * Only writes if the value is defined and non-empty.
 */
/** Whether this MANHOLES sheet's precast formula reads F5 as a percent (40) or a fraction (0.4). */
function discountIsPercent(sheet: ExcelJS.Worksheet): boolean {
  return /100\s*-\s*F\$?5/.test(String(sheet.getCell('N11').formula ?? ''));
}

function setCellValue(
  sheet: ExcelJS.Worksheet,
  cellRef: string,
  value: string | number | undefined
) {
  if (value === undefined || value === null || value === '') return;
  const cell = sheet.getCell(cellRef);
  if (cell.type === ExcelJS.ValueType.Formula || (cell as any).sharedFormula) {
    return; // Do not overwrite existing formulas in the template
  }
  cell.value = value;
}

/**
 * Break shared formula chains on a sheet for specific columns.
 * Converts each shared formula (master or clone) into a standalone formula
 * so that individual cells can be overwritten without breaking the chain.
 *
 * Must be called ONCE after loading the template, before any forceSetCellValue calls.
 */
function breakSharedFormulas(
  sheet: ExcelJS.Worksheet,
  columns: string[],
  startRow: number,
  endRow: number
) {
  for (const col of columns) {
    // First pass: find master formulas and their templates
    const masters: Record<string, { formula: string; ref: string }> = {};

    for (let r = startRow; r <= endRow; r++) {
      const cell = sheet.getCell(`${col}${r}`);
      const v = cell.value as any;
      if (v && typeof v === 'object' && v.formula && v.ref) {
        // This is a master cell
        masters[`${col}${r}`] = { formula: v.formula, ref: v.ref };
      }
    }

    // Second pass: convert all cells (masters and clones) to individual formulas
    for (let r = startRow; r <= endRow; r++) {
      const cellRef = `${col}${r}`;
      const cell = sheet.getCell(cellRef);
      const v = cell.value as any;

      if (v && typeof v === 'object') {
        if (v.formula && v.ref) {
          // Master cell — convert to standalone formula (drop the ref/shareType)
          cell.value = { formula: v.formula } as ExcelJS.CellFormulaValue;
        } else if (v.sharedFormula) {
          // Clone cell — derive the formula from the master by row offset
          const masterRef = v.sharedFormula; // e.g., "J11"
          const masterCol = masterRef.replace(/\d+/g, '');
          const masterRow = parseInt(masterRef.replace(/\D+/g, ''), 10);
          const masterInfo = masters[masterRef];

          if (masterInfo) {
            // Adjust the master formula for this row's offset
            const rowOffset = r - masterRow;
            const adjustedFormula = adjustFormulaForRow(masterInfo.formula, rowOffset);
            cell.value = { formula: adjustedFormula } as ExcelJS.CellFormulaValue;
          }
        }
      }
    }
  }
}

/**
 * Adjust a formula for a row offset.
 * Replaces non-absolute row references (e.g., C11 → C15 for offset 4).
 * Preserves absolute references (e.g., F$7 stays F$7).
 */
export function adjustFormulaForRow(formula: string, rowOffset: number): string {
  if (rowOffset === 0) return formula;

  // Match cell references: column letters followed by optional $ and digits
  return formula.replace(/([A-Z]+)(\$?)(\d+)/g, (match, col, abs, row) => {
    if (abs === '$') {
      // Absolute row reference — don't change
      return match;
    }
    // Relative row reference — adjust
    return `${col}${parseInt(row, 10) + rowOffset}`;
  });
}

/**
 * Force-set a cell value, even if it contains a formula.
 * Used for calculated fields (like depth, diameter) where the estimator
 * manually overrides the formula with a known value.
 *
 * IMPORTANT: breakSharedFormulas() must be called first on the relevant columns
 * to avoid corrupting ExcelJS shared formula chains.
 */
function forceSetCellValue(
  sheet: ExcelJS.Worksheet,
  cellRef: string,
  value: string | number | undefined
) {
  if (value === undefined || value === null || value === '') return;
  try {
    const cell = sheet.getCell(cellRef);
    // Overwrite regardless of whether it's a formula or plain value.
    // Safe because breakSharedFormulas already converted shared formulas to standalone.
    cell.value = value;
  } catch {
    // Silently skip if we can't write
  }
}


