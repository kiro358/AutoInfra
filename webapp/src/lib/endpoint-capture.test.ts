import { describe, expect, it } from 'vitest';
import { applyEndpointReads, parseEndpointResponse } from './endpoint-capture';
import { deriveRunDepth } from './run-depth';
import type { TakeoffFacts } from './types';

const facts = (): TakeoffFacts => ({
  projectName: 'Keele', jobNumber: '', date: '',
  structures: [
    { description: 'MH10', topElevation: 258.38, lowInvert: 255.97, highInvert: 256.5, pipeOutDiameter: null, structureType: null, depth: 2.41 },
    { description: 'MH9', topElevation: 258.3, lowInvert: 256.5, highInvert: 256.56, pipeOutDiameter: null, structureType: null, depth: 1.8 },
    { description: 'MH8', topElevation: 258.2, lowInvert: 256.6, highInvert: 256.73, pipeOutDiameter: null, structureType: null, depth: 1.6 },
    { description: 'CBMH6', topElevation: 258.15, lowInvert: 256.76, highInvert: 256.83, pipeOutDiameter: null, structureType: null, depth: 1.69 },
  ],
  catchbasins: [],
  sewers: [
    { runLabel: '16m-375mm STM', isLineItem: false, length: 16, pipeDiameter: 375, typeClass: null, slope: 0.4, depth: null },
    { runLabel: '10m-375mm STM', isLineItem: false, length: 10, pipeDiameter: 375, typeClass: null, slope: 0.4, depth: null },
    { runLabel: '25m-375mm STM /INS.', isLineItem: false, length: 25, pipeDiameter: 375, typeClass: null, slope: 0.4, depth: null },
  ],
  watermain: [], watermainSpecials: [], watermainValves: [], confidence: 0.8, warnings: [],
});

describe('S14 endpoint capture', () => {
  it('relabels unique matches and depth derivation fires', () => {
    const out = applyEndpointReads(facts(), [
      { from: 'MH 10', to: 'MH 9', lengthM: 15.15, diameterMm: 375, system: 'STM' },
      { from: 'MH 9', to: 'MH 8', lengthM: 9.06, diameterMm: 375, system: 'STM' },
      { from: 'MH 8', to: 'CBMH 6', lengthM: 24.25, diameterMm: 375, system: 'STM' },
    ]);
    expect(out.fired).toBe(3);
    expect(out.facts.sewers.map((s) => s.runLabel)).toEqual(['MH 10-MH 9', 'MH 9-MH 8', 'MH 8-CBMH 6 /INS.']);
    const d = deriveRunDepth(out.facts.sewers[1].runLabel, out.facts.structures);
    expect(d?.depth).toBe(1.7);
  });

  it('fail-closed on ambiguous candidates and unknown endpoints', () => {
    const out = applyEndpointReads(facts(), [
      { from: 'MH 10', to: 'MH 9', lengthM: 15.15, diameterMm: 375, system: 'STM' },
      { from: 'MH 8', to: 'MH 9', lengthM: 15.4, diameterMm: 375, system: 'STM' },
      { from: 'MH 99', to: 'MH 8', lengthM: 9.06, diameterMm: 375, system: 'STM' },
    ]);
    expect(out.fired).toBe(0);
    expect(out.ambiguous).toBe(1);
    expect(out.facts.sewers[0].runLabel).toBe('16m-375mm STM');
  });

  it('never overwrites stated endpoint labels; parse is defensive', () => {
    const f = facts();
    f.sewers[0].runLabel = 'MH 10-MH 9';
    const out = applyEndpointReads(f, [{ from: 'MH 8', to: 'MH 9', lengthM: 15.15, diameterMm: 375, system: 'STM' }]);
    expect(out.facts.sewers[0].runLabel).toBe('MH 10-MH 9');
    expect(parseEndpointResponse({ runs: [{ from: 'MH 1', to: 'MH 1' }, { from: 'MH 1', to: 'PL', lengthM: 9, diameterMm: 375, system: 'STM' }, 'junk'] })).toHaveLength(1);
    expect(parseEndpointResponse(null)).toEqual([]);
  });
});
