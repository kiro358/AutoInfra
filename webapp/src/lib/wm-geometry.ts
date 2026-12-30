/**
 * S12 — watermain geometry specialist (PR77, design pr76_evidence.md).
 *
 * WM diameters/specials are labelled on drawings; lengths usually are not
 * printed. This module derives a length from drawn geometry ONLY when the
 * sheet calibrates against >=2 length-labelled reference runs on the same
 * sheet (the SME scale-off method): spread <=7% prices, 7-15% prices with a
 * loud uncertainty flag, anything else withholds + flags (today's behaviour).
 * Stated length always beats derived. Every derived length carries its
 * calibration provenance into the AUDIT sheet via a 'derived' withheld item.
 * Kill switch: DISABLE_WM_GEOMETRY (registry S12-wm-geometry).
 *
 * Two measurement routes feed this core:
 *  - Route A (text/vector sheets): positioned-text anchors (text-takeoff).
 *  - Route B (raster sheets): per-tile vision coordinate grounding from a
 *    dedicated geometry pass (extraction.ts), stitched tile->page here.
 * Whole-sheet grounding is proven bad (pr76 prototype) and never used.
 */
import type { TakeoffFacts, WatermainFact, WithheldItem } from './types';
import { isSpecialistDisabled } from './specialists';

export const WM_GEOMETRY_ID = 'S12-wm-geometry' as const;
export const WM_CALIB_PRICE_SPREAD = 0.07;
export const WM_CALIB_FLAG_SPREAD = 0.15;
/** Firing budget: at most this many crop/grounding tiles per job beyond the
 *  single geometry pass page (specials verification). */
export const WM_GEOMETRY_MAX_CROP_TILES = 6;

export interface GeoPoint { x: number; y: number }

/** A length-labelled run whose drawn endpoints/nodes were located. */
export interface ReferenceRun {
  label: string;
  statedLengthM: number;
  points: GeoPoint[];
}

/** A watermain route traced as an ordered polyline in page coordinates. */
export interface WmRoute {
  diameterMm: number;
  points: GeoPoint[];
  /** Fitting counts read on the same pass (specials verification). */
  specials?: { name: string; quantity: number }[];
  bends?: number | null;
}

export interface WmMeasurement {
  diameterMm: number;
  /** Derived length, rounded UP to nearest metre (SME convention). */
  lengthM: number;
  rawLengthM: number;
  tier: 'priced' | 'priced-uncertain';
  calibrationSpread: number;
  references: string[];
  routeVertices: number;
  specials?: { name: string; quantity: number }[];
  bends?: number | null;
}

export interface Calibration {
  unitsPerMetre: number;
  spread: number;
  references: string[];
}

export function polylineLength(points: GeoPoint[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return total;
}

/**
 * Per-sheet scale calibration from length-labelled reference runs.
 * Returns null (withhold) with <2 usable references or spread >15%.
 */
export function calibrationReport(references: ReferenceRun[]): { usable: number; spread: number | null } {
  const usable = references.filter(
    (r) => r.statedLengthM > 0 && r.points.length >= 2 && polylineLength(r.points) > 0,
  );
  if (usable.length < 2) return { usable: usable.length, spread: null };
  const scales = usable.map((r) => polylineLength(r.points) / r.statedLengthM).sort((a, b) => a - b);
  const mid = Math.floor(scales.length / 2);
  const median = scales.length % 2 ? scales[mid] : (scales[mid - 1] + scales[mid]) / 2;
  return { usable: usable.length, spread: median > 0 ? (scales[scales.length - 1] - scales[0]) / median : null };
}

export function calibrate(references: ReferenceRun[]): Calibration | null {
  const usable = references.filter(
    (r) => r.statedLengthM > 0 && r.points.length >= 2 && polylineLength(r.points) > 0,
  );
  if (usable.length < 2) return null;
  const withScale = usable.map((r) => ({ r, scale: polylineLength(r.points) / r.statedLengthM }));
  const evaluate = (set: typeof withScale) => {
    const scales = set.map((x) => x.scale).sort((a, b) => a - b);
    const mid = Math.floor(scales.length / 2);
    const median = scales.length % 2 ? scales[mid] : (scales[mid - 1] + scales[mid]) / 2;
    const spread = median > 0 ? (scales[scales.length - 1] - scales[0]) / median : Infinity;
    return { median, spread };
  };
  let set = withScale;
  let { median, spread } = evaluate(set);
  // One outlier reference (mis-grounded endpoint) must not veto the sheet:
  // with >=3 references, drop the scale farthest from the median once and
  // re-gate. Provenance lists only the references actually used.
  if (spread > WM_CALIB_FLAG_SPREAD && set.length >= 3) {
    const worst = [...set].sort((a, b) => Math.abs(b.scale - median) - Math.abs(a.scale - median))[0];
    const reduced = set.filter((x) => x !== worst);
    const retry = evaluate(reduced);
    if (retry.spread <= WM_CALIB_FLAG_SPREAD) { set = reduced; median = retry.median; spread = retry.spread; }
  }
  if (!(median > 0) || spread > WM_CALIB_FLAG_SPREAD) return null;
  return { unitsPerMetre: median, spread, references: set.map((x) => x.r.label) };
}

/** Derive WM lengths from traced routes under a sheet calibration. */
export function deriveWmLengths(routes: WmRoute[], references: ReferenceRun[]): WmMeasurement[] {
  const calib = calibrate(references);
  if (!calib) return [];
  const out: WmMeasurement[] = [];
  for (const route of routes) {
    if (route.points.length < 2 || !(route.diameterMm > 0)) continue;
    const drawn = polylineLength(route.points);
    if (!(drawn > 0)) continue;
    const raw = drawn / calib.unitsPerMetre;
    // Sanity bounds: a derived WM under 2m or over 2000m is a tracing error,
    // not a watermain — withhold rather than price nonsense.
    if (raw < 2 || raw > 2000) continue;
    out.push({
      diameterMm: route.diameterMm,
      lengthM: Math.ceil(raw),
      rawLengthM: raw,
      tier: calib.spread <= WM_CALIB_PRICE_SPREAD ? 'priced' : 'priced-uncertain',
      calibrationSpread: calib.spread,
      references: calib.references,
      routeVertices: route.points.length,
      specials: route.specials,
      bends: route.bends ?? null,
    });
  }
  return out;
}

// --- Tile -> page stitch (Route B) -------------------------------------------

export interface TilePlan {
  pageWidthPx: number;
  pageHeightPx: number;
  tilePx: number;
  overlapPx: number;
  cols: number;
  rows: number;
}

export function planTiles(pageWidthPt: number, pageHeightPt: number, dpi: number, tilePx: number, overlapPx: number): TilePlan {
  const pageWidthPx = Math.ceil(pageWidthPt * (dpi / 72));
  const pageHeightPx = Math.ceil(pageHeightPt * (dpi / 72));
  const step = Math.max(1, tilePx - overlapPx);
  return {
    pageWidthPx, pageHeightPx, tilePx, overlapPx,
    cols: Math.max(1, Math.ceil((pageWidthPx - overlapPx) / step)),
    rows: Math.max(1, Math.ceil((pageHeightPx - overlapPx) / step)),
  };
}

/** Origin (page px) of 0-based tile index in row-major order; mirrors rasterize.ts. */
export function tileOrigin(plan: TilePlan, tileIndex: number): GeoPoint {
  const step = Math.max(1, plan.tilePx - plan.overlapPx);
  const r = Math.floor(tileIndex / plan.cols);
  const c = tileIndex % plan.cols;
  return {
    x: Math.min(c * step, Math.max(0, plan.pageWidthPx - plan.tilePx)),
    y: Math.min(r * step, Math.max(0, plan.pageHeightPx - plan.tilePx)),
  };
}

/**
 * Stitch a tile-normalized point (0..1 within the tile image) to page px.
 * Returns null when the point falls outside the tile — a hallucinated
 * coordinate must never enter a measurement.
 */
export function stitchTilePoint(plan: TilePlan, tileIndex: number, nx: number, ny: number): GeoPoint | null {
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 1 || ny < 0 || ny > 1) return null;
  if (tileIndex < 0 || tileIndex >= plan.cols * plan.rows) return null;
  const origin = tileOrigin(plan, tileIndex);
  const sw = Math.min(plan.tilePx, plan.pageWidthPx - origin.x);
  const sh = Math.min(plan.tilePx, plan.pageHeightPx - origin.y);
  return { x: origin.x + nx * sw, y: origin.y + ny * sh };
}

/**
 * Overlap agreement: duplicate sightings of one node from overlapping tiles
 * must agree within tolerance (page px); disagreement = suspect, dropped.
 */
export function agreeSightings(points: GeoPoint[], tolerancePx: number): GeoPoint | null {
  if (points.length === 0) return null;
  const cx = points.reduce((a, p) => a + p.x, 0) / points.length;
  const cy = points.reduce((a, p) => a + p.y, 0) / points.length;
  for (const p of points) {
    if (Math.hypot(p.x - cx, p.y - cy) > tolerancePx) return null;
  }
  return { x: cx, y: cy };
}

// --- Applying measurements to facts ------------------------------------------

export interface WmGeometryOutcome {
  facts: TakeoffFacts;
  fired: number;
  detail: Record<string, number>;
}

/** WM incomplete = a diameter fact with no stated length, or no WM at all
 *  while specials/valves exist. Stated lengths are never touched. */
export function wmGeometryNeeded(facts: TakeoffFacts): boolean {
  if (isSpecialistDisabled(WM_GEOMETRY_ID)) return false;
  return facts.watermain.some((w) => !(w.length > 0));
}

/**
 * Fill blank WM lengths from measurements (unique diameter match only —
 * two blank facts of one diameter is ambiguous and stays withheld), add
 * missing specials from the same pass, cross-check bend counts against
 * route vertices (disagreement flags, never invents), and record AUDIT
 * provenance for every derived value. Pure: returns new facts.
 */
export function applyWmGeometry(
  facts: TakeoffFacts,
  measurements: WmMeasurement[],
  route: 'A-text-anchors' | 'B-tile-grounding',
): WmGeometryOutcome {
  if (isSpecialistDisabled(WM_GEOMETRY_ID) || measurements.length === 0) {
    return { facts, fired: 0, detail: {} };
  }
  const withheld: WithheldItem[] = [...(facts.withheld ?? [])];
  const warnings: string[] = [...(facts.warnings ?? [])];
  let fired = 0;

  const watermain: WatermainFact[] = facts.watermain.map((w) => ({ ...w }));
  const specials = [...(facts.watermainSpecials ?? [])];

  for (const m of measurements) {
    const blanks = watermain.filter((w) => w.pipeDiameter === m.diameterMm && !(w.length > 0));
    const existing = watermain.filter((w) => w.pipeDiameter === m.diameterMm);
    if (blanks.length > 1) continue; // ambiguity withholds
    if (blanks.length === 0 && existing.length > 0) continue; // stated beats derived
    // No fact at all for this diameter: the traced+calibrated route is the
    // evidence the main exists (Keele 50mm service) — form it, labelled.
    const target = blanks[0] ?? {
      sizeAndType: `${m.diameterMm}mm`, length: 0, pipeDiameter: m.diameterMm,
      ocSc: null, avgCover: null,
    };
    if (blanks.length === 0) watermain.push(target);
    target.length = m.lengthM;
    target.source = {
      method: 'derived',
      evidence: `S12 ${route}: route ${m.routeVertices} vertices, calibration spread ${(m.calibrationSpread * 100).toFixed(1)}% from ${m.references.join(', ')}`,
      producer: WM_GEOMETRY_ID,
    };
    fired++;
    // Replace the blank-length question with derivation provenance.
    for (let i = withheld.length - 1; i >= 0; i--) {
      if (withheld[i].entity === target.sizeAndType && withheld[i].field === 'length' && withheld[i].kind === 'withheld') {
        withheld.splice(i, 1);
      }
    }
    withheld.push({
      entity: target.sizeAndType,
      field: 'length',
      kind: 'derived',
      question:
        `Length of the ${target.sizeAndType} watermain derived by scaling the drawn route ` +
        `(${route === 'A-text-anchors' ? 'text-layer anchors' : 'per-tile coordinate grounding'}), ` +
        `calibrated against ${m.references.join(', ')} (spread ${(m.calibrationSpread * 100).toFixed(1)}%). ` +
        `Raw ${m.rawLengthM.toFixed(1)}m, rounded up to ${m.lengthM}m.` +
        (m.tier === 'priced-uncertain'
          ? ' UNCERTAIN: calibration spread exceeds 7% — verify this length against the plan before relying on it.'
          : ''),
      defaultApplied: { value: m.lengthM, source: `derived: S12 WM geometry (${route})` },
    });
    if (m.tier === 'priced-uncertain') {
      warnings.push(
        `S12 WM geometry: ${target.sizeAndType} length ${m.lengthM}m derived with ${(m.calibrationSpread * 100).toFixed(1)}% calibration spread — verify against the plan.`,
      );
    }
    // Specials from the same pass: add only families not already captured.
    for (const sp of m.specials ?? []) {
      if (!(sp.quantity > 0) || !sp.name.trim()) continue;
      const exists = specials.some((s) => s.specialName.toLowerCase() === sp.name.trim().toLowerCase());
      if (!exists) specials.push({ specialName: sp.name.trim(), quantity: sp.quantity });
    }
    // Bend cross-check: route vertices-2 interior bends vs counted bends.
    if (m.bends != null && Math.abs(m.bends - Math.max(0, m.routeVertices - 2)) > 1) {
      warnings.push(
        `S12 WM geometry: ${target.sizeAndType} bend count (${m.bends}) disagrees with traced route bends (${Math.max(0, m.routeVertices - 2)}) — verify specials against the plan.`,
      );
    }
  }

  if (fired === 0) return { facts, fired: 0, detail: {} };
  return {
    facts: { ...facts, watermain, watermainSpecials: specials, withheld, warnings },
    fired,
    detail: Object.fromEntries(
      measurements.map((m) => [`derived_${m.diameterMm}mm_m`, m.lengthM]),
    ),
  };
}

// --- Route B geometry-pass prompt + parser -----------------------------------

export function buildWmGeometryPrompt(projectName: string, page: number, tileCount: number, cols: number, rows: number): string {
  return [
    `You are measuring watermain geometry on sheet page ${page} of the civil servicing drawing for "${projectName}".`,
    `The ${tileCount} images are overlapping high-resolution TILES of ONE sheet in row-major order (${cols} columns x ${rows} rows), numbered 1 to ${tileCount}.`,
    '',
    'TASK 1 — REFERENCE RUNS: find THREE OR FOUR of the LONGEST PROPOSED storm/sanitary pipe runs whose callout states a length (e.g. "24.25m-300mmØ STM"). For each, give the label, the stated length in metres, and the drawn endpoints of that run as points. Each point: {"tile": tile number where you see it, "x": 0..1 across that tile, "y": 0..1 down that tile}. Point at the structure centres / pipe ends, not at the text. The endpoint distance must span the FULL stated run — if the two structures are far apart on the sheet, the points must be far apart.',
    'TASK 2 — WATERMAIN ROUTES: trace each PROPOSED watermain (fire line / domestic service) by diameter, COMPLETE from the street connection / tapping point to the building entry — the route usually crosses several tiles and is much longer than the segment beside its label. Follow the drawn line across tile boundaries; give ordered points along the pipe centreline at the start, at EVERY bend, at every tile crossing, and at the end, in the same {"tile","x","y"} form. A route with only 2-3 points is almost certainly incomplete — re-trace it end to end. Separate diameters (e.g. 150 fire line vs 50 domestic) are separate routes; trace BOTH. Count bends, and count fittings you can actually see (bends, tees, valves, hydrants, risers, One Locks) as specials with names like "150mm bend", "150x50 tee", "valve", "hydrant", "riser", "One Lock".',
    '',
    'RULES: Only proposed (not EX/existing, not BY CITY) pipework. Never invent a point you cannot see; omit a route or reference you cannot trace confidently. Coordinates must fall inside the tile named. Do not estimate lengths in metres — geometry only.',
    '',
    'Return ONLY JSON:',
    '{"references":[{"label":"MH8-CBMH6","statedLengthM":24.25,"points":[{"tile":3,"x":0.4,"y":0.6},{"tile":4,"x":0.2,"y":0.55}]}],"routes":[{"diameterMm":150,"points":[{"tile":2,"x":0.1,"y":0.8},{"tile":3,"x":0.5,"y":0.8}],"bends":1,"specials":[{"name":"150mm bend","quantity":1}]}]}',
  ].join('\n');
}

interface RawPoint { tile?: unknown; x?: unknown; y?: unknown }

function stitchRawPoints(raw: unknown, plan: TilePlan): GeoPoint[] {
  if (!Array.isArray(raw)) return [];
  const out: GeoPoint[] = [];
  for (const p of raw as RawPoint[]) {
    const tile = Number(p?.tile);
    const pt = stitchTilePoint(plan, tile - 1, Number(p?.x), Number(p?.y));
    if (pt) out.push(pt);
  }
  return out;
}

/** Parse + stitch a geometry-pass response. Anything malformed drops out;
 *  calibration gates in deriveWmLengths decide what may price. */
export function parseWmGeometryResponse(
  raw: unknown,
  plan: TilePlan,
): { references: ReferenceRun[]; routes: WmRoute[] } {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const references: ReferenceRun[] = [];
  if (Array.isArray(obj.references)) {
    for (const r of obj.references as Record<string, unknown>[]) {
      const points = stitchRawPoints(r?.points, plan);
      const stated = Number(r?.statedLengthM);
      if (points.length >= 2 && stated > 0) {
        references.push({ label: String(r?.label ?? 'reference') + ` ${stated}m`, statedLengthM: stated, points });
      }
    }
  }
  const routes: WmRoute[] = [];
  if (Array.isArray(obj.routes)) {
    for (const r of obj.routes as Record<string, unknown>[]) {
      const points = stitchRawPoints(r?.points, plan);
      const diameterMm = Number(r?.diameterMm);
      if (points.length >= 2 && diameterMm > 0) {
        routes.push({
          diameterMm,
          points,
          bends: Number.isFinite(Number(r?.bends)) ? Number(r.bends) : null,
          specials: Array.isArray(r?.specials)
            ? (r.specials as Record<string, unknown>[])
                .map((sp) => ({ name: String(sp?.name ?? ''), quantity: Number(sp?.quantity) }))
                .filter((sp) => sp.name && sp.quantity > 0)
            : undefined,
        });
      }
    }
  }
  return { references, routes };
}
