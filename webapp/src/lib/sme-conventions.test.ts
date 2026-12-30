import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import { parseRunCallout, parseStructureLabel, parseWatermainSpecial } from './callout-parser';
import { priceTakeoff, DEFAULT_COSTING } from './costing-rules';
import { populateTemplate } from './spreadsheet';
import { TakeoffFacts } from './types';

const facts = (over: Partial<TakeoffFacts> = {}): TakeoffFacts => ({
  projectName: 'Test', jobNumber: '', date: '',
  structures: [], catchbasins: [], sewers: [], watermain: [],
  watermainSpecials: [], watermainValves: [], confidence: 1, warnings: [], withheld: [],
  ...over,
});

describe('PR72 SME conventions — parser', () => {
  it('spaced labels, CTRL preserved, stated diameter read', () => {
    expect(parseStructureLabel('STM MH#8 1200Ø')?.label).toBe('MH8');
    expect(parseStructureLabel('STM MH#8 1200Ø')?.diameterMm).toBe(1200);
    expect(parseStructureLabel('STM CONTROL MH#11')?.label).toBe('CTL MH 11');
    expect(parseStructureLabel('CBMH#6')?.label).toBe('CBMH6');
  });
  it('letter-id sanitary control MH forms', () => {
    const p = parseStructureLabel('SAN CONTROL MH A 1500Ø');
    expect(p?.label).toBe('CTL MH A');
    expect(p?.diameterMm).toBe(1500);
    expect(p?.system).toBe('SAN');
  });
  it('city-scope and insulated runs flagged', () => {
    expect(parseRunCallout('16.88m - 375mmØ PVC STM @ 0.40% BY CITY OF VAUGHAN')?.cityScope).toBe(true);
    expect(parseRunCallout('5.75m - 250mmØ PVC STM @ 1.00% INSULATED')?.insulated).toBe(true);
  });
  it('WM fittings parse', () => {
    expect(parseWatermainSpecial('150x50 TEE')).toEqual({ name: '150*50 TEE', quantity: 1, kind: 'special' });
    expect(parseWatermainSpecial('3x 150mm 90° BEND')?.quantity).toBe(3);
    expect(parseWatermainSpecial('EX. HYDRANT')).toBeNull();
    expect(parseWatermainSpecial('150mm GV')).toEqual({ name: '150 mm', quantity: 1, kind: 'valve' });
  });
});

describe('PR72 SME conventions — costing', () => {
  it('VIDEO $15/m, CBMH +0.3 sump, run depth/ocSc defaults, no INS adder', () => {
    const priced = priceTakeoff(facts({
      structures: [{ description: 'CBMH 6', topElevation: 258.2, lowInvert: 256.76, highInvert: 256.83, pipeOutDiameter: null, structureType: null, depth: null, diameter: 1200 }],
      sewers: [{ runLabel: '16m-375mm STM /INS.', isLineItem: false, length: 16, pipeDiameter: 375, typeClass: 2.35, slope: 0.4, depth: null }],
    }));
    expect(priced.manholes[0].depth).toBe(1.74);
    expect(priced.sewers[0].depth).toBe(1.5);
    expect(priced.sewers[0].ocSc).toBe(1.1);
    expect(priced.sewers[0].addMaterials).toBe(1600);
    expect(priced.sewers[0].addLE).toBe(800);
    const video = priced.sewers.find((s) => s.runLabel?.startsWith('VIDEO'));
    expect(video?.addMaterials).toBe(16 * 15);
    expect(DEFAULT_COSTING.standardFees.videoPerM).toBe(15);
  });
});

describe('PR72 SME conventions — workbook', () => {
  it('F=1.1 not slope, depth written, M.U. 10%, fullCalcOnLoad, pricing check', async () => {
    const priced = priceTakeoff(facts({
      sewers: [{ runLabel: '16m-375mm STM', isLineItem: false, length: 16, pipeDiameter: 375, typeClass: 2.35, slope: 0.4, depth: null }],
      watermain: [{ sizeAndType: '150mm', length: 0, pipeDiameter: 150, ocSc: null, avgCover: null }],
    }));
    const buf = await populateTemplate(priced);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
    const sewers = wb.getWorksheet('SEWERS (1)')!;
    // find run row
    let fVal: unknown, gVal: unknown;
    sewers.eachRow((row) => {
      if (String(row.getCell(2).value ?? '').includes('16m-375')) {
        fVal = row.getCell(6).value; gVal = row.getCell(7).value;
      }
    });
    expect(fVal).toBe(1.1);
    expect(gVal).toBe(1.5);
    expect(wb.getWorksheet('SUMMARY OF ESTIMATE')!.getCell('J19').value).toBe(0.1);
    const audit = wb.getWorksheet('AUDIT')!;
    const auditText: string[] = [];
    audit.eachRow((row) => row.eachCell((c) => auditText.push(String(c.value ?? ''))));
    expect(auditText.some((t) => t.includes('PRICING CHECK'))).toBe(true);
    expect(auditText.some((t) => t.includes('NOT FULLY PRICED'))).toBe(true);
    expect(priced.warnings.some((w) => w.includes('Pricing check'))).toBe(true);
  });
});
