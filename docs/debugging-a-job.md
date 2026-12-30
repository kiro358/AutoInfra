# Debugging a takeoff job (PR78)

Two surfaces, both keyed by job id:

1. **Structured logs** (Cloud Run / Cloud Logging): one JSON line per
   event — `severity`, `event`, `jobId`, `stage`, plus event fields.
   Filter on `jobId` to reconstruct a run. Key events:
   `job.created`, `job.started` (mode, pdfBytes, specialist
   kill-switch state), `job.stage`, `job.heartbeat` (every 60 s while
   running: stage, elapsed, ms since last progress — a frozen job
   stops heartbeating in one stage), `extraction.done` (entity counts,
   locator pages, tile accounting, specialist firings, model fallback,
   token cost), `extraction.call_failed` (failureKind taxonomy),
   `model.fallback_tripped`, `pricing.done`, `documents.done`
   (cached SUMMARY cells), `job.completed`, `job.failed`
   (failureKind: watchdog-timeout / model-not-found /
   model-rate-limit / tile-failure / pdf-parse / …).

2. **Debug bundle**: `GET /api/jobs/<id>/debug` downloads
   `autoinfra-debug-<id>.json` for a completed job. It is persisted
   with the job result (`jobs/<id>/debug.json`, same 7-day lifecycle
   as the workbook; the uploaded PDF is never stored). Contents:
   events, stage timings, every drop/merge/clamp/pricing decision
   with its reason, diagnostics (locator, per-page routing +
   classification, tiles, provenance, specialist firings +
   kill-switch state), verbatim tile transcripts, final facts,
   withheld/defaulted/derived pricing decisions, blank-price rows
   with reasons, AUDIT contents, cached workbook SUMMARY totals, and
   per-model token usage with an estimated USD cost.

## Reading a bundle, in order

- `job.failure` / ERROR+WARNING events — why it died or degraded.
- `diagnostics.locator` + `diagnostics.pages` — which sheets were
  read, how each was routed and classified.
- `diagnostics.tiles` — planned vs rendered vs transcribed vs
  missing/degenerate: capture loss lives here.
- `transcript` — if an element is absent here it is a capture miss,
  not a grammar/merge bug.
- `decisions` — drops/merges/clamps with reasons, in order.
- `facts` vs `pricing.withheld` / `pricing.blankPriceRows` — read
  vs defaulted/derived/blank.
- `specialists.firings` + `specialists.killSwitches`.
- `stageTimings` + heartbeat events — where time went.
- `modelUsage.estimate` — tokens/calls/estimated USD per model.

Kill switch: `DISABLE_DEBUG_BUNDLE` stops bundle creation/persistence
(structured logs stay). The bundle contains drawing transcripts, so
it is served only via the job-id surface, exactly like the workbook.

<!-- redeploy trigger: PR78 observability live proof (deploy race across PR75/77/78 merges) -->
