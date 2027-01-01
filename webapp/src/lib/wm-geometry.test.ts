import { describe, it, expect } from 'vitest';
import {
  calibrate, deriveWmLengths, deriveWmLengthsDetailed, planTiles, stitchTilePoint,
  agreeSightings, applyWmGeometry, wmGeometryNeeded, polylineLength, cleanPolyline,
  selectReferenceCandidates, verifiedReferenceLength, parseWmGeometryResponse,
  routeOverlapFraction,
} from './wm-geometry';
import type { TakeoffFacts } from './types';

const ref = (label: string, stated: number, drawn: number) => ({
  label, statedLengthM: stated, points: [{ x: 0, y: 0 }, { x: drawn, y: 0 }],
});
// 3 refs at 10 units/m, spread ~1%
const refs3 = [ref('A 25m', 25, 250), ref('B 18m', 18, 182), ref('C 16m', 16, 159)];

describe('S12 v2 calibration gates', () => {
  it('withholds with fewer than 3 references', () => {
    expect(calibrate([ref('A', 25, 250), ref('B', 18, 180)])).toBeNull();
    expect(calibrate([])).toBeNull();
  });
  it('withholds short references (<10m)', () => {
    expect(calibrate([ref('A', 9, 90), ref('B', 18, 180), ref('C', 16, 160)])).toBeNull();
  });
  it('prices at spread <=7% with >=3 refs', () => {
    const m = deriveWmLengths(
      [{ diameterMm: 150, points: [{ x: 0, y: 0 }, { x: 430, y: 0 }] }],
      refs3,
    );
    expect(m).toHaveLength(1);
    expect(m[0].lengthM).toBe(43);
    expect(m[0].calibrationSpread).toBeLessThanOrEqual(0.07);
  });
  it('withholds at 7-15% spread (priced-uncertain tier dropped)', () => {
    // scales 10, 10, 11.2 -> spread 12%: v1 priced this; v2 withholds.
    expect(calibrate([ref('A', 10, 100), ref('B', 10, 100), ref('C', 10, 112)])).toBeNull();
  });
  it('one outlier drop only when >=3 refs remain', () => {
    const four = [ref('A', 10, 100), ref('B', 10, 101), ref('C', 10, 99), ref('D', 10, 130)];
    const c = calibrate(four);
    expect(c).not.toBeNull();
    expect(c!.references).toHaveLength(3);
  });
  it('rounds derived length UP', () => {
    const m = deriveWmLengths(
      [{ diameterMm: 50, points: [{ x: 0, y: 0 }, { x: 355, y: 0 }] }],
      refs3,
    );
    expect(m[0].lengthM).toBe(36);
  });
  it('rejects nonsense routes', () => {
    expect(deriveWmLengths([{ diameterMm: 150, points: [{ x: 0, y: 0 }] }], refs3)).toHaveLength(0);
    expect(deriveWmLengths([{ diameterMm: 150, points: [{ x: 0, y: 0 }, { x: 5, y: 0 }] }], refs3)).toHaveLength(0);
  });
});

describe('S12 v2 fact-verified references', () => {
  function factsWithSewers(): TakeoffFacts {
    return {
      projectName: 'T', jobNumber: '', date: '', structures: [], catchbasins: [],
      sewers: [
        { runLabel: 'CBMH6-MH8', isLineItem: false, length: 25, pipeDiameter: 375, typeClass: null, slope: null, depth: null },
        { runLabel: 'MH5-CBMH6', isLineItem: false, length: 18, pipeDiameter: 300, typeClass: null, slope: null, depth: null },
        { runLabel: 'MH9-CTL11', isLineItem: false, length: 16, pipeDiameter: 375, typeClass: null, slope: null, depth: null },
        { runLabel: 'short', isLineItem: false, length: 8, pipeDiameter: 200, typeClass: null, slope: null, depth: null },
        { runLabel: 'dup', isLineItem: false, length: 25, pipeDiameter: 375, typeClass: null, slope: null, depth: null },
      ],
      watermain: [], watermainSpecials: [], watermainValves: [], confidence: 1, warnings: [],
    } as TakeoffFacts;
  }
  it('candidates are longest fact runs >=10m, deduped', () => {
    const c = selectReferenceCandidates(factsWithSewers());
    expect(c.map((x) => x.factLengthM)).toEqual([25, 18, 16]);
  });
  it('exact read verified inside rounding window, hallucination rejected', () => {
    const c = selectReferenceCandidates(factsWithSewers())[0];
    expect(verifiedReferenceLength(c, 24.25)).toBe(24.25);
    expect(verifiedReferenceLength(c, 31)).toBeNull();
    expect(verifiedReferenceLength(c, undefined)).toBe(24.5);
  });
  it('parser rejects references not in the candidate set', () => {
    const plan = planTiles(792, 612, 600, 1600, 160);
    const candidates = selectReferenceCandidates(factsWithSewers());
    const out = parseWmGeometryResponse({
      references: [
        { ref: 0, statedLengthM: 24.25, points: [{ tile: 1, x: 0.1, y: 0.1 }, { tile: 2, x: 0.9, y: 0.1 }] },
        { ref: 99, statedLengthM: 40, points: [{ tile: 1, x: 0.1, y: 0.2 }, { tile: 2, x: 0.9, y: 0.2 }] },
        { ref: 1, statedLengthM: 55, points: [{ tile: 1, x: 0.1, y: 0.3 }, { tile: 2, x: 0.9, y: 0.3 }] },
      ],
      routes: [],
    }, plan, candidates);
    expect(out.references).toHaveLength(1);
    expect(out.references[0].verified).toBe(true);
    expect(out.rejectedReferences).toBe(2);
  });
});

describe('S12 v2 tee-aware duplicate guard', () => {
  const line = (y: number) => [{ x: 0, y }, { x: 430, y }];
  it('identical routes with no tee: smaller diameter withheld', () => {
    const out = deriveWmLengthsDetailed([
      { diameterMm: 150, points: line(0) },
      { diameterMm: 50, points: line(0) },
    ], refs3);
    expect(out.measurements.map((m) => m.diameterMm)).toEqual([150]);
    expect(out.withheldRoutes[0].diameterMm).toBe(50);
    expect(out.withheldRoutes[0].reason).toContain('copy-paste');
  });
  it('withholds smaller diameter even when larger trace is shorter (Keele run2)', () => {
    const out = deriveWmLengthsDetailed([
      { diameterMm: 150, points: [{ x: 0, y: 0 }, { x: 340, y: 0 }] },
      { diameterMm: 50, points: [{ x: 0, y: 0 }, { x: 360, y: 0 }] },
    ], refs3);
    expect(out.measurements.map((m) => m.diameterMm)).toEqual([150]);
    expect(out.withheldRoutes[0].diameterMm).toBe(50);
  });
  it('equal lengths WITH tee at connection price (parallel lines)', () => {
    const nodes = (endKind: 'building-entry') => [
      { kind: 'connection' as const, point: { x: 0, y: 0 } },
      { kind: 'tee' as const, label: '150x50 tee', point: { x: 0, y: 0 } },
      { kind: endKind, point: { x: 430, y: 0 } },
    ];
    const out = deriveWmLengthsDetailed([
      { diameterMm: 150, points: line(0), nodes: nodes('building-entry') },
      { diameterMm: 50, points: line(0), nodes: nodes('building-entry') },
    ], refs3);
    expect(out.measurements).toHaveLength(2);
    expect(out.measurements.every((m) => m.lengthM === 43)).toBe(true);
    expect(out.measurements[0].teeExplained).toBe(true);
  });
  it('PR92 branch truncation: full-route 50mm trace prices tee->entry only (Keele 43/36)', () => {
    const nodes = () => [
      { kind: 'connection' as const, point: { x: 0, y: 0 } },
      { kind: 'tee' as const, label: '150x50 tee', point: { x: 70, y: 0 } },
      { kind: 'building-entry' as const, point: { x: 430, y: 0 } },
    ];
    const out = deriveWmLengthsDetailed([
      { diameterMm: 150, points: line(0), nodes: nodes() },
      { diameterMm: 50, points: line(0), nodes: nodes() },
    ], refs3);
    expect(out.measurements.map((m) => [m.diameterMm, m.lengthM])).toEqual([[150, 43], [50, 36]]);
    const m50 = out.measurements.find((m) => m.diameterMm === 50)!;
    expect(m50.branchTruncatedM).toBe(7);
    expect(m50.sharedLengthM).toBe(7);
  });
  it('Keele shape: shared segment + shorter 50mm branch prices both', () => {
    const out = deriveWmLengthsDetailed([
      {
        diameterMm: 150, points: [{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 430, y: 0 }],
        nodes: [
          { kind: 'connection', point: { x: 0, y: 0 } },
          { kind: 'tee', label: '150x50 tee', point: { x: 300, y: 0 } },
          { kind: 'building-entry', point: { x: 430, y: 0 } },
        ],
      },
      {
        diameterMm: 50, points: [{ x: 300, y: 0 }, { x: 300, y: 360 }],
        nodes: [
          { kind: 'tee', label: '150x50 tee', point: { x: 300, y: 0 } },
          { kind: 'riser', point: { x: 300, y: 360 } },
        ],
      },
    ], refs3);
    expect(out.measurements.map((m) => [m.diameterMm, m.lengthM])).toEqual([[150, 43], [50, 36]]);
  });
  it('unresolved endpoints withhold (partial trace)', () => {
    const out = deriveWmLengthsDetailed([{
      diameterMm: 150, points: line(0),
      nodes: [
        { kind: 'point', point: { x: 0, y: 0 } },
        { kind: 'bend', point: { x: 430, y: 0 } },
      ],
    }], refs3);
    expect(out.measurements).toHaveLength(0);
    expect(out.withheldRoutes[0].reason).toContain('unresolved route endpoints');
  });
  it('duplicate diameter routes withhold', () => {
    const out = deriveWmLengthsDetailed([
      { diameterMm: 150, points: line(0) },
      { diameterMm: 150, points: line(50) },
    ], refs3);
    expect(out.measurements).toHaveLength(0);
  });
  it('overlap fraction measures shared length', () => {
    expect(routeOverlapFraction(line(0), line(0), 20)).toBe(1);
    expect(routeOverlapFraction(line(0), line(500), 20)).toBe(0);
  });
});

describe('S12 tile stitch + hygiene', () => {
  const plan = planTiles(792, 612, 600, 1600, 160); // Keele letter @600dpi
  it('plans 20 tiles for Keele letter', () => {
    expect(plan.cols * plan.rows).toBe(20);
  });
  it('stitches normalized points to page px', () => {
    expect(stitchTilePoint(plan, 0, 0.5, 0.5)).toEqual({ x: 800, y: 800 });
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
  it('cleanPolyline drops repeats and backtrack spurs', () => {
    const pts = [
      { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 101, y: 0 },
      { x: 200, y: 0 }, { x: 105, y: 0 }, { x: 300, y: 0 },
    ];
    const cleaned = cleanPolyline(pts, 5);
    expect(polylineLength(cleaned)).toBeLessThan(320);
    expect(cleaned[cleaned.length - 1]).toEqual({ x: 300, y: 0 });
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
    diameterMm: 150, lengthM: 43, rawLengthM: 42.6,
    calibrationSpread: 0.03, references: ['CBMH6-MH8 375mm 24.25m', 'MH5-CBMH6 300mm 17.5m', 'MH9-CTL11 375mm 15.5m'],
    routeVertices: 5, specials: [{ name: '150mm bend', quantity: 3 }], bends: 4,
  };
  it('fills blank length with AUDIT provenance, replaces question', () => {
    const out = applyWmGeometry(facts(0), [measurement], 'B-tile-grounding');
    expect(out.fired).toBe(1);
    expect(out.facts.watermain[0].length).toBe(43);
    expect(out.facts.watermainSpecials).toHaveLength(1);
    const derived = out.facts.withheld!.filter((w) => w.kind === 'derived');
    expect(derived).toHaveLength(1);
    expect(derived[0].question).toContain('CBMH6-MH8');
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
  it('bend count within corpus tolerance (1-2x direction changes) does not flag', () => {
    // 5 vertices = 3 direction changes; desired bends 4-6 plausible (45 pairs)
    const out = applyWmGeometry(facts(0), [{ ...measurement, bends: 6 }], 'B-tile-grounding');
    expect(out.facts.warnings!.some((w) => w.includes('bend count'))).toBe(false);
  });
  it('bend count far outside tolerance flags', () => {
    const out = applyWmGeometry(facts(0), [{ ...measurement, bends: 12 }], 'B-tile-grounding');
    expect(out.facts.warnings!.some((w) => w.includes('bend count'))).toBe(true);
  });
  it('needed only when a WM length is blank', () => {
    expect(wmGeometryNeeded(facts(0))).toBe(true);
    expect(wmGeometryNeeded(facts(43))).toBe(false);
  });
});
