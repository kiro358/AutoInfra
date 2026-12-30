/**
 * raster-routing.ts — S13: raster-class jobs transcribe on Hydrogen (PR80).
 *
 * Evidence (2026-12-30 model A/B, gs://autoinfra-ai-eval-data/
 * pr52-ab-2026-12-30/): on Gerrard — zero-text raster final pages — lite
 * transcription recall collapsed (detF1 33.0) while gemini-4-hydrogen
 * reached 68.7. On vector/text subjects (Ultimate, Stevenson, Holiday
 * Inn, Uxbridge) Hydrogen was neutral-to-negative, and Ultimate's drop
 * was entirely the watermain category: WM_MODEL stayed on lite while
 * the transcript it consumed got larger and more fragmented. So the
 * stronger model is routed ONLY where the lite model demonstrably
 * cannot read the sheet, and the watermain role follows it there.
 *
 * Detector (pre-transcription, locator diagnostics only): route up when
 * at least RASTER_ROUTE_MIN_ZERO_TEXT_FRACTION of the located final
 * pages carry zero text-layer characters. A/B subjects: Gerrard 3/7
 * zero-text final pages; Ultimate/Stevenson/Holiday/Uxbridge 0. The
 * 25% threshold separates them with wide margin; n=5 with one raster
 * example, so the decision is recorded in diagnostics/debug bundle on
 * every job for revalidation against incoming raster subjects.
 *
 * Job-level, not per-page: the A/B ran whole jobs on Hydrogen, tile
 * batches span pages, and a raster-class job's text pages are the
 * minority the merge already handles. Env overrides always win: an
 * explicit TRANSCRIPTION_MODEL / WM_MODEL / EXTRACTION_MODEL means the
 * operator (or an A/B arm) chose the model, and routing must not
 * second-guess it. Kill switch: DISABLE_RASTER_HYDROGEN.
 */

import type { ModelRole } from './model-config';

/** The routed transcription-family model for raster-class jobs. */
export const RASTER_ROUTE_MODEL = 'gemini-4-hydrogen';

/** Vertex location the routed model is probed/served at (A/B: OK at us). */
export const RASTER_ROUTE_LOCATION = 'us';

/** Minimum zero-text fraction of located final pages that routes up. */
export const RASTER_ROUTE_MIN_ZERO_TEXT_FRACTION = 0.25;

export const RASTER_ROUTING_ID = 'S13-raster-hydrogen';

/**
 * Kill switch: DISABLE_RASTER_HYDROGEN set to anything other than an
 * explicit false-y value disables routing (the isModelProbeDisabled
 * convention, so DISABLE_RASTER_HYDROGEN=false never reads as disable).
 */
export function isRasterRoutingDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const v = env.DISABLE_RASTER_HYDROGEN;
  if (v === undefined) return false;
  const t = v.trim().toLowerCase();
  return t !== '' && t !== 'false' && t !== '0' && t !== 'no';
}

export interface RasterRoutingDecision {
  /** True when this job's transcription family runs on Hydrogen. */
  routed: boolean;
  /** Model the transcription family runs on when routed. */
  model: string;
  /** Located final pages the decision was computed over. */
  finalPages: number[];
  /** Of those, pages with zero text-layer characters. */
  zeroTextPages: number[];
  /** zeroTextPages / finalPages (0 when no pages were measured). */
  zeroTextFraction: number;
  /** Why: 'raster-class' | 'vector-class' | 'disabled' | 'env-override' | 'no-pages'. */
  reason: 'raster-class' | 'vector-class' | 'disabled' | 'env-override' | 'no-pages';
}

/**
 * Decide routing from per-page text-layer character counts of the
 * located final pages. Pages with unknown counts (null) are excluded
 * from both numerator and denominator — an unmeasured page is not
 * evidence of raster. Fail-closed: no measured pages, no route.
 */
export function decideRasterRouting(
  pages: { page: number; textChars: number | null }[],
  env: Record<string, string | undefined> = process.env,
): RasterRoutingDecision {
  const measured = pages.filter((p) => p.textChars != null);
  const zeroTextPages = measured.filter((p) => p.textChars === 0).map((p) => p.page);
  const fraction = measured.length > 0 ? zeroTextPages.length / measured.length : 0;
  const base = {
    model: RASTER_ROUTE_MODEL,
    finalPages: pages.map((p) => p.page),
    zeroTextPages,
    zeroTextFraction: fraction,
  };
  if (isRasterRoutingDisabled(env)) return { ...base, routed: false, reason: 'disabled' };
  if (env.TRANSCRIPTION_MODEL || env.EXTRACTION_MODEL) {
    return { ...base, routed: false, reason: 'env-override' };
  }
  if (measured.length === 0) return { ...base, routed: false, reason: 'no-pages' };
  const routed = fraction >= RASTER_ROUTE_MIN_ZERO_TEXT_FRACTION;
  return { ...base, routed, reason: routed ? 'raster-class' : 'vector-class' };
}

/**
 * The job's effective role models under a routing decision. When
 * routed, transcription/single follow Hydrogen; watermain follows too
 * (the Ultimate lesson: a lite WM extractor on a Hydrogen transcript
 * loses diameters and invents specials) unless WM_MODEL was set
 * explicitly. Locator/recheck/verify never route — they read
 * thumbnails/short prompts, not dense raster callouts.
 */
export function jobModelsForRouting(
  base: Record<ModelRole, string>,
  decision: RasterRoutingDecision,
  env: Record<string, string | undefined> = process.env,
): Record<ModelRole, string> {
  if (!decision.routed) return { ...base };
  return {
    ...base,
    transcription: decision.model,
    single: decision.model,
    watermain: env.WM_MODEL ? base.watermain : decision.model,
  };
}
