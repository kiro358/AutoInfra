# Environment variables

Kill switches default ON (feature active); set to `1`/`true`/`yes`
to disable. Enable flags default OFF. Verify against code before
relying on this list — `grep -rhoE "(DISABLE|ENABLE)_[A-Z_]+" webapp/src`.

## Specialist / feature kill switches

| Var | Disables |
|---|---|
| `DISABLE_DENSE_RASTER_TILING` | Dense-raster tiling specialist |
| `DISABLE_CHAMBER_OGS` | S11 chamber/OGS forming |
| `DISABLE_WM_GEOMETRY` | S12 watermain geometry (all routes) |
| `DISABLE_WM_TABLE_MINER` | S2 watermain table miner |
| `DISABLE_WM_SPECIALS_GATE` | WM specials evidence gate |
| `DISABLE_RASTER_HYDROGEN` | S13 raster→Hydrogen routing |
| `DISABLE_COL_FRAG` | S4 column-fragment repair |
| `DISABLE_DUAL_READ_TRIGGER` | Text+vision dual-read trigger |
| `DISABLE_SERVICE_ROW_FILTER` | Service-row filter |
| `DISABLE_DEBUG_BUNDLE` | Per-job debug bundle |
| `DISABLE_JOB_PERSISTENCE` | GCS job write-through |
| `DISABLE_JOB_STALE_REAPER` | Frozen-job deadline reaper |
| `DISABLE_MODEL_PROBE` | Job-start model availability probe |
| `DISABLE_MODEL_RETRY_BUDGET` | Per-call retry budget |

## Enable flags (default off)

| Var | Enables |
|---|---|
| `ENABLE_WM_GEOMETRY_ROUTE_B` | S12 Route B grounding (shelved; verdict bar failed) |
| `ENABLE_EVAL_CACHE` | Eval transcript cache (eval only) |
| `ENABLE_PAGE_LOCATOR` | Page locator path |

## Runtime / model config

`USE_VERTEX_AI`, `GCP_PROJECT_ID`, `GCP_LOCATION` (legacy),
`GEMINI_API_KEY` (non-Vertex), `TRANSCRIPTION_MODEL`,
`TRANSCRIPTION_LOCATION`, per-role model overrides (see
`model-config.ts`), `MAX_TILES_TOTAL`, `BATCH_TILES`,
`BATCH_CONCURRENCY`, `TILE_DPI`, `MAX_OUTPUT_TOKENS`,
`MODEL_RETRY_BUDGET_MINUTES`, `EXTRACTION_TEMPERATURE`,
`JOBS_BUCKET` / `GCS_BUCKET`.

Prod models: all roles `gemini-3.5-flash-lite` @ Vertex `us`,
NOT_FOUND fallback `gemini-3.1-flash-lite`; raster-class jobs route
transcription/watermain to `gemini-4-hydrogen` @ `us`.
