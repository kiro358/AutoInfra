import { describe, it, expect } from 'vitest';
import { detectChamberLine, applyChamberOgs, ChamberCandidate, isManholeProxyChamber } from './chamber-ogs';
import { parseStructureLabel } from './callout-parser';
import { isSpecialistDisabled, specialistEntry } from './specialists';
import { TakeoffFacts } from './types';

const cand = (line: string, ctx: string[] = []) => {
  const hit = detectChamberLine(line, ctx);
  return hit && 'candidate' in hit ? hit.candidate : null;
};
const suspect = (line: string, ctx: string[] = []) => {
  const hit = detectChamberLine(line, ctx);
  return hit && 'suspect' in hit ? hit.suspect : null;
};

describe('S11 detector — forming forms', () => {
  it('CULTEC XLHD product (Keele) with stated area/volume', () => {
    const c = cand('CULTEC RECHARGER 150XLHD', ['SYSTEM AREA = 172m²', 'DETENTION 66.43m³']);
    expect(c).toMatchObject({ label: 'CULTEC 150XLHD', model: '150XLHD', shape: 'B', bedAreaM2: 172, storageVolumeM3: 66.43 });
  });
  it('parser grammar also admits XLHD', () => {
    expect(parseStructureLabel('CULTEC RECHARGER 150XLHD')).toMatchObject({ label: '150 XLHD', kind: 'CHAMBER' });
    expect(parseStructureLabel('RECHARGER 902HD')).toMatchObject({ label: '902 HD', kind: 'CHAMBER' });
  });
  it('brand + Jellyfish block form (073)', () => {
    expect(cand('JELLYFISH JF4-2-1', ['WITH BY-PASS WEIR', 'OIL/GRIT SEPARATOR']))
      .toMatchObject({ label: 'JF 4-2-1', shape: 'A', structureType: 'OGS' });
    expect(cand('PROPOSED JELLYFISH JF4-1-1 UNIT c/w OFFLINE')).toMatchObject({ label: 'JF 4-1-1' });
  });
  it('Jellyfish size form inside a host block (Keele live read)', () => {
    expect(cand('JF4 (JELLYFISH FILTER, INLET MANHOLE)'))
      .toMatchObject({ label: 'JF4', shape: 'A', structureType: 'OGS' });
    expect(cand('JF1000')).toBeNull();
  });
  it('OGS EF component, numbered gallery, numbered valve chamber, BFP', () => {
    expect(cand('OGS EF04')).toMatchObject({ label: 'EF 04', shape: 'A' });
    expect(cand('INFILTRATION GALLERY # 1')).toMatchObject({ label: 'INFILTRATION GALLERY 1', shape: 'B' });
    expect(cand('VALVE CHAMBER 1')).toMatchObject({ label: 'VALVE CHAMBER 1', shape: 'C' });
    expect(cand('BFP')).toMatchObject({ label: 'BFP', shape: 'C' });
  });
  it('whole-line tank only with stated size', () => {
    expect(cand('STORAGE TANK', ['STORAGE VOLUME = 120m³'])).toMatchObject({ label: 'STORAGE TANK', storageVolumeM3: 120 });
    expect(cand('STORAGE TANK')).toBeNull();
  });
});

describe('S11 detector — nearest negatives stay suspect/null', () => {
  it('MC/SC never form (PR25)', () => {
    expect(cand('ADS STORMTECH MC-3500 CHAMBER')).toBeNull();
    expect(suspect('ADS STORMTECH MC-3500 CHAMBER')?.reason).toContain('PR25');
    expect(cand('DRAWING OF MC-3500 UNIT')).toBeNull();
  });
  it('existing, by-other, spec prose', () => {
    expect(cand('EX. STC 6000')).toBeNull();
    expect(cand('VALVE CHAMBER (BY OTHER)')).toBeNull();
    expect(cand('VALVE CHAMBERS SHALL BE DRAINED TO STORM SEWER')).toBeNull();
    expect(cand('WATER METER CHAMBER PER T-1107.02-1')).toBeNull();
    expect(cand('CHAMBER PER REGION OF YORK STD')).toBeNull();
  });
  it('unnumbered generics from negative projects', () => {
    expect(cand('DETENTION CHAMBER')).toBeNull();
    expect(cand('SWM CHAMBER')).toBeNull();
    expect(cand('INFILTRATION GALLERY')).toBeNull();
    expect(cand('STORM TANK')).toBeNull();
    expect(cand('UNDERGROUND STORAGE CHAMBERS: EZSTORM B1')).toBeNull();
    expect(cand('C401')).toBeNull();
    expect(cand('ASTM C33')).toBeNull();
  });
});

function facts(structures: TakeoffFacts['structures']): TakeoffFacts {
  return {
    projectName: 'T', jobNumber: '', date: '', structures,
    catchbasins: [], sewers: [], watermain: [], watermainSpecials: [], watermainValves: [],
    confidence: 1, warnings: [], withheld: [],
  };
}
const st = (description: string, extra: object = {}) => ({
  description, topElevation: null, lowInvert: null, highInvert: null,
  pipeOutDiameter: null, structureType: null, depth: null, diameter: null, ...extra,
});

describe('applyChamberOgs', () => {
  it('forms blank-price row + withheld question + firing record', () => {
    const c = cand('CULTEC RECHARGER 150XLHD', ['SYSTEM AREA = 172m²'])!;
    const { facts: out, firing } = applyChamberOgs(facts([]), [c]);
    expect(out.structures).toHaveLength(1);
    expect(out.structures[0]).toMatchObject({
      description: 'CULTEC 150XLHD', structureType: 'CHAMBER', chamberShape: 'B', bedAreaM2: 172,
    });
    expect(out.withheld?.some((w) => w.entity === 'CULTEC 150XLHD' && w.field === 'price'
      && w.question.includes('172'))).toBe(true);
    expect(firing?.detail).toMatchObject({ formed: 1, shapeB: 1 });
  });
  it('enriches/renames generalist-formed 150 XLHD instead of duplicating', () => {
    const c = cand('CULTEC RECHARGER 150XLHD', ['SYSTEM AREA = 172m²'])!;
    const { facts: out, firing } = applyChamberOgs(
      facts([st('150 XLHD', { structureType: 'CHAMBER' })]), [c]);
    expect(out.structures).toHaveLength(1);
    expect(out.structures[0].description).toBe('CULTEC 150XLHD');
    expect(firing?.detail).toMatchObject({ formed: 0, enriched: 1 });
  });
  it('budget caps chamber facts at 8', () => {
    const cs: ChamberCandidate[] = Array.from({ length: 10 }, (_, i) =>
      cand(`VALVE CHAMBER ${i + 1}`)!);
    const { facts: out, firing } = applyChamberOgs(facts([]), cs);
    expect(out.structures).toHaveLength(8);
    expect(firing?.detail?.budgetRefused).toBe(2);
  });
  it('existing JF row gets shape + price question, no duplicate', () => {
    const { facts: out } = applyChamberOgs(facts([st('JF4-1-1')]), []);
    expect(out.structures).toHaveLength(1);
    expect(out.structures[0]).toMatchObject({ chamberShape: 'A', structureType: 'OGS' });
    expect(out.withheld?.some((w) => w.field === 'price')).toBe(true);
  });
  it('PR75 proxy predicate: JF/valve/BFP yes, CULTEC/EF/tank no', () => {
    for (const d of ['JF 4-1-1','JF4','VALVE CHAMBER','VALVE CHAMBER 1','BFP','BACKFLOW PREVENTER'])
      expect(isManholeProxyChamber(d)).toBe(true);
    for (const d of ['CULTEC 150XLHD','EF 04','STORAGE TANK','MH 8','METER CHAMBER 1'])
      expect(isManholeProxyChamber(d)).toBe(false);
  });
  it('PR75 proxy rows get flagged manhole-proxy price question, CULTEC stays blank', () => {
    const { facts: out } = applyChamberOgs(facts([]),
      [cand('JELLYFISH JF4-1-1')!, cand('BFP')!, cand('CULTEC RECHARGER 150XLHD')!]);
    const q = (e: string) => out.withheld?.find((w) => w.entity === e && w.field === 'price');
    expect(q('JF 4-1-1')).toMatchObject({ kind: 'defaulted' });
    expect(q('JF 4-1-1')?.question).toContain('MANHOLE-PROXY');
    expect(q('BFP')?.question).toContain('MANHOLE-PROXY');
    expect(q('CULTEC 150XLHD')).toMatchObject({ kind: 'withheld' });
    expect(q('CULTEC 150XLHD')?.question).toContain('price left blank');
  });
  it('kill switch registered as DISABLE_CHAMBER_OGS', () => {
    expect(specialistEntry('S11-chamber-ogs').killSwitchEnv).toBe('DISABLE_CHAMBER_OGS');
    expect(isSpecialistDisabled('S11-chamber-ogs', {})).toBe(false);
    expect(isSpecialistDisabled('S11-chamber-ogs', { DISABLE_CHAMBER_OGS: '1' })).toBe(true);
    expect(isSpecialistDisabled('S11-chamber-ogs', { DISABLE_CHAMBER_OGS: 'false' })).toBe(false);
  });
});
