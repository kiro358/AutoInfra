/**
 * S12 — watermain geometry specialist (PR77 design pr76; PR90 v2 audit
 * pr90_work/audit.md).
 *
 * WM diameters/specials are labelled on drawings; lengths usually are not
 * printed. This module derives a length from drawn geometry ONLY when the
 * sheet calibrates against >=3 FACT-VERIFIED length-labelled reference
 * runs on the same sheet (the SME scale-off method, Q18): references are
 * selected from extracted sewer facts, the model only grounds their drawn
 * polyline and reads the exact stated length, and code rejects any read
 * that does not match the fact (diameter + length window). Calibration
 * spread <=7% prices; >7% withholds + flags. The v1 priced-uncertain
 * tier (7-15%) is dropped: it was the de-facto operating tier on Keele
 * (10.4-13.7% every Hydrogen run) and priced a wrong diameter split.
 * Stated length always beats derived. Every derived length carries its
 * calibration provenance into the AUDIT sheet via a 'derived' withheld
 * item. Kill switch: DISABLE_WM_GEOMETRY (registry S12-wm-geometry);
 * Route B additionally behind the perf-wins gate.
 *
 * v2 route model (S14 endpoint-capture mould, fail-closed):
 *  - Routes are endpoint-anchored node sequences (connection / tapping
 *    sleeve -> valve chamber -> BFP -> tee -> bends -> building entry /
 *    riser). A route prices only if its first/last nodes resolve to a
 *    known terminus kind or a captured special/structure, and the
 *    diameter is unique among returned routes.
 *  - Shared trench is explicit: fire/domestic commonly share one trench
 *    (12/20 corpus multi-pipe projects have exact equal-length pairs),
 *    so equality is NOT rejected blanket. The duplicate guard fires only
 *    when two diameter polylines overlap >80% AND no tee/branch node
 *    explains it (tee at/near the shared end, or a branch segment after
 *    a tee node): then the smaller-diameter length is withheld + flagged
 *    rather than pricing a copy-paste trace twice. Keele's 43/36 split
 *    (50mm branches at the 150x50 tee, hence shorter) falls out of the
 *    shared+branch decomposition recorded in provenance.
 *  - Stitch hygiene: consecutive/backtracking points are dropped before
 *    measuring (tile-crossing repeats double-counted overlap segments),
 *    duplicate node sightings must agree (agreeSightings, wired in v2;
 *    dead code in v1).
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
/** v2: spread <=7% prices, anything wider withholds (no uncertain tier). */
export const WM_CALIB_PRICE_SPREAD = 0.07;
/** Minimum fact-verified references and minimum stated length per ref. */
export const WM_MIN_REFERENCES = 3;
export const WM_MIN_REFERENCE_LENGTH_M = 10;
/** Firing budget: at most this many crop/grounding tiles per job beyond the
 *  single geometry pass page (specials verification). */
export const WM_GEOMETRY_MAX_CROP_TILES = 6;

export interface GeoPoint { x: number; y: number }

/** A length-labelled run whose drawn endpoints/nodes were located. */
export interface ReferenceRun {
  label: string;
  statedLengthM: number;
  points: GeoPoint[];
  diameterMm?: number | null;
  system?: 'STM' | 'SAN' | null;
  /** True when label/length/diameter were verified against sewer facts. */
  verified?: boolean;
}

export type WmNodeKind =
  | 'connection' | 'tapping-sleeve' | 'valve-chamber' | 'bfp' | 'tee'
  | 'bend' | 'valve' | 'hydrant' | 'riser' | 'building-entry' | 'point';

export interface WmNode {
  kind: WmNodeKind;
  label?: string;
  point: GeoPoint;
}

/** A watermain route traced as an ordered polyline in page coordinates. */
export interface WmRoute {
  diameterMm: number;
  points: GeoPoint[];
  /** Endpoint-anchored nodes (Route B v2); absent on Route A anchors. */
  nodes?: WmNode[];
  /** Fitting counts read on the same pass (specials verification). */
  specials?: { name: string; quantity: number }[];
  bends?: number | null;
  /** PR92: terminal anchor extension along ink (px, route units). */
  edgeExtensionPx?: { start: number; end: number };
}

export interface WmMeasurement {
  diameterMm: number;
  /** Derived length, rounded UP to nearest metre (SME convention). */
  lengthM: number;
  rawLengthM: number;
  calibrationSpread: number;
  references: string[];
  routeVertices: number;
  specials?: { name: string; quantity: number }[];
  bends?: number | null;
  /** Shared-trench decomposition vs the other diameter route, when any. */
  sharedLengthM?: number;
  branchLengthM?: number;
  teeExplained?: boolean;
  startKind?: string;
  endKind?: string;
  /** PR92 provenance: shared connection->tee segment excluded from a
   * branch service length (pipe exists only after the tee), and
   * terminal anchor extension along ink in metres. */
  branchTruncatedM?: number;
  extensionM?: { start: number; end: number };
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
 * Stitch hygiene: drop consecutive points closer than minSep (tile-overlap
 * repeats) and backtracking points (a segment that reverses back toward
 * the previous point — the model re-tracing an overlap strip). Without
 * this, polylineLength double-counts the repeated segment.
 */
export function cleanPolyline(points: GeoPoint[], minSep: number): GeoPoint[] {
  const out: GeoPoint[] = [];
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const last = out[out.length - 1];
    if (last && Math.hypot(p.x - last.x, p.y - last.y) < minSep) continue;
    out.push(p);
  }
  // Backtrack pass: A->B->C where C returns near A (within minSep*2 or
  // 25% of AB) means B was an out-and-back spur; drop B (and C if it
  // duplicates A). Repeat until stable, bounded.
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 50 && out.length >= 3) {
    changed = false;
    for (let i = 1; i < out.length - 1; i++) {
      const a = out[i - 1], b = out[i], c = out[i + 1];
      const ab = Math.hypot(b.x - a.x, b.y - a.y);
      const ac = Math.hypot(c.x - a.x, c.y - a.y);
      const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
      if (dot < 0 && ac < Math.max(minSep * 2, ab * 0.25)) {
        out.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}

function usableReferences(references: ReferenceRun[]): ReferenceRun[] {
  return references.filter(
    (r) => r.statedLengthM >= WM_MIN_REFERENCE_LENGTH_M
      && r.points.length >= 2
      && polylineLength(cleanPolyline(r.points, 0)) > 0,
  );
}

function scaleStats(set: { r: ReferenceRun; scale: number }[]): { median: number; spread: number } {
  const scales = set.map((x) => x.scale).sort((a, b) => a - b);
  const mid = Math.floor(scales.length / 2);
  const median = scales.length % 2 ? scales[mid] : (scales[mid - 1] + scales[mid]) / 2;
  const spread = median > 0 ? (scales[scales.length - 1] - scales[0]) / median : Infinity;
  return { median, spread };
}

/**
 * Per-sheet scale calibration from fact-verified reference runs.
 * v2 gates: >=3 usable refs (each >=10m), spread <=7% or withhold.
 * One outlier drop is kept, but only when >=3 refs remain after it.
 */
export function calibrationReport(references: ReferenceRun[]): { usable: number; spread: number | null } {
  const usable = usableReferences(references);
  if (usable.length < WM_MIN_REFERENCES) return { usable: usable.length, spread: null };
  const set = usable.map((r) => ({ r, scale: polylineLength(cleanPolyline(r.points, 0)) / r.statedLengthM }));
  return { usable: usable.length, spread: scaleStats(set).spread };
}

export function calibrate(references: ReferenceRun[]): Calibration | null {
  const usable = usableReferences(references);
  if (usable.length < WM_MIN_REFERENCES) return null;
  let set = usable.map((r) => ({ r, scale: polylineLength(cleanPolyline(r.points, 0)) / r.statedLengthM }));
  let { median, spread } = scaleStats(set);
  if (spread > WM_CALIB_PRICE_SPREAD && set.length - 1 >= WM_MIN_REFERENCES) {
    const worst = [...set].sort((a, b) => Math.abs(b.scale - median) - Math.abs(a.scale - median))[0];
    const reduced = set.filter((x) => x !== worst);
    const retry = scaleStats(reduced);
    if (retry.spread <= WM_CALIB_PRICE_SPREAD) { set = reduced; median = retry.median; spread = retry.spread; }
  }
  if (!(median > 0) || spread > WM_CALIB_PRICE_SPREAD) return null;
  return { unitsPerMetre: median, spread, references: set.map((x) => x.r.label) };
}

// --- Fact-verified reference selection (v2) ----------------------------------

export interface ReferenceCandidate {
  index: number;
  label: string;
  /** Extracted length, rounded UP to nearest metre (SME). */
  factLengthM: number;
  diameterMm: number;
  system: 'STM' | 'SAN' | null;
}

/**
 * Reference candidates come from extracted sewer facts, never from the
 * model's imagination: longest runs first, >=10m, deduped on
 * length+diameter+system (identical candidates are ambiguous to ground).
 */
export function selectReferenceCandidates(facts: TakeoffFacts, max = 8): ReferenceCandidate[] {
  const seen = new Set<string>();
  const out: ReferenceCandidate[] = [];
  const runs = facts.sewers
    .filter((s) => !s.isLineItem && s.length !== null && s.length >= WM_MIN_REFERENCE_LENGTH_M
      && s.pipeDiameter !== null && s.pipeDiameter > 0)
    .sort((a, b) => (b.length ?? 0) - (a.length ?? 0));
  for (const s of runs) {
    const system = /\bSAN\b/i.test(s.runLabel) ? 'SAN' : /\bSTM\b/i.test(s.runLabel) ? 'STM' : null;
    const key = `${s.length}|${s.pipeDiameter}|${system ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      index: out.length,
      label: s.runLabel,
      factLengthM: s.length as number,
      diameterMm: s.pipeDiameter as number,
      system,
    });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Verify a model-read exact stated length against its fact candidate.
 * Fact length is the stated length rounded UP, so the exact read must sit
 * in (fact-1, fact] (small slack for read rounding, S14 window). Returns
 * the length to calibrate with: the verified exact read, or fact-0.5
 * (midpoint of the rounding interval) when no exact read was returned.
 * Null = unverified read, reject the reference.
 */
export function verifiedReferenceLength(candidate: ReferenceCandidate, exactReadM: unknown): number | null {
  const exact = Number(exactReadM);
  if (!Number.isFinite(exact) || exact <= 0) return candidate.factLengthM - 0.5;
  if (exact > candidate.factLengthM - 1.15 && exact <= candidate.factLengthM + 0.15) return exact;
  return null;
}

// --- Shared-trench / duplicate guard (v2) ------------------------------------

/** Fraction of route A's sampled points within tol of route B's polyline. */
export function routeOverlapFraction(a: GeoPoint[], b: GeoPoint[], tol: number): number {
  if (a.length === 0 || b.length < 2) return 0;
  const distToSeg = (p: GeoPoint, s: GeoPoint, e: GeoPoint): number => {
    const dx = e.x - s.x, dy = e.y - s.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - s.x) * dx + (p.y - s.y) * dy) / len2));
    return Math.hypot(p.x - (s.x + t * dx), p.y - (s.y + t * dy));
  };
  // Sample A densely so a long shared segment counts by length, not vertices.
  const samples: GeoPoint[] = [];
  for (let i = 1; i < a.length; i++) {
    const seg = Math.hypot(a[i].x - a[i - 1].x, a[i].y - a[i - 1].y);
    const steps = Math.max(1, Math.min(50, Math.ceil(seg / Math.max(tol, 1))));
    for (let k = 0; k < steps; k++) {
      samples.push({
        x: a[i - 1].x + ((a[i].x - a[i - 1].x) * k) / steps,
        y: a[i - 1].y + ((a[i].y - a[i - 1].y) * k) / steps,
      });
    }
  }
  samples.push(a[a.length - 1]);
  if (samples.length === 0) return 0;
  let near = 0;
  for (const p of samples) {
    let best = Infinity;
    for (let i = 1; i < b.length; i++) best = Math.min(best, distToSeg(p, b[i - 1], b[i]));
    if (best <= tol) near++;
  }
  return near / samples.length;
}

/** Length along the measured route up to its tee node (projected onto
 * the route polyline, same units), or null when no tee node. PR92:
 * previously measured on the node polyline, whose units differ from
 * edge-measured route points (KeeleC shared 40.8m > raw 36.7m). */
function teePosition(route: WmRoute): { atM: number; totalM: number } | null {
  if (!route.nodes || route.nodes.length === 0) return null;
  const tee = route.nodes.find((n) => n.kind === 'tee');
  if (!tee || route.points.length < 2) return null;
  let bestDist = Infinity;
  let bestAt = 0;
  let acc = 0;
  for (let i = 1; i < route.points.length; i++) {
    const a = route.points[i - 1], b = route.points[i];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1,
      ((tee.point.x - a.x) * dx + (tee.point.y - a.y) * dy) / len2));
    const d = Math.hypot(tee.point.x - (a.x + t * dx), tee.point.y - (a.y + t * dy));
    if (d < bestDist) { bestDist = d; bestAt = acc + t * Math.sqrt(len2); }
    acc += Math.sqrt(len2);
  }
  return { atM: bestAt, totalM: acc };
}

export interface DeriveResult {
  measurements: WmMeasurement[];
  /** Diameters withheld by guards, with reason (loud, never silent). */
  withheldRoutes: { diameterMm: number; reason: string }[];
}

/**
 * Derive WM lengths from traced routes under a sheet calibration.
 * Guards (all fail-closed, reasons returned for warnings/diagnostics):
 * duplicate diameter routes, unresolved endpoints (Route B nodes),
 * copy-paste overlap without tee/branch explanation.
 */
export function deriveWmLengthsDetailed(routes: WmRoute[], references: ReferenceRun[]): DeriveResult {
  const withheldRoutes: DeriveResult['withheldRoutes'] = [];
  const calib = calibrate(references);
  if (!calib) return { measurements: [], withheldRoutes };
  const minSep = calib.unitsPerMetre * 0.5; // <0.5m-equivalent repeats
  const tol = calib.unitsPerMetre * 2; // 2m-equivalent overlap tolerance

  // Unique diameter only: two routes for one diameter is ambiguous.
  const byDiameter = new Map<number, WmRoute[]>();
  for (const r of routes) {
    if (!(r.diameterMm > 0)) continue;
    const arr = byDiameter.get(r.diameterMm) ?? [];
    arr.push(r);
    byDiameter.set(r.diameterMm, arr);
  }
  const unique: { route: WmRoute; points: GeoPoint[]; rawM: number }[] = [];
  for (const [diameterMm, arr] of byDiameter) {
    if (arr.length > 1) {
      withheldRoutes.push({ diameterMm, reason: `${arr.length} routes returned for one diameter (ambiguous)` });
      continue;
    }
    const route = arr[0];
    const points = cleanPolyline(route.points, minSep);
    if (points.length < 2) {
      withheldRoutes.push({ diameterMm, reason: 'route collapsed after stitch hygiene' });
      continue;
    }
    // Endpoint anchoring (S14 mould): when nodes are present, both ends
    // must resolve to a known terminus kind. 'point'/'bend' ends mean the
    // trace stopped mid-route — withhold rather than price a partial.
    if (route.nodes && route.nodes.length >= 2) {
      const startKinds = new Set(['connection', 'tapping-sleeve', 'valve-chamber', 'tee', 'bfp']);
      const endKinds = new Set(['building-entry', 'riser', 'tee', 'hydrant', 'valve-chamber', 'bfp', 'connection']);
      const first = route.nodes[0].kind;
      const last = route.nodes[route.nodes.length - 1].kind;
      if (!startKinds.has(first) || !endKinds.has(last)) {
        withheldRoutes.push({
          diameterMm,
          reason: `unresolved route endpoints (${first} -> ${last}); trace must run connection/tee to building entry/riser`,
        });
        continue;
      }
    }
    const rawM = polylineLength(points) / calib.unitsPerMetre;
    if (rawM < 2 || rawM > 2000) {
      withheldRoutes.push({ diameterMm, reason: `derived length ${rawM.toFixed(1)}m outside sanity bounds` });
      continue;
    }
    unique.push({ route, points, rawM });
  }

  // tee-aware duplicate guard: overlap >80% of the smaller route with no
  // tee/branch explanation = copy-paste trace; withhold the smaller
  // diameter. Equal lengths WITH tee geometry are the corpus norm
  // (shared trench) and price.
  const dropped = new Set<number>();
  const shared = new Map<number, { sharedM: number; branchM: number; tee: boolean }>();
  for (let i = 0; i < unique.length; i++) {
    for (let j = i + 1; j < unique.length; j++) {
      const a = unique[i], b = unique[j];
      // Withhold the smaller-DIAMETER route (audit) — never the larger
      // main, even when its trace came back shorter (Keele run2: the
      // 150mm trace was the shorter copy and got withheld, pricing only
      // the 50mm service).
      const smaller = a.route.diameterMm <= b.route.diameterMm ? a : b;
      const larger = smaller === a ? b : a;
      const overlap = Math.max(
        routeOverlapFraction(smaller.points, larger.points, tol),
        routeOverlapFraction(larger.points, smaller.points, tol),
      );
      if (overlap <= 0.8) continue;
      const teeA = teePosition(a.route);
      const teeB = teePosition(b.route);
      // Tee explains shared trench when a tee node sits on either route
      // (branch point) — the shared segment is connection->tee, branches
      // after it may still coincide on a parallel-trench drawing.
      const teeExplained = teeA !== null || teeB !== null;
      // PR92: shared/branch decomposition comes only from the tee
      // position (branch truncation below), never from overlap
      // fraction — overlap-derived metres misled AUDIT provenance
      // (Keele run1: "shared 30.3m + branch 0m" on a 31m branch).
      if (teeExplained) {
        shared.set(smaller.route.diameterMm, { sharedM: 0, branchM: smaller.rawM, tee: true });
        shared.set(larger.route.diameterMm, { sharedM: 0, branchM: larger.rawM, tee: true });
      }
      if (!teeExplained) {
        dropped.add(smaller.route.diameterMm);
        withheldRoutes.push({
          diameterMm: smaller.route.diameterMm,
          reason:
            `route overlaps the ${larger.route.diameterMm}mm route ${(overlap * 100).toFixed(0)}% ` +
            'with no tee/branch node explaining a shared trench (copy-paste trace suspected)',
        });
      }
    }
  }

  // PR92 branch truncation: the smaller service pipe physically exists
  // only after its tee on the larger main (Keele desired 150mm 43m /
  // 50mm 36m; live full-route traces priced the 50mm at 41m including
  // the shared connection->tee segment). When a tee node sits on the
  // smaller route (or on the larger route, projected across) with a
  // larger route present, the smaller length is tee->entry only. A
  // route already traced from the tee (tee at start) is unchanged.
  const truncated = new Map<number, number>();
  for (const u of unique) {
    const larger = unique.find((o) => o.route.diameterMm > u.route.diameterMm);
    if (!larger) continue;
    let tee = teePosition(u.route);
    if (!tee) {
      const largerTee = larger.route.nodes?.find((n) => n.kind === 'tee');
      if (largerTee) tee = teePosition({ ...u.route, nodes: [largerTee] });
    }
    if (!tee) continue;
    const atM = tee.atM / calib.unitsPerMetre;
    const branchM = u.rawM - atM;
    if (atM > 1 && branchM >= 2) {
      truncated.set(u.route.diameterMm, Math.round(atM * 10) / 10);
      shared.set(u.route.diameterMm, {
        sharedM: Math.round(atM * 10) / 10, branchM: Math.round(branchM * 10) / 10, tee: true,
      });
      shared.set(larger.route.diameterMm, {
        sharedM: Math.round(atM * 10) / 10,
        branchM: Math.round(Math.max(0, larger.rawM - atM) * 10) / 10,
        tee: true,
      });
      u.rawM = branchM;
    }
  }

  const measurements: WmMeasurement[] = [];
  for (const u of unique) {
    if (dropped.has(u.route.diameterMm)) continue;
    const sh = shared.get(u.route.diameterMm);
    measurements.push({
      diameterMm: u.route.diameterMm,
      lengthM: Math.ceil(u.rawM),
      rawLengthM: u.rawM,
      calibrationSpread: calib.spread,
      references: calib.references,
      routeVertices: u.points.length,
      specials: u.route.specials,
      bends: u.route.bends ?? null,
      sharedLengthM: sh ? Math.round(sh.sharedM * 10) / 10 : undefined,
      branchLengthM: sh ? Math.round(sh.branchM * 10) / 10 : undefined,
      teeExplained: sh?.tee,
      startKind: u.route.nodes?.[0]?.kind,
      endKind: u.route.nodes?.[u.route.nodes.length - 1]?.kind,
      branchTruncatedM: truncated.get(u.route.diameterMm),
      extensionM: u.route.edgeExtensionPx
        ? {
            start: Math.round((u.route.edgeExtensionPx.start / calib.unitsPerMetre) * 10) / 10,
            end: Math.round((u.route.edgeExtensionPx.end / calib.unitsPerMetre) * 10) / 10,
          }
        : undefined,
    });
  }
  return { measurements, withheldRoutes };
}

/** Back-compat wrapper (Route A / existing callers). */
export function deriveWmLengths(routes: WmRoute[], references: ReferenceRun[]): WmMeasurement[] {
  return deriveWmLengthsDetailed(routes, references).measurements;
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

/** Stable short hash for cache keys (prompt/plan changes must not serve
 *  stale geometry — v1 cache key was sourceHash+page+model only). */
export function wmPromptHash(prompt: string, plan: TilePlan): string {
  let h = 5381;
  const s = `${prompt}|${plan.cols}x${plan.rows}|${plan.pageWidthPx}x${plan.pageHeightPx}|${plan.tilePx}|${plan.overlapPx}`;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// --- Applying measurements to facts ------------------------------------------

export interface WmGeometryOutcome {
  facts: TakeoffFacts;
  fired: number;
  detail: Record<string, number>;
}

/** WM incomplete = a diameter fact with no stated length. Stated lengths
 *  are never touched. */
export function wmGeometryNeeded(facts: TakeoffFacts): boolean {
  if (isSpecialistDisabled(WM_GEOMETRY_ID)) return false;
  return facts.watermain.some((w) => !(w.length > 0));
}

/** Diameter-aware specials family key: "150mm bend" and "50mm bend" are
 *  distinct; "valve" does not suppress "50mm valve" (v1 exact-name dedupe
 *  let the first route's generic name suppress the second diameter's). */
export function specialFamilyKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Fill blank WM lengths from measurements (unique diameter match only —
 * two blank facts of one diameter is ambiguous and stays withheld), add
 * missing specials from the same pass, cross-check bend counts against
 * route vertices with corpus-calibrated tolerance (desired bends run
 * 1-2x direction changes: 45/22.5 pairs; flag only outside
 * [vertices-2, 2*(vertices-1)]), One Locks density sanity (~0.13/m
 * corpus), and record AUDIT provenance for every derived value.
 * Pure: returns new facts.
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
    const sharedNote = m.sharedLengthM !== undefined && m.sharedLengthM > 0
      ? ` Shared trench ${m.sharedLengthM}m + branch ${m.branchLengthM}m${m.teeExplained ? ' (tee node on route)' : ''}.`
      : '';
    const anchorNote = m.startKind ? ` Anchors ${m.startKind} -> ${m.endKind}.` : '';
    const truncNote = m.branchTruncatedM
      ? ` Branch service: shared connection->tee segment ${m.branchTruncatedM}m excluded (pipe starts at tee).`
      : '';
    const extNote = m.extensionM && (m.extensionM.start > 0 || m.extensionM.end > 0)
      ? ` Terminal anchors extended along ink to true termini (+${m.extensionM.start}m start, +${m.extensionM.end}m end, derived).`
      : '';
    target.source = {
      method: 'derived',
      evidence: `S12 ${route}: route ${m.routeVertices} vertices, calibration spread ${(m.calibrationSpread * 100).toFixed(1)}% from ${m.references.join(', ')}.${sharedNote}${anchorNote}${truncNote}${extNote}`,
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
        `(${route === 'A-text-anchors' ? 'text-layer anchors' : 'per-tile coordinate grounding, endpoint-anchored'}), ` +
        `calibrated against fact-verified references ${m.references.join(', ')} (spread ${(m.calibrationSpread * 100).toFixed(1)}%). ` +
        `Raw ${m.rawLengthM.toFixed(1)}m, rounded up to ${m.lengthM}m.${sharedNote}${anchorNote}${truncNote}${extNote} Derived length — verify termini (connection/tee to riser) against the plan.`,
      defaultApplied: { value: m.lengthM, source: `derived: S12 WM geometry v2 (${route})` },
    });
    // Specials from the same pass: add only families not already captured.
    for (const sp of m.specials ?? []) {
      if (!(sp.quantity > 0) || !sp.name.trim()) continue;
      const exists = specials.some((s) => specialFamilyKey(s.specialName) === specialFamilyKey(sp.name));
      if (!exists) specials.push({ specialName: sp.name.trim(), quantity: sp.quantity });
    }
    // Bend cross-check, corpus-calibrated (audit: v1 +-1 flagged almost
    // every correct trace; desired bends include 45/22.5 pairs).
    if (m.bends != null) {
      const dirChanges = Math.max(0, m.routeVertices - 2);
      if (m.bends < dirChanges || m.bends > 2 * Math.max(1, m.routeVertices - 1)) {
        warnings.push(
          `S12 WM geometry: ${target.sizeAndType} bend count (${m.bends}) disagrees with traced route direction changes (${dirChanges}) — verify specials against the plan.`,
        );
      }
    }
    // One Locks density sanity: corpus ~0.13/m; >0.35/m is a miscount.
    const locks = (m.specials ?? []).find((sp) => /one\s*lock/i.test(sp.name));
    if (locks && m.lengthM > 0 && locks.quantity / m.lengthM > 0.35) {
      warnings.push(
        `S12 WM geometry: ${target.sizeAndType} One Locks count (${locks.quantity} on ${m.lengthM}m) is far above corpus density (~0.13/m) — verify against the plan.`,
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

// --- Route B geometry-pass prompt + parser (v2 endpoint-anchored) ------------

export function buildWmGeometryPrompt(
  projectName: string,
  page: number,
  tileCount: number,
  cols: number,
  rows: number,
  candidates: ReferenceCandidate[] = [],
  blankDiameters: number[] = [],
): string {
  const candidateLines = candidates.map(
    (c) => `  ref ${c.index}: ${c.diameterMm}mm ${c.system ?? 'sewer'} run "${c.label}", stated length about ${c.factLengthM}m (read the exact stated length off its callout)`,
  );
  const diameterLine = blankDiameters.length > 0
    ? `The watermain diameters needing a traced route are: ${blankDiameters.map((d) => `${d}mm`).join(', ')}. Trace exactly those diameters, one route each.`
    : 'Trace each PROPOSED watermain diameter you can see, one route per diameter.';
  return [
    `You are measuring watermain geometry on sheet page ${page} of the civil servicing drawing for "${projectName}".`,
    `The ${tileCount} images are overlapping high-resolution TILES of ONE sheet in row-major order (${cols} columns x ${rows} rows), numbered 1 to ${tileCount}.`,
    '',
    'TASK 1 — REFERENCE RUNS (calibration): the runs below were already extracted from this drawing. For EACH one you can locate, ground its drawn pipe: give ordered points along the pipe centreline from one structure centre to the other, including every bend in between (not just the endpoints — a bent run measured as a straight chord understates its drawn length). Also read the EXACT stated length from its callout (e.g. 24.25). Only return a ref if you can see both structures it connects; never substitute a different run.',
    ...(candidateLines.length > 0 ? candidateLines : ['  (no candidates supplied — return no references)']),
    'Each point: {"tile": tile number where you see it, "x": 0..1 across that tile, "y": 0..1 down that tile}. Point at structure centres / pipe centrelines, not at text.',
    '',
    'TASK 2 — WATERMAIN ROUTES (endpoint-anchored): ' + diameterLine,
    'Trace each route COMPLETE as an ordered list of NODES from the street connection to the building entry. Node kinds: "connection" (street connection / property-line tie-in), "tapping-sleeve", "valve-chamber", "bfp" (backflow preventer), "tee" (where a smaller service branches off a larger main, e.g. 150x50 tee), "bend", "valve", "hydrant", "riser", "building-entry", "point" (plain tile-crossing point on a straight run). Every node: {"kind": ..., "label": short label if drawn, "tile": n, "x": 0..1, "y": 0..1}. Include a node at the start, at EVERY bend and fitting, at every tile crossing, and at the end. The first node must be the connection/tapping-sleeve/valve-chamber (or the tee, for a branch service that starts at a tee on the larger main); the last node must be the building-entry/riser (or hydrant for a hydrant lead). A route that stops mid-run will be discarded.',
    'SHARED TRENCH / BRANCH SERVICE: a smaller domestic service usually branches off the larger fire main at a tee (e.g. 150x50 tee near the valve chamber/BFP). The smaller pipe exists ONLY after that tee: trace the smaller route starting AT the tee node (first node kind "tee"), then to its building entry/riser — do NOT trace the shared connection-to-tee segment in the smaller route. Put the same "tee" node on the larger route where the branch splits. A tee node is MANDATORY whenever a smaller service branches off a larger main: routes returned without it are rejected as a copy-paste tracing error and the smaller diameter is withheld. Only if BOTH diameters are drawn as separate parallel lines from the connection itself do both routes start at the connection. Do NOT copy one diameter\'s route onto the other: if you can only see ONE line, return only that diameter\'s route.',
    'COMPLETE ROUTE — TERMINI AT THE EXTREMES: the first node goes ON the existing street watermain at the tapping sleeve/connection point itself, not at the property line, valve chamber or BFP (those are intermediate nodes). The last node goes at the riser INSIDE the building wall (mechanical room), not at the outside wall face and not beside the diameter label/leader. Include the street-side segment through the tapping sleeve, valve chamber and BFP, and the entry stub through the wall to the riser. The route usually crosses several tiles and is much longer than the segment beside its label; follow the drawn line across tile boundaries and re-trace end to end if your nodes span only part of the sheet.',
    'Count bends per route: every direction change on that diameter is a bend, including the turn at the tee where a branch service leaves the main and the turn at the building entry/riser (a 90-degree turn built from two 45-degree fittings counts as 2). Count fittings you can actually see (bends by diameter, tees, valves, hydrants, risers, One Locks) as specials with names like "150mm bend", "50mm bend", "150x50 tee", "50mm valve", "hydrant", "150mm riser", "One Lock".',
    '',
    'RULES: Only proposed (not EX/existing, not BY CITY) pipework. Never invent a point you cannot see; omit a route or reference you cannot trace confidently. Coordinates must fall inside the tile named. Do not estimate route lengths in metres — geometry only.',
    '',
    'Return ONLY JSON:',
    '{"references":[{"ref":0,"statedLengthM":24.25,"points":[{"tile":3,"x":0.4,"y":0.6},{"tile":4,"x":0.2,"y":0.55}]}],"routes":[{"diameterMm":150,"nodes":[{"kind":"connection","tile":2,"x":0.1,"y":0.8},{"kind":"tee","label":"150x50 tee","tile":3,"x":0.5,"y":0.8},{"kind":"building-entry","tile":4,"x":0.3,"y":0.4}],"bends":2,"specials":[{"name":"150mm bend","quantity":2}]}]}',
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

const NODE_KINDS = new Set<string>([
  'connection', 'tapping-sleeve', 'valve-chamber', 'bfp', 'tee',
  'bend', 'valve', 'hydrant', 'riser', 'building-entry', 'point',
]);

/**
 * Parse + stitch a v2 geometry-pass response. References are accepted
 * only against the fact-selected candidates (by index, exact length
 * verified in the fact window); anything unverified drops out. Routes
 * carry endpoint-anchored nodes; duplicate consecutive node sightings
 * (tile overlap) must agree or the duplicate is dropped.
 */
export function parseWmGeometryResponse(
  raw: unknown,
  plan: TilePlan,
  candidates: ReferenceCandidate[] = [],
): { references: ReferenceRun[]; routes: WmRoute[]; rejectedReferences: number } {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const references: ReferenceRun[] = [];
  let rejectedReferences = 0;
  const seenRefs = new Set<number>();
  if (Array.isArray(obj.references)) {
    for (const r of obj.references as Record<string, unknown>[]) {
      const candidate = candidates.find((c) => c.index === Number(r?.ref));
      const points = cleanPolyline(stitchRawPoints(r?.points, plan), plan.tilePx * 0.005);
      if (!candidate || seenRefs.has(candidate.index) || points.length < 2) {
        rejectedReferences++;
        continue;
      }
      const verifiedLength = verifiedReferenceLength(candidate, r?.statedLengthM);
      if (verifiedLength === null || verifiedLength < WM_MIN_REFERENCE_LENGTH_M) {
        rejectedReferences++;
        continue;
      }
      seenRefs.add(candidate.index);
      references.push({
        label: `${candidate.label} ${candidate.diameterMm}mm ${verifiedLength}m`,
        statedLengthM: verifiedLength,
        points,
        diameterMm: candidate.diameterMm,
        system: candidate.system,
        verified: true,
      });
    }
  }
  const routes: WmRoute[] = [];
  if (Array.isArray(obj.routes)) {
    for (const r of obj.routes as Record<string, unknown>[]) {
      const diameterMm = Number(r?.diameterMm);
      if (!(diameterMm > 0)) continue;
      const nodes: WmNode[] = [];
      if (Array.isArray(r?.nodes)) {
        for (const n of r.nodes as Record<string, unknown>[]) {
          const kind = String(n?.kind ?? 'point').toLowerCase();
          const pt = stitchTilePoint(plan, Number(n?.tile) - 1, Number(n?.x), Number(n?.y));
          if (!pt) continue;
          const node: WmNode = {
            kind: (NODE_KINDS.has(kind) ? kind : 'point') as WmNodeKind,
            label: typeof n?.label === 'string' ? n.label : undefined,
            point: pt,
          };
          // Overlap duplicate sighting of the same node: merge only if
          // the sightings agree; a disagreeing duplicate is dropped.
          const prev = nodes[nodes.length - 1];
          if (prev && prev.kind === node.kind && prev.label === node.label && node.kind !== 'point') {
            const agreed = agreeSightings([prev.point, node.point], plan.tilePx * 0.05);
            if (agreed) prev.point = agreed;
            continue;
          }
          nodes.push(node);
        }
      }
      // v1-shaped points still parse (nodes absent -> endpoint guard off),
      // but v2 prompt never asks for them.
      const points = nodes.length >= 2
        ? cleanPolyline(nodes.map((n) => n.point), plan.tilePx * 0.005)
        : cleanPolyline(stitchRawPoints(r?.points, plan), plan.tilePx * 0.005);
      if (points.length >= 2) {
        routes.push({
          diameterMm,
          points,
          nodes: nodes.length >= 2 ? nodes : undefined,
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
  return { references, routes, rejectedReferences };
}
