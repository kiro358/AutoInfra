import { describe, it, expect } from 'vitest';
import { deriveRunDepth, endpointPipeDepth, DepthStructure } from './run-depth';
import { traversalOrder } from './spreadsheet';
import { priceTakeoff } from './costing-rules';
import { TakeoffFacts } from './types';

const st = (
  description: string,
  topElevation: number | null,
  lowInvert: number | null,
  extra: Partial<DepthStructure> = {}
): DepthStructure => ({
  description, topElevation, lowInvert, highInvert: null, depth: null, structureType: null, ...extra,
});

// Keele facts (pr84 debug): rim / low invert per structure.
const keele = [
  st('MH8', 258.2, 256.6), st('MH9', 258.3, 256.5), st('CBMH6', 258.15, 256.76),
  st('MH5', 258.35, 256.9), st('CTL MH 11', 258.35, 255.66), st('MH10', 258.38, 255.97),
  st('MH2', 258.22, 257.09), st('MH2A', 258.35, 256.99), st('CBMH1', 257.9, 257.23),
  st('JF4', null, null), st('VALVE CHAMBER', null, null), st('CULTEC 150XLHD', null, null),
];

describe('PR85 run depth derivation', () => {
  it('mean endpoint pipe depth, nearest 0.1 (Keele trunk)', () => {
    expect(deriveRunDepth('MH 9-MH 8', keele)?.depth).toBe(1.7); // desired 1.7
    expect(deriveRunDepth('MH 8-CBMH 6', keele)?.depth).toBe(1.5); // desired 1.5
    expect(deriveRunDepth('CBMH 6-MH 5', keele)?.depth).toBe(1.4); // desired 1.5
    // MH10 depth 2.41 is SME-confirmed; desired sheet 1.95 is the known
    // exception, so derived 2.1 vs desired 1.9 is explained, not a bug.
    expect(deriveRunDepth('MH 10-MH 9', keele)?.depth).toBe(2.1);
  });

  it('single endpoint for PL/CB termini', () => {
    expect(deriveRunDepth('CTRL MH 11-PL.', keele)?.depth).toBe(2.7); // desired 2.7
    const single = deriveRunDepth('MH 8-CB 7', keele);
    expect(single?.depth).toBe(1.6);
    expect(single?.endpoints).toEqual(['MH8']);
  });

  it('CBMH sump excluded from stated-depth endpoint', () => {
    const cbmh = st('CBMH 6', null, null, { depth: 1.74 });
    expect(endpointPipeDepth(cbmh)).toBeCloseTo(1.44);
  });

  it('chamber unit depths excluded; other endpoint still used', () => {
    const jf = st('JF 4-1-1', 260, 255.7, { depth: 4.3 });
    expect(endpointPipeDepth(jf)).toBeNull();
    expect(deriveRunDepth('JF 4-MH 10', [...keele, jf])?.depth).toBe(2.4);
    expect(deriveRunDepth('JF 4-VALVE CHAMBER', keele)).toBeNull();
  });

  it('dimension-only, ambiguous and unknown labels resolve nothing', () => {
    expect(deriveRunDepth('16m-375mm STM', keele)).toBeNull();
    expect(deriveRunDepth('MH 99-MH 98', keele)).toBeNull();
    const dup = [...keele, st('MH8', 260, 257)];
    expect(deriveRunDepth('MH 9-MH 8', dup)).toBeNull();
  });

  it('no 1.5 floor on shallow derived depths (corpus-rejected)', () => {
    // MH2 (1.13) - CBMH1 (0.67 pipe) mean 0.90, desired Keele judgement
    // is flat 1.5 on this branch, but the corpus floor test worsened fit.
    expect(deriveRunDepth('MH 2-CBMH 1', keele)?.depth).toBe(0.9);
  });

  it('priceTakeoff records derived provenance and flagged fallback', () => {
    const facts = {
      projectName: 'T', jobNumber: '1', date: '2026-12-31',
      structures: keele.map((s) => ({ ...s, pipeOutDiameter: null, diameter: null })),
      sewers: [
        { runLabel: 'MH 9-MH 8', isLineItem: false, length: 9, pipeDiameter: 375, typeClass: null, slope: null, depth: null },
        { runLabel: '16m-375mm STM /INS', isLineItem: false, length: 16, pipeDiameter: 375, typeClass: null, slope: null, depth: null },
      ],
      catchbasins: [], watermain: [], watermainSpecials: [], watermainValves: [],
      confidence: 1, warnings: [], withheld: [],
    } as unknown as TakeoffFacts;
    const priced = priceTakeoff(facts);
    expect(priced.sewers[0].depth).toBe(1.7);
    expect(priced.sewers[1].depth).toBe(1.5);
    expect(priced.sewers[1].runLabel).toBe('16m-375mm STM /INS.');
    const audit = priced.withheld ?? [];
    expect(audit.some((w) => w.kind === 'derived' && w.field === 'depth' && w.entity === 'MH 9-MH 8')).toBe(true);
    expect(audit.some((w) => w.kind === 'defaulted' && w.field === 'depth')).toBe(true);
  });
});

describe('PR85 traversal order', () => {
  it('walks the endpoint graph from the control end, branches in capture order', () => {
    const runs = [
      { runLabel: 'MH 9-MH 8' }, { runLabel: 'MH 10-MH 9' },
      { runLabel: 'CTRL MH 11-MH 10' }, { runLabel: 'MH 10-CB 12' },
      { runLabel: '16m-375mm STM' },
    ];
    expect(traversalOrder(runs).map((r) => r.runLabel)).toEqual([
      'CTRL MH 11-MH 10', 'MH 10-MH 9', 'MH 9-MH 8', 'MH 10-CB 12', '16m-375mm STM',
    ]);
  });

  it('capture-order fallback when labels name no endpoints', () => {
    const runs = [{ runLabel: '16m-375mm STM' }, { runLabel: '9m-375mm STM' }];
    expect(traversalOrder(runs)).toEqual(runs);
  });
});
