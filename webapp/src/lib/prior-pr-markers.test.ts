/**
 * Prior-PR marker regression test (PR86).
 *
 * Twice, a rebase silently clobbered a shipped block: PR74's city-duplicate
 * kill (caught only when CI verify failed and deploys stalled) and PR77's
 * S12 Route B shelf gate (prod paid for a bar-failed pass until PR84).
 * Behaviour tests exist for most of these, but a clobbered block can take
 * its tests with it. This suite asserts the load-bearing markers survive
 * in source, so a rebase that drops one fails loudly here.
 *
 * When a marker is legitimately renamed/removed, update this list in the
 * same PR and say why in the PR body.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');

function read(rel: string): string {
  return readFileSync(join(SRC, rel), 'utf8');
}

/** [file relative to src/, marker, owning PR / why it must survive] */
const MARKERS: Array<[string, string, string]> = [
  ['lib/endpoint-capture.ts', 'DISABLE_ENDPOINT_CAPTURE', 'PR88 S14 endpoint capture kill switch'],
  ['lib/spreadsheet.ts', 'incompleteSections', 'PR89 partial totals flag'],
  ['lib/reconcile.ts', 'city-scope-duplicate', 'PR74 city-duplicate kill (clobbered once)'],
  ['lib/extraction.ts', 'ENABLE_WM_GEOMETRY_ROUTE_B', 'PR77 S12 Route B gate (clobbered once)'],
  ['lib/wm-geometry.ts', 'tee-aware duplicate guard', 'PR90 S12 v2 duplicate guard'],
  ['lib/wm-geometry.ts', 'selectReferenceCandidates', 'PR90 fact-verified calibration refs'],
  ['lib/costing-rules.ts', 'tracer = full WM length', 'PR90 tracer full-length basis'],
  ['lib/jobs.ts', 'DISABLE_JOB_STALE_REAPER', 'PR83 frozen-job reaper'],
  ['lib/jobs.ts', 'queuePosition', 'PR83 visible queue position'],
  ['lib/raster-routing.ts', 'DISABLE_RASTER_HYDROGEN', 'PR80 S13 raster routing kill switch'],
  ['lib/chamber-ogs.ts', 'MANHOLE-PROXY', 'PR75 JF/valve/BFP proxy pricing flag'],
  ['lib/spreadsheet.ts', 'fullCalcOnLoad', 'PR72/74 true cached totals'],
  ['lib/spreadsheet.ts', 'PRICING CHECK', 'PR72 loud pricing audit'],
  ['lib/specialists.ts', 'DISABLE_WM_GEOMETRY', 'S12 kill switch in registry'],
  ['lib/specialists.ts', 'DISABLE_DENSE_RASTER_TILING', 'PR66 tiling kill switch in registry'],
  ['lib/specialists.ts', 'DISABLE_CHAMBER_OGS', 'S11 chamber kill switch in registry'],
  ['lib/wm-edge.ts', 'DISABLE_WM_EDGE_FOLLOWING', 'PR91 deterministic edge following'],
  ['lib/extraction.ts', 'measureAnchoredRoute', 'PR91 edge measurement wiring'],
  ['lib/wm-edge.ts', 'extendAnchorAlongInk', 'PR92 terminal anchor extension (edge ON, do not shelf)'],
  ['lib/wm-geometry.ts', 'branchTruncatedM', 'PR92 branch-service tee truncation'],
  ['lib/wm-edge.ts', 'junctionOnly', 'PR93 tee junction snap'],
  ['lib/wm-edge.ts', 'anchor pruning (overshoot guard)', 'PR93 interior anchor pruning'],
  ['lib/spreadsheet.ts', 'PR94 manhole/section error cascade', 'PR94 manhole/section error cascade fix'],
  ['lib/spreadsheet.ts', 'isolateFormulaErrors', 'PR94 IFERROR section-total isolation'],
  ['lib/formula-evaluator.ts', 'iferrorCells', 'PR94 loud IFERROR catch recording'],
  ['lib/extraction.ts', 'DISABLE_LOW_YIELD_DUAL_READ', 'PR94 low-yield dual-read kill switch'],
  ['lib/specialists.ts', 'low-yield-dual-read', 'PR94 low-yield dual-read in registry'],
  ['lib/callout-parser.ts', 'ELEV_STATUS', 'PR94 elevation status-prefix grammar'],
  ['lib/spreadsheet.ts', 'PR95 exact-formula: hydrants/risers have template side tables', 'PR95 hydrant/riser side-table routing'],
  ['lib/costing-rules.ts', 'PR95 exact formula: tracer = full WM length', 'PR95 tracer exact formula'],
  ['lib/dedupe-scope.ts', 'PR97 Batch B — dedupe/scope exact-formula guards', 'PR97 dedupe/scope batch'],
  ['lib/reconcile.ts', 'fingerprint-suffix-duplicate', 'PR97 structure fingerprint+suffix merge'],
  ['lib/reconcile.ts', 'cb-enumeration-scope-cap', 'PR97 CB enumeration/EX-hash scope cap'],
  ['lib/reconcile.ts', 'hydrant-existing-only-evidence', 'PR97 hydrant EX/REMOVE-only drop'],
  ['lib/spreadsheet.ts', 'PR97 CB same-type group overwrite guard', 'PR97 CB same-type aggregate at fill'],
  ['lib/callout-parser.ts', 'PR96: tapping-sleeve connection callouts', 'PR96 tapping-sleeve capture (flag blank, SME price)'],
  ['lib/callout-parser.ts', 'ELEV_PIPE_DIA', 'PR96 elevation pipe-diameter grammar'],
  ['lib/spreadsheet.ts', 'PR96 (audit classes 8/12)', 'PR96 blank-cost specials flag'],
  ['lib/costing-rules.ts', 'PR98 exact formula: T.S./chamber-class specials labour', 'PR98 T.S. labour $3,000'],
  ['lib/spreadsheet.ts', 'PR98 TESTING gate', 'PR98 TESTING zero when no WM captured'],
  ['lib/spreadsheet.ts', 'PR98 silent-underprice flag', 'PR98 specials $225 flag'],
  ['lib/costing-rules.ts', 'PR99 SME CBMH labour adder', 'PR99 CBMH $900 / $3,000 labour SME rule'],
];

describe('prior-PR markers survive rebases', () => {
  for (const [file, marker, why] of MARKERS) {
    it(`${marker} present in ${file} (${why})`, () => {
      expect(read(file)).toContain(marker);
    });
  }
});
