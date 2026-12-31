# AutoInfra architecture

Civil-construction drawing PDFs in, estimator takeoff spreadsheet out.
Production: Cloud Run (`autoinfra`, us-central1, max-instances 1) behind
Firebase Hosting at autoinfra.web.app. Repo `kiro358/AutoInfra`, prod
branch `main`; pushes to main deploy via GitHub Actions
(typecheck + vitest + `next build` gate).

## Pipeline

1. **Upload / job** (`webapp/src/lib/jobs.ts`, `job-persistence.ts`) —
   one PDF per job, 30 MiB app cap. Jobs persist write-through to GCS
   (`jobs/` prefix, 7-day retention; uploaded PDF is never stored).
   Every job reaches a terminal state: deadline enforcement on poll +
   60 s sweep, persisted heartbeat, visible queue position.
2. **Page location / classification** — servicing sheets located;
   each page classified (text/vector vs raster, kind/family tags).
   Provenance ledger records every routing decision.
3. **Transcription** — text layer where usable; vision tiles otherwise.
   Dense-raster tiling specialist boosts DPI on small-page raster sheets.
   Raster-class jobs (≥25% zero-text located pages) route transcription
   to Gemini 4 Hydrogen; everything else stays on 3.5 Flash-Lite
   (`raster-routing.ts`, kill `DISABLE_RASTER_HYDROGEN`).
4. **Extraction** (`extraction.ts`, `transcript-takeoff.ts`,
   `callout-parser.ts`) — structures, sewer runs, catchbasins,
   watermain, chambers. Specialist registry (`specialists.ts`):
   conjunctive fail-closed detectors, own tests, kill switch, firing
   budget; `suspect` dispatches nothing; stated beats derived.
5. **Reconcile** (`reconcile.ts`) — dedupe, scope exclusions
   (BY CITY, existing/by-other), convention rules, decision records
   with reason codes for every drop/merge/clamp.
6. **Pricing / workbook** (`costing-rules.ts`, `spreadsheet.ts`,
   `formula-evaluator.ts`) — Topsite-template workbook, SUMMARY first
   sheet, true cached values written server-side so totals read
   correctly in any viewer. Blank/proxy prices are loud-flagged
   (PRICING CHECK), never silently zero.
7. **Debug bundle** (`GET /api/jobs/[id]/debug`) — structured events,
   stage timings, decisions, transcripts, specialist firings,
   per-model usage/cost. See `docs/debugging-a-job.md`.

## Specialist contract

A specialist is: a conjunctive detector (fail-closed), its own tests,
a kill-switch env var registered in `specialists.ts`, a firing budget,
and AUDIT provenance for anything it forms or withholds. It never
invents values: low confidence = blank + loud flag. Shelved
specialists stay behind an explicit enable flag (e.g.
`ENABLE_WM_GEOMETRY_ROUTE_B`), default off, with the verdict bar that
failed recorded in the PR evidence.

## Gates for any change

Full vitest + typecheck; eval gate; cached A/B across the 26 golden
projects with per-project veto; live prod proof (Uxbridge control +
affected class) reporting detF1/fieldAcc and money coverage.
Post-rebase: grep prior-PR markers (`prior-pr-markers.test.ts`
enforces the load-bearing ones) and verify branch tree paths —
push paths are repo-root-relative.
