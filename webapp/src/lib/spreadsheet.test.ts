import { describe, it, expect } from 'vitest';
import { adjustFormulaForRow } from './spreadsheet';

describe('adjustFormulaForRow', () => {
  it('is a no-op for a zero offset', () => {
    expect(adjustFormulaForRow('C11+F$7', 0)).toBe('C11+F$7');
  });
  it('shifts relative row references by the offset', () => {
    expect(adjustFormulaForRow('C11', 4)).toBe('C15');
    expect(adjustFormulaForRow('SUM(A1:A2)', 1)).toBe('SUM(A2:A3)');
  });
  it('preserves absolute ($) row references', () => {
    expect(adjustFormulaForRow('C11+F$7', 4)).toBe('C15+F$7');
  });
});

// ---------------------------------------------------------------------------
// Template layout + populateTemplate, verified by writing a real workbook from the
// real empty_templates/*.xlsx and reading the cells back.
// ---------------------------------------------------------------------------
import path from 'path';
import ExcelJS from 'exceljs';
import { populateTemplate, parseSizeMm, parseSummaryTotals, type PopulateReport } from './spreadsheet';
import { priceTakeoff } from './costing-rules';
import { TEMPLATE_LAYOUT, DEFAULT_PARAMS, TemplateType } from './constants';
import { ExtractionResult, GlobalParams, TakeoffFacts, StructureFact, SewerFact } from './types';

const TEMPLATES = path.resolve(__dirname, '../../../empty_templates');
const PARAMS = DEFAULT_PARAMS as unknown as GlobalParams;

async function loadTemplate(t: TemplateType): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path.join(TEMPLATES, TEMPLATE_LAYOUT[t].file));
  return wb;
}
function formulaOf(ws: ExcelJS.Worksheet, ref: string): string | undefined {
  const v = ws.getCell(ref).value as { formula?: string; ref?: string } | null;
  return v && typeof v === 'object' ? v.formula : undefined;
}
function sharedRefOf(ws: ExcelJS.Worksheet, ref: string): string | undefined {
  const v = ws.getCell(ref).value as { ref?: string } | null;
  return v && typeof v === 'object' ? v.ref : undefined;
}

describe('TEMPLATE_LAYOUT matches the real templates', () => {
  for (const t of ['SHORT', 'LONG'] as const) {
    const L = TEMPLATE_LAYOUT[t];
    it(`${t}: manhole block is exactly the formula/totals range`, async () => {
      const wb = await loadTemplate(t);
      for (const name of L.manholes.sheets) {
        const ws = wb.getWorksheet(name)!;
        expect(ws, name).toBeTruthy();
        expect(sharedRefOf(ws, `J${L.manholes.firstRow}`)).toBe(`J${L.manholes.firstRow}:J${L.manholes.lastRow}`);
        expect(formulaOf(ws, 'U48')).toBe(`SUM(U${L.manholes.firstRow}:U${L.manholes.lastRow})`);
        expect(String(ws.getCell('A48').value)).toContain('MANHOLE TOTALS');
      }
    });

    it(`${t}: sewer block ends where the quantity total ends`, async () => {
      const wb = await loadTemplate(t);
      for (const name of L.sewers.sheets) {
        const ws = wb.getWorksheet(name)!;
        expect(ws, name).toBeTruthy();
        expect(formulaOf(ws, 'C57')).toBe(`SUM(C${L.sewers.firstRow}:C54)`);
        expect(L.sewers.lastRow).toBeLessThanOrEqual(54);
      }
      const ws = wb.getWorksheet(L.sewers.sheets[0])!;
      if (L.sewerFeeRows) {
        expect(L.sewers.lastRow).toBe(L.sewerFeeRows.VIDEO - 1);
        for (const [kind, row] of Object.entries(L.sewerFeeRows)) {
          expect(String(ws.getCell(`B${row}`).value)).toContain(kind);
        }
      } else {
        expect(L.sewers.lastRow).toBe(54);
        for (let r = 52; r <= 54; r++) expect(ws.getCell(`B${r}`).value).toBeNull();
      }
    });

    it(`${t}: watermain runs / specials / valve table rows`, async () => {
      const wb = await loadTemplate(t);
      const { firstRow, lastRow } = L.watermainRuns;
      for (const name of L.watermainRuns.sheets) {
        const ws = wb.getWorksheet(name)!;
        expect(ws, name).toBeTruthy();
        expect(formulaOf(wb.getWorksheet(name)!, `G${lastRow + 2}`) ?? formulaOf(ws, `P${lastRow + 2}`)).toBeTruthy();
        expect(String(ws.getCell(`A${lastRow + 2}`).value)).toContain('Pipe Totals');
      }
      const w1 = wb.getWorksheet('WATERMAIN (1)')!;
      expect(formulaOf(w1, `G${lastRow + 2}`)).toBe(`SUM(G${firstRow}:G${lastRow})`);
      expect(sharedRefOf(w1, `U${firstRow}`)).toBe(`U${firstRow}:U${lastRow}`);

      const sp = L.watermainSpecials;
      expect(formulaOf(w1, `H${sp.firstRow}`)).toBe(`G${sp.firstRow}*C${sp.firstRow}`);
      expect(w1.getCell(`B${sp.firstRow - 1}`).value).toBeNull(); // gap row, not data
      expect(String(w1.getCell(`B${sp.lastRow + 1}`).value)).toContain('One Locks');

      const vt = L.valveTable;
      expect(parseSizeMm(w1.getCell(`O${vt.firstRow}`).value)).toBe(50);
      expect(parseSizeMm(w1.getCell(`O${vt.lastRow}`).value)).toBe(300);
      expect(String(w1.getCell(`N${vt.lastRow + 1}`).value)).toContain('Totals');
    });
  }
});

const st = (description: string): StructureFact => ({
  description, topElevation: 100, lowInvert: 97, highInvert: null, pipeOutDiameter: 300, structureType: null, depth: null,
});
const run = (i: number): SewerFact => ({
  runLabel: `MH${i}-MH${i + 1}`, isLineItem: false, length: 10, pipeDiameter: 300, typeClass: null, slope: 1, depth: null,
});
function facts(o: Partial<TakeoffFacts>): TakeoffFacts {
  return {
    projectName: 'P', jobNumber: 'J', date: 'D', confidence: 1, warnings: [],
    structures: [], catchbasins: [], sewers: [], watermain: [], watermainSpecials: [], watermainValves: [],
    ...o,
  };
}
async function build(f: TakeoffFacts): Promise<{ ex: ExtractionResult; wb: ExcelJS.Workbook }> {
  const ex = priceTakeoff(f);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await populateTemplate(ex, PARAMS)) as unknown as ArrayBuffer);
  return { ex, wb };
}
const val = (wb: ExcelJS.Workbook, sheet: string, ref: string) => wb.getWorksheet(sheet)!.getCell(ref).value;

describe('populateTemplate — sewer fees (SHORT)', () => {
  it('writes the standard fees into the template fee rows once, at the costing-rules rate', async () => {
    const { ex, wb } = await build(facts({ sewers: [1, 2, 3, 4, 5].map(run) }));
    expect(ex.templateType).toBe('SHORT');
    const labels: string[] = [];
    for (let r = 13; r <= 55; r++) labels.push(String(val(wb, 'SEWERS (1)', `B${r}`) ?? ''));
    expect(labels.filter((l) => l.includes('VIDEO'))).toHaveLength(1);
    expect(labels.filter((l) => l.includes('LAYOUT'))).toHaveLength(1);
    expect(labels.filter((l) => l.includes('AS BUILT'))).toHaveLength(1);
    expect(val(wb, 'SEWERS (1)', 'B19')).toBeNull(); // nothing appended after the 5 runs
    expect(val(wb, 'SEWERS (1)', 'H52')).toBe(50 * 15); // SME $15/m
    expect(val(wb, 'SEWERS (1)', 'H53')).toBe(5000);
    expect(val(wb, 'SEWERS (1)', 'H54')).toBe(5000);
  });

  it('PR98 fee floor: LAYOUT/AS BUILT $5,000 even with no sewers (VIDEO $0)', async () => {
    const { wb } = await build(facts({ structures: [st('MH1')] }));
    expect(val(wb, 'SEWERS (1)', 'H52')).toBe(0);
    expect(val(wb, 'SEWERS (1)', 'H53')).toBe(5000);
    expect(val(wb, 'SEWERS (1)', 'H54')).toBe(5000);
  });
});

describe('populateTemplate — row capacity', () => {
  it('keeps structures inside rows 11..46 and never touches the totals row', async () => {
    const structures = Array.from({ length: 40 }, (_, i) => st(`MH${i + 1}`));
    const { ex, wb } = await build(facts({ structures }));
    expect(ex.templateType).toBe('LONG'); // 40 > SHORT's 36 rows
    expect(val(wb, 'MANHOLES (1)', 'B46')).toBe('MH 36');
    for (const r of [47, 48, 49, 50]) {
      expect(val(wb, 'MANHOLES (1)', `B${r}`)).toBeNull();
      expect(val(wb, 'MANHOLES (1)', `C${r}`)).toBeNull();
    }
    expect(val(wb, 'MANHOLES (2)', 'B11')).toBe('MH 37');
    expect(ex.warnings.join(' ')).not.toMatch(/did not fit/);
  });

  it('warns (never silently drops) when even LONG is full', async () => {
    const structures = Array.from({ length: 110 }, (_, i) => st(`MH${i + 1}`));
    const { ex, wb } = await build(facts({ structures }));
    expect(val(wb, 'MANHOLES (3)', 'B46')).toBe('MH 108');
    expect(ex.warnings.some((w) => /2 of 110 structures did not fit the LONG template/.test(w))).toBe(true);
  });

  it('puts 41 sewer runs per LONG sheet (14..54), never row 55', async () => {
    const { ex, wb } = await build(facts({ sewers: Array.from({ length: 45 }, (_, i) => run(i + 1)) }));
    expect(ex.templateType).toBe('LONG');
    expect(val(wb, 'SEWERS (1)', 'B54')).toBe('MH 41-MH 42');
    expect(val(wb, 'SEWERS (1)', 'B55')).toBeNull();
    expect(val(wb, 'SEWERS (2)', 'B14')).toBe('MH 42-MH 43');
    // LONG has no template fee rows, so ours are appended after the runs,
    // behind the PR85 blank separator row (runs end B17, blank B18).
    expect(val(wb, 'SEWERS (2)', 'B18')).toBeNull();
    expect(String(val(wb, 'SEWERS (2)', 'B19'))).toContain('VIDEO');
  });

  it('SHORT run rows stop before the template fee rows (38 fits, 39 goes LONG)', async () => {
    const short = await build(facts({ sewers: Array.from({ length: 38 }, (_, i) => run(i + 1)) }));
    expect(short.ex.templateType).toBe('SHORT');
    expect(val(short.wb, 'SEWERS (1)', 'B51')).toBe('MH 38-MH 39');
    expect(String(val(short.wb, 'SEWERS (1)', 'B52'))).toContain('VIDEO');
    const long = await build(facts({ sewers: Array.from({ length: 39 }, (_, i) => run(i + 1)) }));
    expect(long.ex.templateType).toBe('LONG');
  });
});

describe('populateTemplate — watermain', () => {
  const wm = (d: number) => ({ sizeAndType: `${d}mm PVC`, length: 50, pipeDiameter: d, ocSc: 1.1, avgCover: 1.7 });

  it('SHORT: runs from row 13, specials from row 24', async () => {
    const { ex, wb } = await build(facts({ watermain: [wm(200)], watermainSpecials: [{ specialName: 'TEE', quantity: 2 }] }));
    expect(ex.templateType).toBe('SHORT');
    expect(val(wb, 'WATERMAIN (1)', 'B13')).toBeNull(); // PR85: blank col-B pipe label (desired census)
    expect(val(wb, 'WATERMAIN (1)', 'C13')).toBe(50);
    expect(val(wb, 'WATERMAIN (1)', 'D13')).toBe(200);
    expect(val(wb, 'WATERMAIN (1)', 'B24')).toBe('TEE');
  });

  it('LONG: runs from row 14 (row 13 has no formulas), specials from row 25', async () => {
    const { ex, wb } = await build(
      facts({
        sewers: Array.from({ length: 45 }, (_, i) => run(i + 1)),
        watermain: [wm(200), wm(150)],
        watermainSpecials: [{ specialName: 'TEE', quantity: 2 }],
      })
    );
    expect(ex.templateType).toBe('LONG');
    expect(val(wb, 'WATERMAIN (1)', 'B13')).toBeNull();
    expect(val(wb, 'WATERMAIN (1)', 'B14')).toBeNull(); // PR85 blank pipe label
    expect(val(wb, 'WATERMAIN (1)', 'D14')).toBe(200);
    expect(val(wb, 'WATERMAIN (1)', 'C14')).toBe(50);
    expect(val(wb, 'WATERMAIN (1)', 'B24')).toBeNull();
    expect(val(wb, 'WATERMAIN (1)', 'B25')).toBe('TEE');
  });

  it('valves: matched to the fixed size table by size, quantities summed, O never overwritten', async () => {
    const { ex, wb } = await build(
      facts({
        watermainValves: [
          { valveSize: '200mm', quantity: 3 },
          { valveSize: '200mm GV', quantity: 1 },
          { valveSize: '150mm', quantity: 2 },
          { valveSize: '400mm', quantity: 1 },
        ],
      })
    );
    const sheet = 'WATERMAIN (1)';
    const before = await loadTemplate('SHORT');
    for (let r = 24; r <= 29; r++) {
      expect(val(wb, sheet, `O${r}`)).toEqual(before.getWorksheet(sheet)!.getCell(`O${r}`).value);
      expect(val(wb, sheet, `Q${r}`)).toEqual(before.getWorksheet(sheet)!.getCell(`Q${r}`).value);
    }
    expect(val(wb, sheet, 'P27')).toBe(4); // 200mm row, priced at the template's 200mm $/valve
    expect(val(wb, sheet, 'P26')).toBe(2); // 150mm row
    expect(val(wb, sheet, 'P24')).toBeNull(); // 50mm row untouched
    expect(val(wb, sheet, 'T27')).toBeNull(); // PR98 valve labour blank (template $LAB/V)
    expect(ex.warnings.some((w) => /Valve "400mm".*NOT written/.test(w))).toBe(true);
  });

  it('a watermain run with no length is left blank and flagged', async () => {
    const { ex, wb } = await build(facts({ watermain: [{ ...wm(200), length: 0 }] }));
    expect(val(wb, 'WATERMAIN (1)', 'C13')).toBeNull();
    expect(ex.warnings.some((w) => /length not found/.test(w))).toBe(true);
  });
});

describe('populateTemplate — 460 Bayly St E regressions', () => {
  it('writes the discount in each template\'s own convention', async () => {
    // PR74: discount is percent points as written on the desired sheet
    // (Keele F5 = 0.4, LONG formula (100-F5)/100 -> factor 0.996).
    // SHORT precast is *(1-F$5), so SHORT gets 0.004 — same factor.
    const short = await build(facts({ structures: [st('MH 1')] }));
    expect(short.ex.templateType).toBe('SHORT');
    expect(val(short.wb, 'MANHOLES (1)', 'F5')).toBeCloseTo(PARAMS.manholes.discount / 100);
    // SHORT's catchbasin factor no longer reads the fraction as a percent.
    expect(formulaOf(short.wb.getWorksheet('MANHOLES (1)')!, 'L6')).toBe('(1-F5)*I3*I4');

    const long = await build(facts({ structures: Array.from({ length: 40 }, (_, i) => st(`MH ${i + 1}`)) }));
    expect(long.ex.templateType).toBe('LONG');
    expect(val(long.wb, 'MANHOLES (1)', 'F5')).toBeCloseTo(PARAMS.manholes.discount);
  });

  it('never writes half an elevation pair (it makes a negative depth and #N/A totals)', async () => {
    const { ex, wb } = await build(facts({ structures: [
      { ...st('MH 13'), topElevation: null, lowInvert: 85.1 },
      { ...st('MH 2'), topElevation: 89.7, lowInvert: 85.94 },
    ] }));
    expect(val(wb, 'MANHOLES (1)', 'C11')).toBeNull();
    expect(val(wb, 'MANHOLES (1)', 'D11')).toBeNull();
    expect(ex.warnings.some((w) => w.startsWith('MH 13'))).toBe(true);
    expect(val(wb, 'MANHOLES (1)', 'C12')).toBe(89.7);
    expect(val(wb, 'MANHOLES (1)', 'D12')).toBe(85.94);
  });

  it('blank-prices a row with no depth (PR94: L forced 0, no HLOOKUP phantom/#N/A)', async () => {
    const { wb } = await build(facts({ structures: [
      { ...st('HEADWALL 1'), topElevation: null, lowInvert: null },
      ...Array.from({ length: 40 }, (_, i) => st(`MH ${i + 1}`)),
    ] }));
    expect(val(wb, 'MANHOLES (1)', 'B11')).toBe('HEADWALL 1');
    // PR94: diameter forced 0 so the row blank-prices cleanly instead of
    // the template HLOOKUP sizing it from pipe-out (SHORT phantom price,
    // LONG #N/A cascade).
    expect(val(wb, 'MANHOLES (1)', 'L11')).toBe(0);
    expect(val(wb, 'MANHOLES (1)', 'L12')).toBe(1200);
  });

  it('uses the diameter stated on the drawing, and gives a chamber none', async () => {
    const { wb } = await build(facts({ structures: [
      { ...st('MH 100'), diameter: 2400 },
      { ...st('902 HD'), topElevation: null, lowInvert: null, structureType: 'CHAMBER' },
    ] }));
    // PR85 order: extras/chambers block, blank, UNSPECIFIED, then MH 100.
    expect(val(wb, 'MANHOLES (1)', 'B11')).toBe('902 HD');
    expect(val(wb, 'MANHOLES (1)', 'L11')).not.toBe(1200);
    expect(val(wb, 'MANHOLES (1)', 'B12')).toBeNull();
    expect(val(wb, 'MANHOLES (1)', 'B13')).toBe('UNSPECIFIED');
    expect(val(wb, 'MANHOLES (1)', 'B14')).toBe('MH 100');
    expect(val(wb, 'MANHOLES (1)', 'L14')).toBe(2400);
  });
});

describe('populateTemplate — AUDIT sheet (PR 8)', () => {
  it('lists withheld, defaulted and derived values on an AUDIT sheet', async () => {
    const { wb } = await build(facts({
      catchbasins: [{ type: 'SINGLE_CB', quantity: 2, wallThickness: null, depth: null }],
      watermain: [{ sizeAndType: '200mm PVC', length: 40, pipeDiameter: 200, ocSc: null, avgCover: null }],
      withheld: [{ entity: '200mm PVC', field: 'length', kind: 'withheld', question: 'Length not stated?', defaultApplied: null }],
    }));
    const audit = wb.getWorksheet('AUDIT');
    expect(audit, 'AUDIT sheet exists').toBeTruthy();
    const texts: string[] = [];
    audit!.eachRow({ includeEmpty: false }, (r) => r.eachCell({ includeEmpty: false }, (c) => texts.push(String(c.value))));
    const joined = texts.join('\n');
    expect(joined).toContain('WITHHELD — left blank');
    expect(joined).toContain('DEFAULTED — default applied');
    expect(joined).toContain('wallThickness');
    expect(joined).toContain('ocSc');
    expect(joined).toContain('Length not stated?');
  });

  it('still writes an AUDIT sheet for a legacy extraction with no withheld list', async () => {
    const ex = priceTakeoff(facts({}));
    delete ex.withheld; // simulate a pre-PR-8 extraction record
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await populateTemplate(ex, PARAMS)) as unknown as ArrayBuffer);
    const audit = wb.getWorksheet('AUDIT');
    expect(audit).toBeTruthy();
    const texts: string[] = [];
    audit!.eachRow({ includeEmpty: false }, (r) => r.eachCell({ includeEmpty: false }, (c) => texts.push(String(c.value))));
    expect(texts.join('\n')).toContain('predates provenance/withheld recording');
  });

  it('summarizes pipeline diagnostics on the AUDIT sheet when the run recorded them (PR18)', async () => {
    const { wb } = await build(facts({
      structures: [st('MH 1')],
      diagnostics: {
        version: 1, mode: 'hybrid', durationMs: 1000,
        locator: {
          ran: true, rawPicks: [1], unionAdded: [{ page: 3, reason: 'text-yield' }],
          finalPages: [1, 3], tileAllFallback: false,
        },
        pages: [],
        tiles: { planned: 24, rendered: 24, uploaded: 24, transcribed: 16, missingAfterRetry: 8, degenerateDiscarded: 0, blocks: 40 },
        assembly: {
          sources: [{ path: 'transcript', counts: { structures: 1, sewers: 0, watermain: 0, catchbasins: 0 } }],
          final: { structures: 1, sewers: 0, watermain: 0, catchbasins: 0 },
        },
      },
    }));
    const audit = wb.getWorksheet('AUDIT');
    const texts: string[] = [];
    audit!.eachRow({ includeEmpty: false }, (r) => r.eachCell({ includeEmpty: false }, (c) => texts.push(String(c.value))));
    const joined = texts.join('\n');
    expect(joined).toContain('PIPELINE DIAGNOSTICS');
    expect(joined).toContain('Located pages: 1, 3');
    expect(joined).toContain('locator union added p3 (text-yield)');
    expect(joined).toContain('24 planned, 24 rendered, 16 transcribed');
    expect(joined).toContain('8 lost after retry');
    expect(joined).toContain('transcript: 1 structures');
  });

  it('names a model fallback on the AUDIT sheet when the run recorded one (PR34)', async () => {
    const { wb } = await build(facts({
      structures: [st('MH 1')],
      diagnostics: {
        version: 1, mode: 'hybrid', durationMs: 1000,
        locator: {
          ran: true, rawPicks: [1], unionAdded: [],
          finalPages: [1], tileAllFallback: false,
        },
        pages: [],
        tiles: { planned: 24, rendered: 24, uploaded: 24, transcribed: 16, missingAfterRetry: 0, degenerateDiscarded: 0, blocks: 40 },
        assembly: {
          sources: [{ path: 'transcript', counts: { structures: 1, sewers: 0, watermain: 0, catchbasins: 0 } }],
          final: { structures: 1, sewers: 0, watermain: 0, catchbasins: 0 },
        },
        modelFallback: [{ role: 'transcription', from: 'gemini-3.8-flash', to: 'gemini-3.5-flash-lite' }],
      },
    }));
    const audit = wb.getWorksheet('AUDIT');
    const texts: string[] = [];
    audit!.eachRow({ includeEmpty: false }, (r) => r.eachCell({ includeEmpty: false }, (c) => texts.push(String(c.value))));
    const joined = texts.join('\\n');
    expect(joined).toContain('Model fallback:');
    expect(joined).toContain('gemini-3.8-flash');
    expect(joined).toContain('gemini-3.5-flash-lite');
  });

  it('names vision-fallback pages and why on the AUDIT sheet (PR #41 / PR24)', async () => {
    const { wb } = await build(facts({
      structures: [st('MH 1')],
      diagnostics: {
        version: 1, mode: 'hybrid', durationMs: 1000,
        locator: {
          ran: true, rawPicks: [1, 2, 5], unionAdded: [],
          finalPages: [1, 2, 5], tileAllFallback: false,
        },
        pages: [
          { page: 1, route: 'text', textChars: 500, textYield: 6, tilesPlanned: null, tilesRendered: null },
          { page: 2, route: 'vision', textChars: 300, textYield: 0, tilesPlanned: 12, tilesRendered: 12, zeroYieldFallback: true },
          { page: 5, route: 'vision', textChars: 900, textYield: 5, tilesPlanned: 20, tilesRendered: 20, zeroRunYieldFallback: true },
        ],
        tiles: { planned: 32, rendered: 32, uploaded: 32, transcribed: 6, missingAfterRetry: 0, degenerateDiscarded: 0, blocks: 10 },
        assembly: {
          sources: [{ path: 'transcript', counts: { structures: 1, sewers: 1, watermain: 0, catchbasins: 0 } }],
          final: { structures: 1, sewers: 1, watermain: 0, catchbasins: 0 },
        },
      },
    }));
    const audit = wb.getWorksheet('AUDIT');
    const texts: string[] = [];
    audit!.eachRow({ includeEmpty: false }, (r) => r.eachCell({ includeEmpty: false }, (c) => texts.push(String(c.value))));
    const joined = texts.join('\n');
    expect(joined).toContain('Vision fallback:');
    expect(joined).toContain('p2 yielded no entities from the text layer');
    expect(joined).toContain('p5 yielded structures but no pipe runs from the text layer (text+vision)');
  });

  it('says so when nothing was withheld', async () => {
    const { ex } = await build(facts({}));
    ex.withheld = [];
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await populateTemplate(ex, PARAMS)) as unknown as ArrayBuffer);
    const audit = wb.getWorksheet('AUDIT');
    const texts: string[] = [];
    audit!.eachRow({ includeEmpty: false }, (r) => r.eachCell({ includeEmpty: false }, (c) => texts.push(String(c.value))));
    expect(texts.join('\n')).toContain('Nothing withheld');
  });
});

// ---------------------------------------------------------------------------
// Storm/sanitary sections (PR21): the estimator's workbooks keep the systems
// in headed sections — storm first, sanitary second — inside MANHOLES and
// SEWERS. Generation groups the same way; unclassed entities go under
// UNSPECIFIED, never under a guessed system.
// ---------------------------------------------------------------------------
import fs from 'fs';
import os from 'os';
import { readTruthFacts } from './truth-facts';

const dimRun = (runLabel: string, length = 10, pipeDiameter = 300): SewerFact => ({
  runLabel, isLineItem: false, length, pipeDiameter, typeClass: null, slope: 1, depth: null,
});
const colB = (wb: ExcelJS.Workbook, sheet: string, from: number, to: number): (string | null)[] => {
  const out: (string | null)[] = [];
  for (let r = from; r <= to; r++) {
    const v = val(wb, sheet, `B${r}`);
    out.push(v == null ? null : String(v));
  }
  return out;
};
const auditText = (wb: ExcelJS.Workbook): string => {
  const texts: string[] = [];
  wb.getWorksheet('AUDIT')!.eachRow({ includeEmpty: false }, (r) =>
    r.eachCell({ includeEmpty: false }, (c) => texts.push(String(c.value))));
  return texts.join('\n');
};
async function buildToFile(f: TakeoffFacts): Promise<{ ex: ExtractionResult; wb: ExcelJS.Workbook; file: string }> {
  const { ex, wb } = await build(f);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pr21-')), 'gen.xlsx');
  await wb.xlsx.writeFile(file);
  return { ex, wb, file };
}

describe('populateTemplate — storm/sanitary sections', () => {
  it('groups manholes and sewers under STORM / SANITARY / UNSPECIFIED headings (SHORT)', async () => {
    const { ex, wb } = await build(facts({
      structures: [st('STMH 1'), st('SAN MH 1'), st('MH 7')],
      sewers: [dimRun('10m-300mm STM'), dimRun('20m-200mm SAN', 20, 200), dimRun('5m-150mm', 5, 150)],
    }));
    expect(ex.templateType).toBe('SHORT');
    // PR85: no STORM header on MANHOLES; blank separators between blocks.
    expect(colB(wb, 'MANHOLES (1)', 10, 17)).toEqual([
      null, 'STMH 1', null, 'SANITARY', 'SAN MH 1', null, 'UNSPECIFIED', 'MH 7',
    ]);
    expect(colB(wb, 'SEWERS (1)', 13, 20)).toEqual([
      'STORM:', '10m-300mm STM', null, 'SANITARY', '20m-200mm SAN', null, 'UNSPECIFIED', '5m-150mm',
    ]);
  });

  it('flags unclassed entities in the warnings and on the AUDIT sheet — and writes everything', async () => {
    const { ex, wb, file } = await buildToFile(facts({
      structures: [st('STMH 1'), st('SAN MH 1'), st('MH 7')],
      sewers: [dimRun('10m-300mm STM'), dimRun('20m-200mm SAN', 20, 200), dimRun('5m-150mm', 5, 150)],
    }));
    expect(ex.warnings.some((w) => /1 structure\(s\) and 1 sewer run\(s\) could not be classed/.test(w))).toBe(true);
    const audit = auditText(wb);
    expect(audit).toContain('STORM / SANITARY SEPARATION');
    expect(audit).toContain('1 structure(s) and 1 sewer run(s)');
    // Round-trip through the workbook reader: every entity survives, and no
    // heading row parses back as an entity.
    const parsed = await readTruthFacts(file, 'T');
    expect(parsed.structures.map((s) => s.description).sort()).toEqual(['MH 7', 'SAN MH 1', 'STMH 1']);
    // (The SHORT template's fee rows — VIDEO / LAYOUT / AS BUILT — also parse
    // back, as line items, exactly as they did before sections existed.)
    expect(parsed.sewers.filter((s) => !s.isLineItem).map((s) => s.runLabel).sort())
      .toEqual(['10m-300mm STM', '20m-200mm SAN', '5m-150mm']);
    expect(parsed.sewers.map((s) => s.runLabel)).not.toContain('UNSPECIFIED');
    expect(parsed.sewers.map((s) => s.runLabel)).not.toContain('SANITARY');
  });

  it('emits no UNSPECIFIED section and no separation note when everything is classed', async () => {
    const { ex, wb } = await build(facts({
      structures: [st('STMH 1'), st('SAN MH 1')],
      sewers: [dimRun('10m-300mm STM'), dimRun('20m-200mm SAN', 20, 200)],
    }));
    expect(colB(wb, 'MANHOLES (1)', 10, 14)).toEqual([null, 'STMH 1', null, 'SANITARY', 'SAN MH 1']);
    expect(colB(wb, 'SEWERS (1)', 13, 17)).toEqual(['STORM:', '10m-300mm STM', null, 'SANITARY', '20m-200mm SAN']);
    expect(ex.warnings.join(' ')).not.toMatch(/could not be classed/);
    expect(auditText(wb)).not.toContain('STORM / SANITARY SEPARATION');
  });

  it('counts headings in the SHORT fit test: 36 two-system structures go LONG rather than lose a row', async () => {
    const structures = [...Array.from({ length: 35 }, (_, i) => st(`STMH ${i + 1}`)), st('SAN MH 1')];
    const { ex, wb } = await build(facts({ structures }));
    expect(ex.templateType).toBe('LONG'); // 36 items + blank separator + heading > SHORT's 36 rows
    expect(ex.warnings.join(' ')).not.toMatch(/did not fit/);
    expect(val(wb, 'MANHOLES (1)', 'B45')).toBe('STMH 35');
    // Orphan rule: the SANITARY heading would sit alone on sheet 1's last row,
    // so the section starts sheet 2 under its header-row heading instead.
    expect(val(wb, 'MANHOLES (1)', 'B46')).toBeNull();
    expect(val(wb, 'MANHOLES (2)', 'B10')).toBe('SANITARY');
    expect(val(wb, 'MANHOLES (2)', 'B11')).toBe('SAN MH 1');
  });

  it('repeats the heading in the header row when a section continues onto the next sheet (LONG)', async () => {
    const structures = Array.from({ length: 40 }, (_, i) => st(`STMH ${i + 1}`));
    const { wb } = await build(facts({ structures }));
    // PR85: storm block carries no header, even on continuation sheets.
    expect(val(wb, 'MANHOLES (1)', 'B10')).toBeNull();
    expect(val(wb, 'MANHOLES (2)', 'B10')).toBeNull();
    expect(val(wb, 'MANHOLES (2)', 'B11')).toBe('STMH 37');

    const runs = await build(facts({ sewers: Array.from({ length: 45 }, () => dimRun('10m-300mm STM')) }));
    expect(val(runs.wb, 'SEWERS (1)', 'B13')).toBe('STORM:');
    expect(val(runs.wb, 'SEWERS (2)', 'B13')).toBe('STORM:');
    expect(val(runs.wb, 'SEWERS (2)', 'B14')).toBe('10m-300mm STM');
  });

  it('capacity accounting includes heading rows: the overflow warning counts them honestly', async () => {
    // 110 structures, LONG capacity 108 slots. Storm takes 107; the SANITARY
    // heading lands on the last sheet's last row and consumes it, so only 107
    // structures fit and the warning must say exactly that.
    const structures = [
      ...Array.from({ length: 107 }, (_, i) => st(`STMH ${i + 1}`)),
      st('SAN MH 1'), st('SAN MH 2'), st('SAN MH 3'),
    ];
    const { ex, wb } = await build(facts({ structures }));
    expect(val(wb, 'MANHOLES (3)', 'B45')).toBe('STMH 107');
    // PR85 capacity-aware separator is dropped when tight, so the
    // SANITARY heading takes the last slot and its structures are
    // counted as dropped (never silently).
    expect(val(wb, 'MANHOLES (3)', 'B46')).toBe('SANITARY');
    expect(ex.warnings.some((w) => /3 of 110 structures did not fit the LONG template \(max 107\)/.test(w))).toBe(true);
  });
});

describe('PR82 total discoverability', () => {
  it('SUMMARY is the first sheet and report.totals matches its cached grand total', async () => {
    const ex = priceTakeoff(facts({
      structures: [st('MH1'), st('CULTEC 150XLHD'), st('JF 4'), st('VALVE CHAMBER')],
      sewers: [1, 2, 3].map(run),
    }));
    const report: PopulateReport = { summaryCells: {}, summaryErrors: [] };
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await populateTemplate(ex, PARAMS, report)) as unknown as ArrayBuffer);
    expect(wb.worksheets[0].name).toBe('SUMMARY OF ESTIMATE');
    expect(report.totals).toBeTruthy();
    const m14 = val(wb, 'SUMMARY OF ESTIMATE', 'M14') as { result?: number } | number;
    const cached = typeof m14 === 'number' ? m14 : m14.result;
    expect(report.totals!.grandTotal).toBeCloseTo(cached!, 2);
    const bridge = report.totals!.sections.reduce((a, b) => a + b.total, 0) + report.totals!.markup;
    expect(bridge).toBeCloseTo(report.totals!.grandTotal, 1);
    expect(report.totals!.blankPriceCount).toBe(1); // CULTEC only
    expect(report.totals!.proxyPricedCount).toBe(2); // JF + valve chamber
  });
});

describe('PR82 parseSummaryTotals LONG', () => {
  it('grand includes markup row; bridge + markup = grand', async () => {
    const wb = await loadTemplate('LONG');
    const ws = wb.getWorksheet('SUMMARY OF ESTIMATE')!;
    // Simulate recalc cached values: sections Q10..Q18, TOTALS Q19, grand Q25.
    const set = (ref: string, n: number) => { ws.getCell(ref).value = { formula: '1', result: n } as never; };
    set('Q10', 100); set('Q14', 50); set('Q17', 25); set('Q19', 175); set('Q25', 192.5);
    const totals = parseSummaryTotals(ws, 'LONG', ['CULTEC X', 'BFP 1']);
    expect(totals?.grandTotal).toBe(192.5);
    expect(totals?.markup).toBeCloseTo(17.5, 5);
    expect(totals?.sections).toEqual([
      { label: 'SEWER', total: 100 },
      { label: 'MANHOLES', total: 50 },
      { label: 'WATERMAIN', total: 25 },
    ]);
    expect(totals?.blankPriceCount).toBe(1);
    expect(totals?.proxyPricedCount).toBe(1);
  });
});

describe('PR89 totals parse robustness (SHORT #N/A section)', () => {
  it('SHORT: errored SEWER section returns partial total flagged incomplete', async () => {
    const wb = await loadTemplate('SHORT');
    const ws = wb.getWorksheet('SUMMARY OF ESTIMATE')!;
    const set = (ref: string, n: number) => { ws.getCell(ref).value = { formula: '1', result: n } as never; };
    // Keele PR88 shape: SEWER M11 #N/A, MANHOLES/WATERMAIN priced, TOTALS M14 #N/A.
    ws.getCell('M11').value = { formula: '1', result: '#N/A' } as never;
    set('M12', 95178.48); set('M13', 7397.5);
    ws.getCell('M14').value = { formula: '1', result: '#N/A' } as never;
    const totals = parseSummaryTotals(ws, 'SHORT', []);
    expect(totals).toBeDefined();
    expect(totals?.grandTotal).toBeCloseTo(95178.48 + 7397.5, 2);
    expect(totals?.incompleteSections).toEqual(['SEWER']);
    expect(totals?.sections.map((x) => x.label)).toEqual(['MANHOLES', 'WATERMAIN']);
  });

  it('derived depth below 1.0m floors at pricing floor, no SUMMARY #N/A', async () => {
    const ex = priceTakeoff(facts({
      structures: [st('MH 1'), st('MH 2')],
      sewers: [{ runLabel: 'CBMH#1-MH#2', length: 4, pipeDiameter: 300, typeClass: 2.35, ocSc: 1.1, depth: 0.7 } as never],
    }));
    const report: PopulateReport = { summaryCells: {}, summaryErrors: [] };
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await populateTemplate(ex, PARAMS, report)) as unknown as ArrayBuffer);
    const ws = wb.getWorksheet('SEWERS (1)')!;
    const depths: number[] = [];
    ws.eachRow((row) => { const v = row.getCell(7).value; if (typeof v === 'number') depths.push(v); });
    expect(depths).not.toContain(0.7);
    expect(report.totals).toBeDefined();
    expect(report.totals?.incompleteSections).toBeUndefined();
    expect(report.summaryErrors ?? []).toEqual([]);
  });
});

describe('PR85 grouping (desired-sheet census)', () => {
  it('MANHOLES: storm (no header) / blank / extras-chambers / blank / SANITARY / san / UNSPECIFIED last', async () => {
    const { wb } = await build(facts({
      structures: [
        st('MH 7'), st('SAN MH 1'), st('JF 4'), st('STMH 2'),
        { ...st('CULTEC 150XLHD'), structureType: 'CHAMBER' }, st('VALVE CHAMBER'), st('STMH 1'),
      ],
    }));
    expect(colB(wb, 'MANHOLES (1)', 10, 21)).toEqual([
      null, 'STMH 2', 'STMH 1', null, 'JF 4', 'CULTEC 150XLHD', 'VALVE CHAMBER',
      null, 'SANITARY', 'SAN MH 1', null, 'UNSPECIFIED',
    ]);
    expect(val(wb, 'MANHOLES (1)', 'B22')).toBe('MH 7');
    // Separator rows are numeric-free (template SUMs unchanged).
    for (const r of [13, 17, 20]) {
      expect(val(wb, 'MANHOLES (1)', `C${r}`)).toBeNull();
      expect(val(wb, 'MANHOLES (1)', `D${r}`)).toBeNull();
      expect(val(wb, 'MANHOLES (1)', `H${r}`)).toBeNull();
    }
  });

  it('WATERMAIN specials grouped diameter-desc then type', async () => {
    const { wb } = await build(facts({
      watermain: [{ sizeAndType: '150mm', length: 43, pipeDiameter: 150, ocSc: 1.1, avgCover: 1.8 }],
      watermainSpecials: [
        { specialName: '50*90 BEND', quantity: 4 },
        { specialName: '150*50 TEE', quantity: 1 },
        { specialName: '300*150 T.S.,T.V.,B.', quantity: 1 },
        { specialName: '150*90 BEND', quantity: 3 },
      ],
    }));
    expect(colB(wb, 'WATERMAIN (1)', 24, 27)).toEqual([
      '300*150 T.S.,T.V.,B.', '150*50 TEE', '150*90 BEND', '50*90 BEND',
    ]);
  });
});

// ---------------------------------------------------------------------------
// PR94 manhole/section error cascade. Fixtures are the real failing rows
// from the 46-job dev baseline (~/workspace/autoinfra-data/baseline):
// 2026-108 MH 1 2400mm@1.89m, 2026-170 STMH 1500mm@1.0/1.3m,
// 2026-079 MH 2 1200mm@0.03m, 2026-184 no-depth CBMH (LONG #N/A /
// SHORT phantom), plus the zero-section false-PARTIAL that flagged
// all 10 LONG jobs. Every written row prices or blank-prices flagged;
// no error cached values are delivered.
// ---------------------------------------------------------------------------
describe('PR94 error cascade', () => {
  const errorCachedCells = (wb: ExcelJS.Workbook): string[] => {
    const out: string[] = [];
    wb.eachSheet((ws) => ws.eachRow((r) => r.eachCell((c) => {
      const v = c.value as { result?: unknown; error?: string } | null;
      if (v && typeof v === 'object') {
        if (typeof v.error === 'string') out.push(`${ws.name}!${c.address} literal ${v.error}`);
        const res = v.result as { error?: string } | undefined;
        if (res && typeof res === 'object' && res.error) out.push(`${ws.name}!${c.address} ${res.error}`);
      }
    })));
    return out;
  };
  const buildReport = async (f: TakeoffFacts) => {
    const ex = priceTakeoff(f);
    const report: PopulateReport = { summaryCells: {}, summaryErrors: [] };
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await populateTemplate(ex, PARAMS, report)) as unknown as ArrayBuffer);
    return { ex, wb, report };
  };
  const mh = (description: string, o: Partial<StructureFact> = {}): StructureFact => ({
    description, topElevation: 100, lowInvert: 97, highInvert: null,
    pipeOutDiameter: 300, structureType: null, depth: null, ...o,
  });

  it('zero-total sections are complete, not PARTIAL (all 10 LONG baseline jobs)', async () => {
    const { wb, report } = await buildReport(facts({
      structures: Array.from({ length: 40 }, (_, i) => mh(`STMH ${i + 1}`)),
    }));
    expect(report.totals?.incompleteSections).toBeUndefined();
    expect(report.totals?.sections.map((x) => x.label)).toEqual(['SEWER', 'MANHOLES', 'WATERMAIN']);
    expect(errorCachedCells(wb)).toEqual([]);
    const empty = await buildReport(facts({}));
    expect(empty.report.totals?.incompleteSections).toBeUndefined();
    expect(errorCachedCells(empty.wb)).toEqual([]);
  });

  it('2400mm @ 1.89m (2026-108 MH 1) floors depth and prices, no cascade', async () => {
    const { ex, wb, report } = await buildReport(facts({
      structures: [
        mh('MH 1', { topElevation: 239.78, lowInvert: 237.89, highInvert: 237.92, pipeOutDiameter: null, diameter: 2400 }),
        mh('MH 2'),
      ],
    }));
    expect(report.totals?.incompleteSections).toBeUndefined();
    expect(report.totals?.sections.find((x) => x.label === 'MANHOLES')!.total).toBeGreaterThan(0);
    expect(ex.warnings.some((w) => /MH 1: depth 1\.89m at 2400mm.*priced at 2\.01m/.test(w))).toBe(true);
    expect(errorCachedCells(wb)).toEqual([]);
  });

  it('1500mm @ 1.3m (2026-170) and 1200mm @ 0.03m (2026-079) floor and price', async () => {
    const a = await buildReport(facts({
      structures: [mh('STMH 3', { topElevation: 257.9, lowInvert: 256.6, pipeOutDiameter: null, diameter: 1500 })],
    }));
    expect(a.ex.warnings.some((w) => /STMH 3: depth 1\.3m at 1500mm.*priced at 1\.34m/.test(w))).toBe(true);
    expect(a.report.totals?.incompleteSections).toBeUndefined();
    expect(errorCachedCells(a.wb)).toEqual([]);
    const b = await buildReport(facts({
      structures: [mh('MH 2', { topElevation: 101.09, lowInvert: 101.06, pipeOutDiameter: null })],
    }));
    expect(b.ex.warnings.some((w) => /MH 2: depth 0\.03m at 1200mm.*priced at 1\.01m/.test(w))).toBe(true);
    expect(errorCachedCells(b.wb)).toEqual([]);
  });

  it('no-depth structure blank-prices flagged; section sums priced rows only (2026-184)', async () => {
    const { ex, wb, report } = await buildReport(facts({
      structures: [
        mh('CBMH 402', { topElevation: null, lowInvert: null, pipeOutDiameter: 375 }),
        mh('MH 1'),
      ],
      sewers: Array.from({ length: 45 }, (_, i) => run(i + 1)),
    }));
    expect(report.totals?.incompleteSections).toEqual(['MANHOLES']);
    expect(report.totals?.blankPriceCount).toBe(1);
    expect(report.totals?.sections.find((x) => x.label === 'MANHOLES')!.total).toBeGreaterThan(0);
    expect(ex.warnings.some((w) => /blank-price.*CBMH 402/.test(w))).toBe(true);
    expect(auditText(wb)).toContain('CBMH 402');
    expect(errorCachedCells(wb)).toEqual([]);
  });

  it('sewer rows: sub-100mm dia, SDR class, zero depth, blank length/dia', async () => {
    const { ex, wb, report } = await buildReport(facts({
      sewers: [
        { runLabel: 'A-B', isLineItem: false, length: 10, pipeDiameter: 75, typeClass: 35, slope: 1, depth: 0 },
        { runLabel: 'C-D', isLineItem: false, length: null, pipeDiameter: 300, typeClass: null, slope: 1, depth: null },
        { runLabel: 'E-F', isLineItem: false, length: 20, pipeDiameter: null, typeClass: null, slope: 1, depth: null },
      ] as never,
    }));
    expect(report.totals?.incompleteSections).toEqual(['SEWER']);
    expect(report.totals?.sections.find((x) => x.label === 'SEWER')!.total).toBeGreaterThan(0);
    expect(ex.warnings.some((w) => /A-B: 75mm pipe.*priced as 100mm/.test(w))).toBe(true);
    expect(errorCachedCells(wb)).toEqual([]);
  });

  it('watermain: 50mm pipe material and blank length flag PARTIAL, totals still sum', async () => {
    const { wb, report } = await buildReport(facts({
      watermain: [
        { sizeAndType: '50mm', length: 40, pipeDiameter: 50, ocSc: null, avgCover: null },
        { sizeAndType: '200mm', length: 0, pipeDiameter: 200, ocSc: null, avgCover: null },
      ] as never,
    }));
    expect(report.totals?.incompleteSections).toEqual(['WATERMAIN']);
    expect(report.totals?.blankPriceCount).toBe(2);
    expect(report.totals?.grandTotal).toBeGreaterThan(0);
    expect(errorCachedCells(wb)).toEqual([]);
  });

  it('parseSummaryTotals: zero section complete, errored section partial', async () => {
    const wb = await loadTemplate('LONG');
    const ws = wb.getWorksheet('SUMMARY OF ESTIMATE')!;
    const set = (ref: string, n: number) => { ws.getCell(ref).value = { formula: '1', result: n } as never; };
    // Unused LONG sheets cache 0, which ExcelJS drops from the model.
    set('Q10', 100); ws.getCell('Q11').value = { formula: '1' } as never;
    set('Q14', 50); ws.getCell('Q15').value = { formula: '1' } as never;
    set('Q17', 25); set('Q19', 175); set('Q25', 192.5);
    const totals = parseSummaryTotals(ws, 'LONG', []);
    expect(totals?.incompleteSections).toBeUndefined();
    expect(totals?.sections).toEqual([
      { label: 'SEWER', total: 100 },
      { label: 'MANHOLES', total: 50 },
      { label: 'WATERMAIN', total: 25 },
    ]);
  });
});

describe('PR97 CB same-type group overwrite guard', () => {
  it('sums same-type CB groups into the single template row instead of last-win', async () => {
    const { wb } = await build(facts({
      catchbasins: [
        { type: 'SINGLE_CB', quantity: 5, wallThickness: 4, depth: 2.2 },
        { type: 'SINGLE_CB', quantity: 1, wallThickness: 4, depth: 2.2 },
        { type: 'DOUBLE_CB', quantity: 2, wallThickness: 4, depth: 2.2 },
      ] as never,
    }));
    expect(val(wb, 'MANHOLES (1)', 'C53')).toBe(6);
    expect(val(wb, 'MANHOLES (1)', 'C54')).toBe(2);
  });
});

describe('PR96 blank-cost specials flag', () => {
  it('flags a captured tapping sleeve as blank-price/PARTIAL, not silently $225', async () => {
    const ex = priceTakeoff(facts({
      watermain: [{ sizeAndType: '150mm', length: 43, pipeDiameter: 150, ocSc: 1.1, avgCover: 1.8 }],
      watermainSpecials: [{ specialName: '300*150 T.S.,T.V.,B.', quantity: 1 }],
    }));
    const report: PopulateReport = { summaryCells: {}, summaryErrors: [] };
    await populateTemplate(ex, PARAMS, report);
    expect(report.totals?.blankPriceCount).toBeGreaterThanOrEqual(1);
    expect(report.totals?.incompleteSections).toContain('WATERMAIN');
    expect(ex.warnings.some((w) => w.includes('300*150 T.S.,T.V.,B.') && w.includes('price by hand'))).toBe(true);
  });
});

describe('PR98 fees/constants exact-formula batch', () => {
  const wm = (d: number) => ({ sizeAndType: `${d}mm PVC`, length: 50, pipeDiameter: d, ocSc: 1.1, avgCover: 1.7 });
  it('TESTING zeroed when no watermain captured, kept when WM present (SHORT)', async () => {
    const none = await build(facts({ sewers: [run(1)] }));
    expect(val(none.wb, 'WATERMAIN (1)', 'B60')).toBe('TESTING');
    expect(val(none.wb, 'WATERMAIN (1)', 'C60')).toBe(0);
    expect(none.ex.warnings.some((w) => /TESTING zeroed/.test(w))).toBe(true);
    const some = await build(facts({ watermain: [wm(150)] }));
    expect(val(some.wb, 'WATERMAIN (1)', 'C60')).toBe(1);
    expect(some.ex.warnings.some((w) => /TESTING zeroed/.test(w))).toBe(false);
  });
  it('TESTING zeroed on LONG too (WATERMAIN (1) B61, (2) already 0)', async () => {
    const { ex, wb } = await build(facts({ sewers: Array.from({ length: 45 }, (_, i) => run(i + 1)) }));
    expect(ex.templateType).toBe('LONG');
    expect(val(wb, 'WATERMAIN (1)', 'C61')).toBe(0);
    expect(val(wb, 'WATERMAIN (2)', 'C61')).toBe(0);
  });
  it('specials $225 silent-underprice flagged PARTIAL (blank unit cost)', async () => {
    const ex = priceTakeoff(facts({
      watermain: [wm(150)],
      watermainSpecials: [{ specialName: '150*90 BEND', quantity: 2 }, { specialName: '300*150 T.S.,T.V.,B.', quantity: 1 }],
    }));
    const report: PopulateReport = { summaryCells: {}, summaryErrors: [] };
    await populateTemplate(ex, PARAMS, report);
    // both specials blank unit cost -> flagged; T.S. labour $3,000 written in G
    expect(report.totals?.incompleteSections).toContain('WATERMAIN');
    expect(report.totals?.blankPriceCount).toBeGreaterThanOrEqual(2);
    expect(ex.warnings.some((w) => /PARTIAL/.test(w))).toBe(true);
  });
  it('manhole Add$L&E (col I) prices exactly ONCE via R ($L&E = labour + I)', async () => {
    // Audit claimed col I dead (U=Q+R+S, T55=R48+M57) — but R's own
    // formula ends +I11, so U and T55 already include it once.
    // Adding I to U/T55 would double-count. Prove with money:
    // same structure with addLE 3000 vs 0 differs by exactly $3,300 sale.
    const mk = async (addLE: number) => {
      const ex = priceTakeoff(facts({ structures: [st('MH 1')] }));
      ex.manholes[0].addLE = addLE;
      const report: PopulateReport = { summaryCells: {}, summaryErrors: [] };
      await populateTemplate(ex, PARAMS, report);
      return report.totals?.grandTotal ?? 0;
    };
    const diff = (await mk(3000)) - (await mk(0));
    expect(diff).toBeCloseTo(3300, 0); // $3,000 x 1.1 markup, exactly once (not $6,600)
  });
  it('template R formula carries +I (Add$L&E not dead) in both templates', async () => {
    for (const t of ['SHORT', 'LONG'] as const) {
      const wb = await loadTemplate(t);
      const mh = wb.getWorksheet('MANHOLES (1)')!;
      expect(formulaOf(mh, 'R11')).toContain('+I11');
      expect(formulaOf(mh, 'U11')).toBe('Q11+R11+S11');
      expect(formulaOf(mh, 'T55')).toBe('R48+M57');
    }
  });
});
