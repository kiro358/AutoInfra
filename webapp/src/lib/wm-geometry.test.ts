import { describe, it, expect } from 'vitest';
import {
  calibrate, deriveWmLengths, planTiles, stitchTilePoint, agreeSightings,
  applyWmGeometry, wmGeometryNeeded, polylineLength,
} from './wm-geometry';
import type { TakeoffFacts } from './types';

const ref = (label: string, stated: number, drawn: number) => ({
  label, statedLengthM: stated, points: [{ x: 0, y: 0 }, { x: drawn, y: 0 }],
});

describe('S12 calibration gates', () => {
  it('withholds with fewer than 2 references', () => {
    expect(calibrate([ref('MH1-MH2', 10, 100)])).toBeNull();
    expect(calibrate([])).toBeNull();
  });
  it('prices at spread <=7%', () => {
    const m = deriveWmLengths(
      [{ diameterMm: 150, points: [{ x: 0, y: 0 }, { x: 430, y: 0 }] }],
      [ref('MH8-CBMH6 24.25m', 24.25, 242.5), ref('MH9-MH8 9.05m', 9.05, 93)],
    );
    expect(m).toHaveLength(1);
    expect(m[0].tier).toBe('priced');
    expect(m[0].lengthM).toBe(43);
  });
  it('flags uncertainty at 7-15% spread', () => {
    const m = deriveWmLengths(
      [{ diameterMm: 150, points: [{ x: 0, y: 0 }, { x: 430, y: 0 }] }],
      [ref('A', 10, 100), ref('B', 10, 112)],
    );
    expect(m[0].tier).toBe('priced-uncertain');
  });
  it('withholds beyond 15% spread', () => {
    expect(calibrate([ref('A', 10, 100), ref('B', 10, 130)])).toBeNull();
  });
  it('rounds derived length UP', () => {
    const m = deriveWmLengths(
      [{ diameterMm: 50, points: [{ x: 0, y: 0 }, { x: 355, y: 0 }] }],
      [ref('A', 10, 100), ref('B', 20, 201)],
    );
    expect(m[0].rawLengthM).toBeGreaterThan(35);
    expect(m[0].lengthM).toBe(36);
  });
  it('rejects nonsense routes', () => {
    const refs = [ref('A', 10, 100), ref('B', 10, 101)];
    expect(deriveWmLengths([{ diameterMm: 150, points: [{ x: 0, y: 0 }] }], refs)).toHaveLength(0);
    expect(deriveWmLengths([{ diameterMm: 150, points: [{ x: 0, y: 0 }, { x: 5, y: 0 }] }], refs)).toHaveLength(0);
  });
});

describe('S12 tile stitch', () => {
  const plan = planTiles(792, 612, 600, 1600, 160); // Keele letter @600dpi
  it('plans 20 tiles for Keele letter', () => {
    expect(plan.cols * plan.rows).toBe(20);
  });
  it('stitches normalized points to page px', () => {
    const p = stitchTilePoint(plan, 0, 0.5, 0.5);
    expect(p).toEqual({ x: 800, y: 800 });
  });
  it('rejects out-of-tile coordinates', () => {
    expect(stitchTilePoint(plan, 0, 1.2, 0.5)).toBeNull();
    expect(stitchTilePoint(plan, 99, 0.5, 0.5)).toBeNull();
    expect(stitchTilePoint(plan, 0, NaN, 0.5)).toBeNull();
  });
  it('overlap sightings must agree', () => {
    expect(agreeSightings([{ x: 100, y: 100 }, { x: 110, y: 105 }], 50)).not.toBeNull();
    expect(agreeSightings([{ x: 100, y: 100 }, { x: 400, y: 100 }], 50)).toBeNull();
  });
  it('polyline sums segments', () => {
    expect(polylineLength([{ x: 0, y: 0 }, { x: 3, y: 4 }, { x: 3, y: 9 }])).toBe(10);
  });
});

function facts(wmLength: number): TakeoffFacts {
  return {
    projectName: 'T', jobNumber: '', date: '', structures: [], catchbasins: [], sewers: [],
    watermain: [{ sizeAndType: '150mm', length: wmLength, pipeDiameter: 150, ocSc: null, avgCover: null }],
    watermainSpecials: [], watermainValves: [], confidence: 1, warnings: [],
    withheld: [{ entity: '150mm', field: 'length', kind: 'withheld', question: 'blank', defaultApplied: null }],
  };
}

describe('S12 apply', () => {
  const measurement = {
    diameterMm: 150, lengthM: 43, rawLengthM: 42.6, tier: 'priced' as const,
    calibrationSpread: 0.03, references: ['MH8-CBMH6 24.25m', 'MH9-MH8 9.05m'],
    routeVertices: 4, specials: [{ name: '150mm bend', quantity: 3 }], bends: 2,
  };
  it('fills blank length with AUDIT provenance, replaces question', () => {
    const out = applyWmGeometry(facts(0), [measurement], 'B-tile-grounding');
    expect(out.fired).toBe(1);
    expect(out.facts.watermain[0].length).toBe(43);
    expect(out.facts.watermainSpecials).toHaveLength(1);
    const derived = out.facts.withheld!.filter((w) => w.kind === 'derived');
    expect(derived).toHaveLength(1);
    expect(derived[0].question).toContain('MH8-CBMH6');
    expect(out.facts.withheld!.some((w) => w.kind === 'withheld' && w.field === 'length')).toBe(false);
  });
  it('stated length beats derived', () => {
    const out = applyWmGeometry(facts(40), [measurement], 'B-tile-grounding');
    expect(out.fired).toBe(0);
    expect(out.facts.watermain[0].length).toBe(40);
  });
  it('ambiguous duplicate diameters withhold', () => {
    const f = facts(0);
    f.watermain.push({ sizeAndType: '150mm PVC', length: 0, pipeDiameter: 150, ocSc: null, avgCover: null });
    expect(applyWmGeometry(f, [measurement], 'A-text-anchors').fired).toBe(0);
  });
  it('bend disagreement flags', () => {
    const out = applyWmGeometry(facts(0), [{ ...measurement, bends: 7 }], 'B-tile-grounding');
    expect(out.facts.warnings!.some((w) => w.includes('bend count'))).toBe(true);
  });
  it('needed only when a WM length is blank', () => {
    expect(wmGeometryNeeded(facts(0))).toBe(true);
    expect(wmGeometryNeeded(facts(43))).toBe(false);
  });
});
