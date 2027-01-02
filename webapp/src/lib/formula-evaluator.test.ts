import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import { recalculateWorkbook, translateFormula } from './formula-evaluator';
import { parseStructureLabel, parseRunCallout } from './callout-parser';
import { detectChamberLine } from './chamber-ogs';
import { reconcileTakeoff } from './reconcile';
import type { TakeoffFacts } from './types';

function wbWith(cells: Record<string, unknown>, sheet = 'S'): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheet);
  for (const [addr, v] of Object.entries(cells)) ws.getCell(addr).value = v as never;
  return wb;
}
function cached(wb: ExcelJS.Workbook, addr: string, sheet = 'S'): unknown {
  const v = wb.getWorksheet(sheet)!.getCell(addr).value as { result?: unknown } | null;
  return v && typeof v === 'object' ? v.result : v;
}

describe('formula evaluator (PR74 cached values)', () => {
  it('evaluates arithmetic, IF, SUM, comparisons', () => {
    const wb = wbWith({
      A1: 10, A2: 20, A3: { formula: 'SUM(A1:A2)' },
      A4: { formula: 'IF(A3>25,A3*2,0)' },
      A5: { formula: '(A1+A2)/3' },
      A6: { formula: 'IF(A1=10,"yes","no")' },
    });
    const stats = recalculateWorkbook(wb);
    expect(stats.errors).toBe(0);
    expect(cached(wb, 'A3')).toBe(30);
    expect(cached(wb, 'A4')).toBe(60);
    expect(cached(wb, 'A5')).toBe(10);
    expect(cached(wb, 'A6')).toBe('yes');
  });

  it('approx VLOOKUP/HLOOKUP like the precast table', () => {
    const wb = wbWith({
      A1: 1201.6,
      C69: 'MH Prices', C70: 1200, D70: 1500,
      C71: 1201, D71: 1707.103, C72: 1201.33, D72: 1971.0, C73: 1201.67, D73: 2235.9,
      B1: { formula: 'VLOOKUP(A1,C69:D73,2)' },
      B2: { formula: 'HLOOKUP(1500,C70:D70,1)' },
    });
    recalculateWorkbook(wb);
    expect(cached(wb, 'B1')).toBeCloseTo(1971.0);
    expect(cached(wb, 'B2')).toBe(1500);
  });

  it('cross-sheet refs, SUMIFS, TRUNC/ROUND/PI, error propagation', () => {
    const wb = wbWith({ A1: 5, A2: 7, B1: 'x', B2: 'y' });
    const ws2 = wb.addWorksheet('SUMMARY OF ESTIMATE');
    ws2.getCell('A1').value = { formula: "SUM(S!A1:A2)+SUMIFS(S!A1:A2,S!B1:B2,\"x\")" } as never;
    ws2.getCell('A2').value = { formula: 'TRUNC(PI()*100)/100+ROUND(2.5,0)' } as never;
    ws2.getCell('A3').value = { formula: 'NA()' } as never;
    ws2.getCell('A4').value = { formula: 'IFERROR(NA(),42)' } as never;
    const stats = recalculateWorkbook(wb);
    expect(cached(wb, 'A1', 'SUMMARY OF ESTIMATE')).toBe(17);
    expect(cached(wb, 'A2', 'SUMMARY OF ESTIMATE')).toBeCloseTo(6.14);
    // PR94: an error formula caches 0 (ExcelJS drops the falsy result),
    // never an error value — and is named in stats, not silent.
    expect(cached(wb, 'A3', 'SUMMARY OF ESTIMATE')).toBeUndefined();
    expect(cached(wb, 'A4', 'SUMMARY OF ESTIMATE')).toBe(42);
    expect(stats.errors).toBe(1);
    expect(stats.errorCells).toEqual(['SUMMARY OF ESTIMATE!A3 (#N/A)']);
  });

  it('PR94: IFERROR catches are recorded per cell, never silent', () => {
    const wb = wbWith({
      A1: { formula: 'IFERROR(NA(),0)' },
      A2: { formula: 'IFERROR(1/0,0)' },
      A3: { formula: 'IFERROR(2+2,0)' },
    });
    const stats = recalculateWorkbook(wb);
    expect(stats.errors).toBe(0);
    expect(stats.iferrorCells.sort()).toEqual(['S!A1 (#N/A)', 'S!A2 (#DIV/0!)']);
  });

  it('translateFormula respects $ anchors', () => {
    expect(translateFormula('A1+$B$2+C$3+$D4', 2, 1)).toBe('B3+$B$2+D$3+$D6');
  });
});

describe('PR74 forming guards', () => {
  it('diameter-first MH forms with stated diameter', () => {
    expect(parseStructureLabel('2400 MH')).toMatchObject({ label: 'MH 2400', diameterMm: 2400 });
    expect(parseStructureLabel('PROP. 2400mmØ MH')).toMatchObject({ diameterMm: 2400 });
    expect(parseStructureLabel('2400mm STM')).toBeNull();
  });
  it('unnumbered valve chamber is an S11 candidate', () => {
    const hit = detectChamberLine('VALVE CHAMBER');
    expect(hit && 'candidate' in hit && hit.candidate.label).toBe('VALVE CHAMBER');
    const prose = detectChamberLine('VALVE CHAMBER SHALL BE PER OPSD');
    expect(prose && 'candidate' in prose).toBeFalsy();
  });
  it('sub-100mm run carries raw diameter', () => {
    const run = parseRunCallout('8.50m - 50mmØ HDPE @ 0.50% (INSULATED)');
    expect(run?.rawDiameterMm).toBe(50);
    expect(run?.diameterMm).toBe(100);
  });
  it('city duplicate re-read without tag is dropped at reconcile', () => {
    const facts = {
      projectName: 'T', structures: [], catchbasins: [], watermain: [],
      watermainSpecials: [], watermainValves: [], warnings: [],
      sewers: [
        { runLabel: '16.88m-375mm STM', isLineItem: false, length: 16.88, pipeDiameter: 375, typeClass: null, slope: 0.4, depth: null },
        { runLabel: '9m-375mm STM', isLineItem: false, length: 9, pipeDiameter: 375, typeClass: null, slope: 0.4, depth: null },
      ],
      withheld: [{
        entity: '16.88m-375mm STM', field: 'scope', kind: 'withheld',
        question: 'BY CITY excluded', defaultApplied: null,
      }],
    } as unknown as TakeoffFacts;
    const out = reconcileTakeoff(facts);
    expect(out.sewers).toHaveLength(1);
    expect(out.sewers[0].length).toBe(9);
    expect(out.warnings.some((w) => /city-scope duplicate/.test(w))).toBe(true);
  });
});
