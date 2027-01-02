import ExcelJS from 'exceljs';
import path from 'path';
import { ExtractionResult, GlobalParams, WithheldItem, WorkbookTotals } from './types';
import { DEFAULT_PARAMS, TEMPLATE_LAYOUT, RowBlock, blockCapacity } from './constants';
import { standardFeeKind } from './costing-rules';
import { classifySystems, groupBySystem, SystemClassification } from './system-classification';
import { endpointTokens } from './run-depth';
import { chamberPriceFlags, isManholeProxyChamber } from './chamber-ogs';
import { recalculateWorkbook, translateFormula } from './formula-evaluator';

import fs from 'fs';

let TEMPLATES_DIR = path.resolve(__dirname, '../../../empty_templates');
if (!fs.existsSync(TEMPLATES_DIR)) {
  TEMPLATES_DIR = path.join(process.cwd(), '..', 'empty_templates');
  if (!fs.existsSync(TEMPLATES_DIR)) {
    TEMPLATES_DIR = path.join(process.cwd(), 'empty_templates');
  }
}

/**
 * PR94 manhole/section error cascade. Baseline (46 dev jobs): 18 jobs
 * flagged incompleteSections — but only 8 had a real SUMMARY #N/A
 * (one shallow/zero-depth manhole row poisoning MANHOLES totals);
 * the other 10 were zero-total sections misread as missing (below),
 * and every delivered workbook carried 43–182 error cached values
 * (blank sewer-row pipe-price lookups + manhole price-table #N/A
 * sentinels). The fix is layered, in populateTemplate order:
 *   1. Input flooring/clamping at fill time (this file): a written
 *      row either prices, or is explicit blank-price with a reason
 *      recorded here — never an error that cascades into totals.
 *   2. Template sentinel repair + IFERROR isolation of data/total
 *      formulas, so section totals sum priced rows only even if an
 *      unforeseen input still misses a lookup.
 *   3. Evaluator caches 0 (never an error value) and records every
 *      error/IFERROR catch; written-row catches flag PARTIAL loudly
 *      in warnings, the AUDIT sheet, and totals.incompleteSections.
 */
export interface PricingAdjustments {
  /** Written rows deliberately left unpriced (or partly unpriced). */
  blankPrice: { section: string; label: string; reason: string }[];
  /** Inputs floored/clamped to a template lookup minimum to price. */
  floored: string[];
  /** Written-row formula errors isolated to 0 by IFERROR/evaluator. */
  errorIsolated: { section: string; label: string; cells: string[] }[];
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
    const v = summary.getCell(row, col).value as
      | { formula?: string; result?: unknown }
      | number
      | null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
    if (!v || typeof v !== 'object') return undefined;
    if (typeof v.result === 'number') return Number.isFinite(v.result) ? v.result : undefined;
    // PR94: ExcelJS drops a cached result of 0 (falsy) from the cell
    // model, so a legitimately zero section — an unused LONG sheet
    // (SEWER (4) / MANHOLES (3) / WATERMAIN (2)) or an empty SHORT
    // section — read back as "missing" and flagged incomplete. That
    // false PARTIAL hit all 10 LONG baseline jobs and 5 SHORT ones.
    // A formula cell with no result and no error object is a zero;
    // only an explicit error result (or a blank cell) is incomplete.
    if (v.result === undefined && typeof v.formula === 'string') return 0;
    return undefined;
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

  const adjustments: PricingAdjustments = { blankPrice: [], floored: [], errorIsolated: [] };
  fillManholes(workbook, extraction, params, layout, classification, adjustments);
  fillSewers(workbook, extraction, params, layout, classification, adjustments);
  fillWatermain(workbook, extraction, params, layout, adjustments);

  // PR94 layers 2–3: repair the manhole price-table #N/A sentinels,
  // isolate data/total formulas with IFERROR(...,0) so one bad row
  // can never poison a section total, then recalculate. The
  // evaluator caches 0 for any residual error and records every
  // error/IFERROR catch; written-row catches are classified below
  // and flagged PARTIAL — isolation is never silent.
  repairLookupSentinels(workbook, adjustments);
  isolateFormulaErrors(workbook);

  // PR74 money fix 1: write TRUE cached values. fullCalcOnLoad alone
  // left preview/Google/LibreOffice-default views showing the
  // template's stale cache ($18,150 summary on Keele, PR73). Evaluate
  // every formula server-side and store {formula, result}; the
  // formula stays live for Excel edits. Evaluator errors are loud.
  const recalc = recalculateWorkbook(workbook);
  const loudCells = classifyErrorCells(workbook, [...recalc.errorCells, ...recalc.iferrorCells], adjustments);
  const summaryErrors = loudCells.filter((c) => c.startsWith('SUMMARY'));
  if (summaryErrors.length > 0) {
    extraction.warnings.push(
      `Pricing check: summary total evaluates to an Excel error (${summaryErrors.join(', ')}) — ` +
      'the headline total is PARTIAL (priced rows only) until the error rows are fixed.',
    );
  }
  if (adjustments.errorIsolated.length > 0) {
    extraction.warnings.push(
      `Pricing check: ${adjustments.errorIsolated.length} written row(s) evaluated to an Excel error and were isolated to $0 so section totals sum priced rows only — ` +
      `${adjustments.errorIsolated.map((r) => `${r.section} "${r.label}" (${r.cells.join(', ')})`).join('; ')}. Price those rows by hand.`,
    );
  }

  addAuditSheet(workbook, extraction, { unspecifiedStructures, unspecifiedRuns }, adjustments);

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
      } else {
        // PR94: PARTIAL means the section total sums priced rows only —
        // blank-price rows, error-isolated rows, or an errored SUMMARY
        // section. A zero-total section is complete, not partial.
        const partial = new Set(report.totals.incompleteSections ?? []);
        for (const b of adjustments.blankPrice) partial.add(b.section);
        for (const r of adjustments.errorIsolated) partial.add(r.section);
        report.totals.blankPriceCount = adjustments.blankPrice.length;
        if (partial.size) report.totals.incompleteSections = [...partial];
        else delete report.totals.incompleteSections;
        if (partial.size) {
          extraction.warnings.push(`Pricing check: ${[...partial].join(', ')} section total is PARTIAL — priced rows only; blank-price/error-isolated rows are excluded (see AUDIT PRICING CHECK).`);
        }
      }
    }
  }

  // Write to buffer
  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

/**
 * PR94 layer 2a: repair the template lookup tables' error sentinels.
 * The manhole precast table carries literal #N/A cells at each
 * diameter band's shallow edge (LONG D70/F70/D95/F93, SHORT D95/F93)
 * and =NA() guards at the end of the pipe→diameter HLOOKUP tables
 * (F66/L66). Fill-time flooring keeps written rows out of the
 * sentinel bands; replacing each sentinel with the next row's
 * (minimum-depth) price makes the table itself clamp instead of
 * error if the estimator later edits a depth into the band, and the
 * NA() guard becomes 0 = "no standard barrel" = blank-price row.
 * Any other literal error cell in the workbook is zeroed and
 * recorded as error-isolated — no error values are delivered.
 */
function repairLookupSentinels(workbook: ExcelJS.Workbook, adjustments: PricingAdjustments): void {
  let repaired = 0;
  workbook.eachSheet((ws) => {
    if (ws.name.startsWith('MANHOLES')) {
      for (const ref of ['F66', 'L66']) {
        const cell = ws.getCell(ref);
        const v = cell.value as { formula?: string } | null;
        if (v && typeof v === 'object' && v.formula === 'NA()') {
          cell.value = 0;
          repaired++;
        }
      }
    }
    ws.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const v = cell.value as { error?: string } | null;
        if (!v || typeof v !== 'object' || typeof v.error !== 'string') return;
        // Precast-table sentinel: clamp to the next row's price in the
        // same column (the band's minimum-depth price).
        const below = ws.getCell(Number(cell.row) + 1, Number(cell.col)).value;
        cell.value = typeof below === 'number' ? below : 0;
        repaired++;
      });
    });
  });
  if (repaired > 0) {
    adjustments.floored.push(
      `Template lookup tables: ${repaired} #N/A sentinel cell(s) replaced with the minimum-depth price / blank-price guard so a shallow or oversize row clamps instead of erroring the section total (PR94).`
    );
  }
}

/**
 * PR94 layer 2b: IFERROR isolation. Wrap every formula in the data,
 * totals, and SUMMARY areas as IFERROR(formula,0) so a single row
 * whose inputs still miss a lookup (blank sewer-row pipe price,
 * unforeseen variant, estimator edit) contributes $0 to its section
 * total instead of poisoning it — totals sum priced rows only.
 * Lookup-table areas (MANHOLES rows>=63, SEWERS rows>=73) and header
 * parameter rows are left untouched. Shared-formula clones are
 * materialized first (translated from their master) so each cell
 * carries its own wrapped formula. Catches are recorded by the
 * evaluator and classified in classifyErrorCells — never silent.
 */
function isolateFormulaErrors(workbook: ExcelJS.Workbook): void {
  const wrapRange = (name: string): [number, number] | null => {
    if (name.startsWith('MANHOLES')) return [11, 62];
    if (name.startsWith('SEWERS')) return [14, 72];
    if (name.startsWith('WATERMAIN')) return [13, 90];
    if (name.startsWith('SUMMARY')) return [1, 40];
    return null;
  };
  workbook.eachSheet((ws) => {
    const range = wrapRange(ws.name);
    if (!range) return;
    const [firstRow, lastRow] = range;
    // Materialize shared-formula clones before wrapping.
    const masters = new Map<string, string>();
    ws.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const v = cell.value as { formula?: string; ref?: string } | null;
        if (v && typeof v === 'object' && typeof v.formula === 'string' && v.ref) {
          masters.set(cell.address, v.formula);
        }
      });
    });
    ws.eachRow({ includeEmpty: false }, (row) => {
      if (Number(row.number) < firstRow || Number(row.number) > lastRow) return;
      row.eachCell({ includeEmpty: false }, (cell) => {
        const v = cell.value as { formula?: string; sharedFormula?: string } | null;
        if (!v || typeof v !== 'object') return;
        let formula: string | null = null;
        if (typeof v.formula === 'string') formula = v.formula;
        else if (typeof v.sharedFormula === 'string') {
          const master = masters.get(v.sharedFormula);
          const m = /^([A-Z]+)(\d+)$/.exec(v.sharedFormula);
          if (master && m) {
            const colOf = (addr: string) => addr.replace(/\d+/g, '');
            const colNum = (col: string) => [...col].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0);
            formula = translateFormula(
              master,
              Number(cell.row) - parseInt(m[2], 10),
              colNum(colOf(cell.address)) - colNum(m[1])
            );
          }
        }
        if (formula && !formula.startsWith('IFERROR(')) {
          cell.value = { formula: `IFERROR(${formula},0)` } as ExcelJS.CellFormulaValue;
        }
      });
    });
  });
}

/**
 * PR94 layer 3: classify evaluator error / IFERROR-catch cells.
 * Blank, heading, and fee rows legitimately miss lookups (baseline:
 * 2,197 blank sewer-row pipe-price #N/A cells) — those are benign
 * and already contribute $0. A catch on a written row, a totals row,
 * or SUMMARY is loud: recorded in adjustments.errorIsolated (which
 * flags the section PARTIAL) and returned for the warning text.
 */
function classifyErrorCells(
  workbook: ExcelJS.Workbook,
  cells: string[],
  adjustments: PricingAdjustments
): string[] {
  const loud: string[] = [];
  const byRow = new Map<string, { section: string; label: string; cells: string[] }>();
  const numVal = (ws: ExcelJS.Worksheet, ref: string): number => {
    const v = ws.getCell(ref).value as { result?: unknown } | number | null;
    const n = typeof v === 'number' ? v : v && typeof v === 'object' ? v.result : undefined;
    return typeof n === 'number' && Number.isFinite(n) ? n : 0;
  };
  const labelOf = (ws: ExcelJS.Worksheet, row: number): string =>
    String(ws.getCell(`B${row}`).value ?? '').trim();
  for (const entry of cells) {
    const m = /^(.+)!([A-Z]+)(\d+) \(/.exec(entry);
    if (!m) continue;
    const [, sheetName, , rowText] = m;
    const row = parseInt(rowText, 10);
    const ws = workbook.getWorksheet(sheetName);
    if (!ws) continue;
    let section: string | null = null;
    let label = '';
    let benign = false;
    if (sheetName.startsWith('MANHOLES')) {
      section = 'MANHOLES';
      label = labelOf(ws, row);
      benign = row >= 11 && row <= 46 && (!label || label === 'SANITARY' || label === 'UNSPECIFIED');
      if (row >= 53 && row <= 56) benign = numVal(ws, `C${row}`) === 0;
    } else if (sheetName.startsWith('SEWERS')) {
      section = 'SEWER';
      label = labelOf(ws, row);
      // Blank/heading/fee rows carry no length — their pipe-price
      // lookup miss contributes $0 and is not a pricing loss.
      benign = row >= 14 && row <= 54 && numVal(ws, `C${row}`) === 0;
    } else if (sheetName.startsWith('WATERMAIN')) {
      section = 'WATERMAIN';
      label = labelOf(ws, row);
      benign =
        (row >= 13 && row <= 19 && numVal(ws, `C${row}`) === 0 && numVal(ws, `D${row}`) === 0) ||
        (row >= 24 && row <= 60 && !label);
    } else if (sheetName.startsWith('SUMMARY')) {
      const labelCol = String(ws.getCell(`C${row}`).value ?? '').trim() || String(ws.getCell(`D${row}`).value ?? '').trim();
      label = labelCol;
      benign = labelCol === '%';
      section = /^(SEWER|MANHOLES|WATERMAIN)\b/.exec(labelCol.toUpperCase())?.[1] ?? null;
    }
    if (benign) continue;
    loud.push(entry);
    if (section) {
      const key = `${section}|${sheetName}|${row}`;
      const rec = byRow.get(key) ?? { section, label: label || `${sheetName} row ${row}`, cells: [] };
      rec.cells.push(entry);
      byRow.set(key, rec);
    }
  }
  adjustments.errorIsolated.push(...byRow.values());
  return loud;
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
  separation?: { unspecifiedStructures: number; unspecifiedRuns: number },
  adjustments?: PricingAdjustments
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
    // PR94: blank-price rows recorded at fill time (chamber/OGS, no-depth
    // structures, blank-length runs, …), grouped by section + reason.
    // Section totals sum priced rows only; these rows are excluded and
    // the section is flagged PARTIAL in the headline totals.
    const blankGroups = new Map<string, string[]>();
    for (const b of adjustments?.blankPrice ?? []) {
      const key = `${b.section}: ${b.reason}`;
      blankGroups.set(key, [...(blankGroups.get(key) ?? []), b.label]);
    }
    for (const [key, labels] of blankGroups) {
      unpriced.push(`${key} — ${labels.length} row(s) blank-price, excluded from the section total: ${labels.join(', ')}`);
    }
    for (const r of adjustments?.errorIsolated ?? []) {
      unpriced.push(`${r.section}: "${r.label}" evaluated to an Excel error (${r.cells.join(', ')}) — isolated to $0, excluded from the section total; price it by hand`);
    }
    const proxyRows = extraction.manholes.filter((m) => isManholeProxyChamber(m.description));
    if (proxyRows.length > 0) unpriced.push(`MANHOLES extras: ${proxyRows.length} row(s) priced as regular manholes (MANHOLE-PROXY — confirm supplier price): ${proxyRows.map((m) => m.description).join(', ')}`);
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
    // PR94: inputs floored/clamped to a template lookup minimum so the
    // row prices instead of erroring the section (per-row warnings were
    // also pushed at fill time).
    for (const f of adjustments?.floored ?? []) {
      ws.getCell(`A${row++}`).value = `⚠ PRICING FLOOR — ${f}`;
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

/** PR94: minimum M (= depth - frameCover + 0.3*pipeOut/1000 + 0.3) per
 *  manhole diameter before the precast VLOOKUP key (diameter+M) clears
 *  the table's literal #N/A sentinel row at each band's shallow edge.
 *  Read off both templates' lookup tables (SHORT C69:F117, LONG
 *  C70:F118): 1200 band keys 1200(#N/A LONG)/1201…, 1500 band
 *  1500(#N/A)/1501.33…, 1800 band 1800(#N/A LONG)/1801.67…, 2400
 *  band 2400(#N/A)/2402…. */
const MH_MIN_M: Record<number, number> = { 1200: 1.0, 1500: 1.33, 1800: 1.67, 2400: 2.0 };

/** Template L-column HLOOKUP (pipe-out F + type G) as a value, for
 *  legacy rows with no costing diameter: G=1 straight table
 *  B65:F66, otherwise angled table H65:L66. The last column of each
 *  table is an =NA() guard (pipe too large for a standard barrel) —
 *  that is a blank-price row here, never a cascade. */
function mhDiameterFromPipe(pipeOut: number | null | undefined, structureType: string | null | undefined): number | null {
  if (!pipeOut || pipeOut <= 0) return null;
  const table: [number, number | null][] = String(structureType) === '1'
    ? [[50, 1200], [601, 1500], [826, 1800], [1051, 2400], [1501, null]]
    : [[50, 1200], [451, 1500], [601, 1800], [826, 2400], [1051, null]];
  let dia: number | null = null;
  for (const [key, value] of table) if (pipeOut >= key) dia = value;
  return dia;
}

function fillManholes(
  workbook: ExcelJS.Workbook,
  extraction: ExtractionResult,
  params: GlobalParams,
  layout: Layout,
  classification: SystemClassification,
  adjustments: PricingAdjustments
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
    adjustments.blankPrice.push({ section: 'MANHOLES', label: `${plan.droppedItems} structure(s) over template capacity`, reason: 'not written to the workbook (template full)' });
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
    setCellValue(sheet, `E${row}`, mh.highInvert || undefined);
    setCellValue(sheet, `F${row}`, mh.pipeOutDiameter || undefined);
    if (mh.structureType !== 'CHAMBER' && mh.structureType !== 'OGS') setCellValue(sheet, `G${row}`, mh.structureType ?? undefined);
    if (mh.addMaterials) setCellValue(sheet, `H${row}`, mh.addMaterials);
    if (mh.addLE) setCellValue(sheet, `I${row}`, mh.addLE);
    if (mh.drop != null) forceSetCellValue(sheet, `K${row}`, mh.drop);

    // PR94 cascade root: the precast price is VLOOKUP(L+M, table) where
    // L = diameter and M = depth - frameCover + 0.3*pipeOut/1000 + 0.3.
    // The table encodes diameter+depth in one key (1200+depth,
    // 1500+depth, …) with literal #N/A sentinel rows at the shallow
    // edge of each diameter band: 1200mm needs M>=1.0 (LONG), 1500mm
    // M>=1.33, 1800mm M>=1.67 (LONG), 2400mm M>=2.0. A row inside a
    // sentinel band (baseline: 24 rows in 8 jobs — 2400mm @1.89m,
    // 1500mm @1.0–1.3m, 1200mm @0–0.95m) errored N/Q/T/U/V, the
    // MANHOLE TOTALS, and the whole SUMMARY. Worse, a no-depth row
    // still priced in SHORT (template L HLOOKUPs a diameter from the
    // pipe-out size in F, sentinel value ~$3.9k phantom) and errored
    // in LONG. Every written row now either prices or is explicit
    // blank-price (L forced 0, which zeroes N/P/T/U/V cleanly):
    // Chamber by type OR by description (CULTEC/JELLYFISH/OGS/…): a
    // description-chamber the extractor did not type must not silently
    // price as a regular manhole (blankPriceCount already claimed it
    // unpriced). JF/valve/BFP proxy rows price as manholes, flagged.
    const isChamber = ((mh.structureType === 'CHAMBER' || mh.structureType === 'OGS')
      || chamberPriceFlags([mh.description]).blank.length > 0)
      && !isManholeProxyChamber(mh.description);
    const pairDepth = hasPair ? Math.round((top! - low!) * 100) / 100 : null;
    let depth = mh.depth != null && mh.depth > 0 ? mh.depth : pairDepth;
    if (isChamber) {
      forceSetCellValue(sheet, `L${row}`, 0);
      if (depth != null) forceSetCellValue(sheet, `J${row}`, depth);
      adjustments.blankPrice.push({ section: 'MANHOLES', label: mh.description, reason: 'chamber/OGS blank-price (supplier price required)' });
      return;
    }
    if (depth == null || depth <= 0) {
      // No depth evidence: blank-price, never a phantom precast price
      // (SHORT) or a section-killing #N/A (LONG) via the F→L HLOOKUP.
      forceSetCellValue(sheet, `L${row}`, 0);
      adjustments.blankPrice.push({ section: 'MANHOLES', label: mh.description, reason: 'no depth read — precast not priced' });
      return;
    }
    let diameter = mh.diameter != null && mh.diameter > 0
      ? mh.diameter
      : mhDiameterFromPipe(mh.pipeOutDiameter, mh.structureType);
    if (diameter == null) {
      forceSetCellValue(sheet, `L${row}`, 0);
      forceSetCellValue(sheet, `J${row}`, depth);
      adjustments.blankPrice.push({ section: 'MANHOLES', label: mh.description, reason: 'no structure diameter and pipe-out size outside the template sizing table — precast not priced' });
      return;
    }
    if (diameter < 1200) {
      // 900mm is a real size but the precast table starts at 1200mm;
      // price at the smallest table size and say so (PR89 floor pattern).
      const note = `${mh.description}: ${diameter}mm structure is below the template precast table minimum — priced as 1200mm. Confirm size/pricing.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
      diameter = 1200;
    }
    const minM = MH_MIN_M[diameter];
    const mValue = depth - params.manholes.frameCoverM + 0.3 * (mh.pipeOutDiameter || 0) / 1000 + 0.3;
    if (minM != null && mValue < minM + 0.01) {
      const flooredDepth = Math.ceil((depth + (minM + 0.01 - mValue)) * 100) / 100;
      const note = `${mh.description}: depth ${depth}m at ${diameter}mm is inside the template precast table's #N/A sentinel band (needs M>=${minM}m) — priced at ${flooredDepth}m depth. Confirm shallow-structure pricing.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
      depth = flooredDepth;
    }
    if (diameter > 2400) {
      const note = `${mh.description}: ${diameter}mm structure exceeds the template precast table (max 2400mm band) — precast priced at the table maximum. Confirm supplier pricing.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
    } else if (mValue > 8.67) {
      const note = `${mh.description}: depth ${depth}m exceeds the template precast table's depth range — precast priced at the table maximum depth. Confirm pricing.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
    }
    forceSetCellValue(sheet, `J${row}`, depth);
    forceSetCellValue(sheet, `L${row}`, diameter);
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
    // PR97 CB same-type group overwrite guard: each type owns ONE fixed
    // template row (53-56), so two same-type groups written in sequence
    // would last-win and silently drop quantity. Aggregate by type
    // first — quantities sum (estimator groups of one type are additive
    // splits), wall/depth/grate/addMaterials take the first stated
    // value, with a warning when same-type groups disagree on them.
    const cbByType = new Map<string, (typeof extraction.catchbasins.groups)[number]>();
    for (const g of extraction.catchbasins.groups) {
      const existing = cbByType.get(g.type);
      if (!existing) {
        cbByType.set(g.type, { ...g });
      } else {
        for (const field of ['wallThickness', 'depth', 'grateEach', 'addMaterials'] as const) {
          if (existing[field] && g[field] && existing[field] !== g[field]) {
            extraction.warnings.push(
              `Catchbasin groups of type ${g.type} disagree on ${field} (${existing[field]} vs ${g[field]}); ` +
              `quantities were summed into the single template row and the first value kept (PR97). Verify.`
            );
          }
          existing[field] = existing[field] || g[field];
        }
        existing.quantity = (existing.quantity || 0) + (g.quantity || 0);
      }
    }
    cbByType.forEach(g => {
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
  classification: SystemClassification,
  adjustments: PricingAdjustments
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
    adjustments.blankPrice.push({ section: 'SEWER', label: `${plan.droppedItems} sewer row(s) over template capacity`, reason: 'not written to the workbook (template full)' });
  }
  writePlanHeadings(layout.sewers, plan);
  plan.cells.forEach((cell) => {
    const sw = cell.item;
    if (!sw) return; // heading row — written by writePlanHeadings
    const { sheet, row } = cell;

    setCellValue(sheet, `B${row}`, sw.runLabel);
    // PR94: every written run prices or is explicit blank-price. The
    // pipe-price lookup (col T) misses — and cascades through
    // U/X/AB/Z into the section total — when diameter/typeClass are
    // blank or outside the tables (PVC table starts at 100mm, concrete
    // at ~151mm key); the dig-rate lookup (col Q) misses below 1.0m
    // depth or with no depth; an ocSc outside {1.1,1.2,2.1,2.2} zeroes
    // the production rate and #DIV/0!s labour. Floor/default what has
    // a convention, blank-price the rest, and say so per row.
    const length = sw.length != null && sw.length > 0 ? sw.length : null;
    if (length != null) setCellValue(sheet, `C${row}`, length);
    else if (!sw.isLineItem) {
      adjustments.blankPrice.push({ section: 'SEWER', label: sw.runLabel, reason: 'no length read — run not priced' });
    }
    let diameter = sw.pipeDiameter != null && sw.pipeDiameter > 0 ? sw.pipeDiameter : null;
    if (length != null && diameter == null) {
      adjustments.blankPrice.push({ section: 'SEWER', label: sw.runLabel, reason: 'no pipe diameter read — pipe material not priced (trench/labour only)' });
    }
    if (diameter != null && diameter < 100) {
      const note = `${sw.runLabel}: ${diameter}mm pipe is below the template pipe-price table minimum — priced as 100mm. Confirm size/pricing.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
      diameter = 100;
    }
    if (diameter != null) setCellValue(sheet, `D${row}`, diameter);
    let typeClass = sw.typeClass != null && sw.typeClass >= 1 && sw.typeClass < 3 ? sw.typeClass : null;
    if (length != null && diameter != null && diameter < 161 && typeClass == null) {
      // Only where the col-T lookup would actually miss: with no class
      // the template reads the concrete table at diameter-10, whose
      // first key is 151 — larger diameters already price that way
      // (costing withholds the class question for them; A/B showed
      // forcing a class there repriced 900–1800mm runs by tens of $k).
      // Costing derives the census class for table diameters; this is
      // the legacy backstop so small-diameter rows can price at all.
      typeClass = 2.35;
      const note = `${sw.runLabel}: pipe class factor ${sw.typeClass == null ? 'not read' : `read as ${sw.typeClass} (outside the 1.x/2.x class range)`} — priced at class ${typeClass} by diameter convention. Confirm the class.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
    }
    if (typeClass != null) setCellValue(sheet, `E${row}`, typeClass);
    // PR72: column F is V/|| (open-cut/backfill factor, SME 1.1 native),
    // NOT pipe slope — writing slope here zeroed trench/labour formulas.
    const ocSc = sw.ocSc != null && [1.1, 1.2, 2.1, 2.2].includes(sw.ocSc) ? sw.ocSc : 1.1;
    if (sw.ocSc != null && ocSc !== sw.ocSc) {
      const note = `${sw.runLabel}: V/|| factor ${sw.ocSc} is not a template value (1.1/1.2/2.1/2.2) — priced at 1.1 native backfill. Confirm.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
    }
    forceSetCellValue(sheet, `F${row}`, ocSc);
    // PR89: template labour HLOOKUP table starts at depth 1.0m; a derived
    // depth below that (PR85 endpoint-mean, e.g. 0.7/0.9 on Keele) returns
    // #N/A and poisons the whole SUMMARY. Floor the written depth at the
    // lookup minimum and say so — pricing at 1.0m beats an error total.
    // PR94: no depth at all on a priced run gets the costing 1.5m
    // convention default instead of the same #N/A.
    if (sw.depth != null && sw.depth > 0 && sw.depth < 1) {
      const note = `${sw.runLabel}: derived depth ${sw.depth}m is below the template pricing floor — priced at 1.0m depth. Confirm shallow-run pricing.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
      forceSetCellValue(sheet, `G${row}`, 1);
    } else if (length != null && !(sw.depth != null && sw.depth > 0)) {
      const note = `${sw.runLabel}: no depth read — priced at the 1.5m convention default depth. Confirm depth.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
      forceSetCellValue(sheet, `G${row}`, 1.5);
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
  layout: Layout,
  adjustments: PricingAdjustments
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

  // PR98 TESTING gate: the template pre-fills TESTING qty 1 x $6,500
  // on every job. Corpus: WM length >0 => TESTING charged 85/85;
  // no WM => 88/98 none. Zero it when no watermain run was captured
  // (loudly — a capture-empty job may still have WM in scope).
  if (extraction.watermain.length === 0) {
    let zeroed = false;
    workbook.eachSheet((ws) => {
      if (!ws.name.startsWith('WATERMAIN')) return;
      ws.eachRow({ includeEmpty: false }, (row) => {
        if (String(row.getCell(2).value ?? '').trim().toUpperCase() === 'TESTING') {
          if (row.getCell(3).value !== 0) zeroed = true;
          forceSetCellValue(ws, `C${row.number}`, 0);
        }
      });
    });
    if (zeroed) {
      extraction.warnings.push(
        'No watermain captured — TESTING zeroed (template pre-fill $6,500 removed; testing is charged only when watermain is in scope). Confirm scope.'
      );
    }
  }

  // Runs: SHORT 13..18, LONG 14..19 (per TEMPLATE_LAYOUT).
  warnOverflow(extraction, 'watermain runs', extraction.watermain.length, blockCapacity(layout.watermainRuns));
  if (extraction.watermain.length > blockCapacity(layout.watermainRuns)) {
    adjustments.blankPrice.push({ section: 'WATERMAIN', label: `${extraction.watermain.length - blockCapacity(layout.watermainRuns)} watermain run(s) over template capacity`, reason: 'not written to the workbook (template full)' });
  }
  extraction.watermain.forEach((wm, idx) => {
    const slot = slotFor(workbook, layout.watermainRuns, idx);
    if (!slot) return; // over capacity — reported by warnOverflow above
    const { sheet, row } = slot;

    // PR85 census: desired WM pipe rows carry a blank col-B label
    // (26/26 corpus sheets) — length + diameter only. Per-leg rows are
    // NOT fabricated: facts arrive aggregated by diameter (reconcile),
    // so legs cannot be recovered here without aggregation loss.
    if (typeof sheet.getCell(`B${row}`).value === 'string') sheet.getCell(`B${row}`).value = null;
    // PR94: a written WM row prices or is explicit blank-price. Blank
    // length already blank-prices cleanly (every money formula scales
    // by C) but must flag the section PARTIAL; a diameter outside the
    // C900 price table (col E prices only 100/150/200/250/300 exact —
    // baseline 50/63/400mm rows) silently zeroed pipe material while
    // trench/labour priced. An ocSc outside {1.1,1.2,2.1,2.2} or a
    // non-positive cover distorts trench/labour — default + say so.
    const length = wm.length != null && wm.length > 0 ? wm.length : null;
    if (length != null) setCellValue(sheet, `C${row}`, length);
    else adjustments.blankPrice.push({ section: 'WATERMAIN', label: wm.sizeAndType, reason: 'blank length — run not priced' });
    if (wm.pipeDiameter) setCellValue(sheet, `D${row}`, wm.pipeDiameter);
    if (length != null && ![100, 150, 200, 250, 300].includes(wm.pipeDiameter)) {
      adjustments.blankPrice.push({ section: 'WATERMAIN', label: wm.sizeAndType, reason: `${wm.pipeDiameter}mm is outside the template C900 pipe-price table (100–300mm) — pipe material not priced (trench/labour only)` });
    }
    const ocSc = wm.ocSc != null && [1.1, 1.2, 2.1, 2.2].includes(wm.ocSc) ? wm.ocSc : 1.1;
    if (wm.ocSc != null && ocSc !== wm.ocSc) {
      const note = `${wm.sizeAndType}: V/|| factor ${wm.ocSc} is not a template value (1.1/1.2/2.1/2.2) — priced at 1.1. Confirm.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
    }
    setCellValue(sheet, `F${row}`, ocSc);
    if (wm.addMaterials) setCellValue(sheet, `G${row}`, wm.addMaterials);
    if (wm.addLE) setCellValue(sheet, `H${row}`, wm.addLE);
    if (wm.avgCover != null && wm.avgCover > 0) forceSetCellValue(sheet, `J${row}`, wm.avgCover);
    else if (wm.avgCover != null) {
      const note = `${wm.sizeAndType}: average cover ${wm.avgCover}m cannot price — template default cover kept. Confirm cover.`;
      extraction.warnings.push(note);
      adjustments.floored.push(note);
    }
  });

  // Specials: SHORT 24..53, LONG 25..54 — stops before the pre-filled "One Locks" rows.
  const sp = layout.watermainSpecials;
  const spSheet = workbook.getWorksheet(sp.sheet);
  const spCapacity = sp.lastRow - sp.firstRow + 1;
  warnOverflow(extraction, 'watermain specials', extraction.watermainSpecials.length, spCapacity);
  if (extraction.watermainSpecials.length > spCapacity) {
    adjustments.blankPrice.push({ section: 'WATERMAIN', label: `${extraction.watermainSpecials.length - spCapacity} watermain special(s) over template capacity`, reason: 'not written to the workbook (template full)' });
  }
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
      // PR95 exact-formula: hydrants/risers have template side tables (HYDRANTS
      // qty col O, RISERS by diameter col O) with real unit prices
      // (~$6.7k/hydrant set, ~$2.8k/riser). Before PR95 they wrote
      // as specials rows at anode+thrust only (~$225) — hydrants
      // priced $0 in the baseline audit. Route qty to the side
      // table; never both (no double count).
      if (/HYDRANT/i.test(special.specialName) && !/LEAD/i.test(special.specialName)) {
        for (let r = sp.firstRow; r <= sp.lastRow + 16; r++) {
          if (String(spSheet.getCell(`N${r}`).value ?? '').trim().toUpperCase() === 'HYDRANTS') {
            const cell = spSheet.getCell(`O${r + 1}`);
            const existing = typeof cell.value === 'number' ? cell.value : 0;
            cell.value = existing + special.quantity;
            return false;
          }
        }
      }
      const riserM = /^(\d+)\s*(?:mm)?\s*RISER$/i.exec(special.specialName.trim());
      if (riserM) {
        let inRisers = false;
        for (let r = sp.firstRow; r <= sp.lastRow + 16; r++) {
          const n = String(spSheet.getCell(`N${r}`).value ?? '').trim().toUpperCase();
          if (n === 'RISERS') { inRisers = true; continue; }
          if (inRisers && n === `${riserM[1]}MM`) {
            const cell = spSheet.getCell(`O${r}`);
            const existing = typeof cell.value === 'number' ? cell.value : 0;
            cell.value = existing + special.quantity;
            return false;
          }
          if (inRisers && n.startsWith('TTL')) break;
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
      if (!(special.quantity > 0)) {
        adjustments.blankPrice.push({ section: 'WATERMAIN', label: special.specialName, reason: 'no quantity read — special not priced' });
      } else if (!special.costEach && !/^TRACER$/i.test(special.specialName)) {
        // PR96 (audit classes 8/12) + PR98 silent-underprice flag: a
        // captured fitting with no unit cost writes at anode+thrust
        // only (~$225; +$3,000 labour for T.S./chamber-class) — a
        // partial price, silent because anodeCost is non-zero. Flag
        // blank-price/PARTIAL by name; unit price is SME-gated
        // (tapping sleeves especially). TRACER exempt: template row
        // prices it.
        adjustments.blankPrice.push({ section: 'WATERMAIN', label: special.specialName, reason: 'no fitting unit cost read — priced at anode+thrust only ($225/each' + (special.laborEach ? ` + $${special.laborEach} labour` : '') + '), fitting unit price blank; price by hand' });
      }
      setCellValue(spSheet, `B${row}`, special.specialName);
      setCellValue(spSheet, `C${row}`, special.quantity || undefined);
      setCellValue(spSheet, `D${row}`, special.costEach || undefined);
      setCellValue(spSheet, `E${row}`, special.thrustBlock);
      setCellValue(spSheet, `F${row}`, special.anodeCost || undefined);
      setCellValue(spSheet, `G${row}`, special.laborEach || undefined);
    });
  }

  fillValves(workbook, extraction, layout, adjustments);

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
function fillValves(workbook: ExcelJS.Workbook, extraction: ExtractionResult, layout: Layout, adjustments: PricingAdjustments) {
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
      adjustments.blankPrice.push({ section: 'WATERMAIN', label: `Valve ${v.valveSize} x${v.quantity}`, reason: `size not in the template valve table (${known} mm) — not priced` });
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


