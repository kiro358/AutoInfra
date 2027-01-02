/**
 * specialists.ts — the specialist registry (PR47 Phase 1).
 *
 * The routing design (pdf_schedule_conventions.md §2) splits the
 * pipeline into ONE generalist (the default pipeline) and specialist
 * modules, one per convention family, each with its own detector, kill
 * switch and firing record. Phase 1 does not create new specialists —
 * it FORMALISES the six mechanisms that already behave like specialists
 * behind this registry: each entry records the family it serves, its
 * detector (the gate conditions AS THEY EXIST in code — formalising
 * never retunes a threshold), and its kill switch.
 *
 * Kill-switch semantics follow the codebase's two established env
 * conventions, recorded per entry so the registry is the contract:
 *  - 'disable-when-set' (DISABLE_*): the specialist is ON by default;
 *    it is disabled when the variable is set to a truthy value — and
 *    'false' / '0' / 'no' / '' can never read as "disable" (the
 *    isDualReadTriggerDisabled / isModelProbeDisabled convention).
 *  - 'enable-unless-false' (ENABLE_*): the specialist is ON unless the
 *    variable is exactly 'false' (the image-only locator's shipped
 *    convention — recorded, not normalised, because production may
 *    already rely on its exact reading).
 *
 * Everything here is inert bookkeeping: registry membership changes no
 * behaviour. The mechanisms consult isSpecialistDisabled at their
 * existing seams, with defaults that reproduce today's behaviour
 * exactly (PR47's proof bar: byte-identical cached A/B).
 *
 * PR48 (routing Phase 2) added the first NEW specialist on this
 * registry — S2, the WM-table miner (wm-table-miner.ts) — registered
 * the same way: family, detector, kill switch, firing record.
 *
 * PR58 added S4 (COL-FRAG), the first Phase 4 specialist: a formation
 * family that was parked at n=1 (PR44) until PR56's sweep found its
 * second sighting in a second project on a second path.
 *
 * PR66 added dense-raster-tiling, a render-scale mechanism in the
 * routing-mechanism mould of dual-read / image-only-locator: a located
 * image-only office-paper page (print-to-PDF class) renders at a
 * boosted DPI so its tiles carry full-size content density.
 *
 * PR70 added S11-chamber-ogs (Stage 1 forming): labelled chamber/OGS
 * systems become blank-price structure rows with an explicit supplier-
 * price question (pr67 census: 11/26 projects, median ~21% of SALE$).
 *
 * PR94 added low-yield-dual-read, a third routing fallback beside the
 * zero-yield / zero-run-yield pair: a texty page whose solo yield is
 * near-zero despite a dense text layer (notes/prose over boxed
 * callouts the layer does not carry) is also vision-transcribed.
 */

export type SpecialistId =
  | 'S6-detached-elevation'
  | 'S7-enumeration-scope'
  | 'S9-shx-dialect'
  | 'S10-value-first'
  | 'image-only-locator'
  | 'dual-read-trigger'
  | 'low-yield-dual-read'
  | 'S2-wm-table-miner'
  | 'S4-col-frag'
  | 'dense-raster-tiling'
  | 'S11-chamber-ogs'
  | 'S12-wm-geometry'
  | 'S13-raster-hydrogen'
  | 'S14-endpoint-capture';

export interface SpecialistEntry {
  id: SpecialistId;
  /** Human name of the specialist. */
  name: string;
  /** Convention family tag(s) served (page-classifier vocabulary). */
  families: string[];
  /** The mechanism this formalises. */
  origin: string;
  /** The detector: the specialist's gate conditions as they exist in
   *  code today. A future threshold change is a new PR with its own
   *  census — never a registry edit. */
  detector: string;
  /** Kill-switch environment variable. */
  killSwitchEnv: string;
  /** Which of the codebase's two env conventions the switch follows. */
  killSwitchKind: 'disable-when-set' | 'enable-unless-false';
}

export const SPECIALIST_REGISTRY: SpecialistEntry[] = [
  {
    id: 'S6-detached-elevation',
    name: 'Detached-elevation attribution (cross-block L1)',
    families: ['detached-elevation'],
    origin: 'PR #64 (internal 42) — mechanisms M1–M5 in transcript-takeoff.ts',
    detector:
      'Per-mechanism corroboration gates inside transcript assembly: M1 a bare directional-invert ' +
      'line (direction + value >= 50, never an OPSD drawing number) adopted as an invert; M2 a ' +
      'hyphenated system-prefix read ("STM-MH 4") kept only when a plain-form read of the same ' +
      'merge group exists, ordered after it (fill-only); M3 a structure block whose label is ' +
      'within one edit of exactly one substantive clean label (rim-corroborated when several ' +
      'qualify) appended fill-only; M4 a (page, tile) carrying exactly one orphan catchbasin-group ' +
      'invert value and exactly one invert-less structure whose rim sits above it; M5 the ' +
      'operative-rim preference (displaced rim is a family value stated by >= 3 groups, the last ' +
      'rim differs by >= 0.8 m and is corroborated by >= 2 reads, the group carries an invert).',
    killSwitchEnv: 'DISABLE_DETACHED_ELEVATION',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'S7-enumeration-scope',
    name: 'Enumeration / scope guard',
    families: ['enumeration-scope'],
    origin: 'PR #48 (internal 23) — analyzeEnumerationScope in transcript-takeoff.ts + the catchbasin ceiling in reconcile.ts',
    detector:
      'Transcript label census: a catchbasin type with >= 40 hyphenated labels forming a numeric ' +
      'sequence of density >= 0.90 is a site-wide enumeration (an occurrence is excluded only ' +
      'when the occurrence itself is hyphenated); a single tile carrying >= 40 same-kind ' +
      'structure labels at density >= 0.90 is an enumeration table (a label is excluded only ' +
      'when no non-enumeration tile reads it). Plus the reconcile ceiling: a catchbasin group ' +
      'quantity above 2x the extracted network size (floor 10) is clamped to the ceiling.',
    killSwitchEnv: 'DISABLE_ENUMERATION_SCOPE',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'S9-shx-dialect',
    name: 'SHX / symbol-font dialect decoding',
    families: ['shx-dialect'],
    origin: 'PR #47 (internal 22) — decodeSymbolFontText in pdf-text.ts; decodeShxClusters in shx-decode.ts (vector path)',
    detector:
      'Text layer: an item carrying >= 2 control characters with every character <= U+0060 or in ' +
      'the symbol glyph table is rewritten by the +0x1D shift, and the result must still look ' +
      'like text (a letter survives, no control residue). Vector path: SHX stroke clusters are ' +
      'decoded against the geometric stroke codebook. Both decodings are normalisation only — ' +
      'the decoded string faces the same strict grammar as any other line.',
    killSwitchEnv: 'DISABLE_SHX_DECODE',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'S10-value-first',
    name: 'Value-first elevation dialect',
    families: ['value-first'],
    origin: 'PR #62 (internal 39) — parseDetachedElevation in transcript-takeoff.ts',
    detector:
      'Inside a transcript structure block only (where every non-label line is the structure\'s ' +
      'geometry): a value-first rim line ("277.09 T/G") or a bare decimal (parenthesised = the ' +
      'rim convention; unparenthesised = rim when the block has no rim yet, else an invert). ' +
      'OPSD standard-drawing numbers and values < 50 are always refused. The shared keyword-first ' +
      'grammar (parseElevation) is untouched; this dialect is tried only after it refuses.',
    killSwitchEnv: 'DISABLE_VALUE_FIRST_ELEVATIONS',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'image-only-locator',
    name: 'Image-only locator re-look',
    families: ['raster-image-only'],
    origin: 'PR #51 (internal 26) — the locator union\'s image-only pass in extraction.ts',
    detector:
      'A page outside the located set with no usable text layer (not texty, no annotation form) ' +
      'whose drawn content passes the drawn gate and whose rendered thumbnail the visual ' +
      're-check confirms as servicing content; admissions are capped per job ' +
      '(MAX_IMAGE_ONLY_ADMISSIONS). The model citizen: own gate, cap, kill switch and a ' +
      'diagnostics reason (\'image-only-locator\' in the locator union record).',
    killSwitchEnv: 'ENABLE_IMAGE_ONLY_LOCATOR',
    killSwitchKind: 'enable-unless-false',
  },
  {
    id: 'dual-read-trigger',
    name: 'Dual-read trigger (router dispatch rule #1)',
    families: ['partial-layer', 'drawn-schedule'],
    origin: 'PR 46, shipped as GitHub PR #65 — assembleHybridTakeoff in extraction.ts',
    detector:
      'A texty page the zero-yield and zero-run-yield fallbacks leave text-only (solo yield ' +
      '>= 1 WITH >= 1 pipe run) whose text layer carries ZERO elevation items, >= 50 ' +
      'callout-keyword hits, and >= 10,000 measured vector path operators. All three signals ' +
      'at routing time; without an injected drawn-content measurer the trigger cannot fire.',
    killSwitchEnv: 'DISABLE_DUAL_READ_TRIGGER',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'low-yield-dual-read',
    name: 'Low-yield texty-page dual-read (PR94 empty-audit fix 2)',
    families: ['partial-layer', 'notes-over-callouts'],
    origin: 'PR 94 — assembleHybridTakeoff fallback loop in extraction.ts; empty-audit 075 (texty p1/p2 yielded 2/3 entities, 1 run each, over ~8k text chars while the boxed callouts never entered the layer)',
    detector:
      'A texty page the zero-yield and zero-run-yield fallbacks leave text-only whose solo ' +
      'yield is <= 3 entities with <= 1 pipe run while its text layer carries >= 3,000 ' +
      'characters. Healthy texty pages yield 10-45; dev-corpus firing set ~6 pages / 5 ' +
      'projects. Fired pages are also vision-transcribed, text facts kept, text wins the merge.',
    killSwitchEnv: 'DISABLE_LOW_YIELD_DUAL_READ',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'S2-wm-table-miner',
    name: 'WM-table miner (designer-printed watermain lengths)',
    families: ['wm-table'],
    origin: 'PR 48 (routing Phase 2) — first NEW specialist on this registry; the surviving sub-finding of the PR 29 vision pilot (a designer-printed WM table read 3/3 exact where geometry routes read 0)',
    detector:
      'A located page\'s text layer (or a transcript tile) carries a designer watermain length ' +
      'table: a standalone "WATERMAIN LENGTH(S)" title over a grid of >= 2 data rows whose first ' +
      'cell is a standard diameter (Nmm, exact after snapping) and whose remaining cells are ' +
      'plain positive numbers — one length column, per-scope columns (BLDG / PHASE / BLK / AREA) ' +
      'summed as the estimator sums them, or an explicit TOTAL column. Mining is FILL-ONLY: a ' +
      'diameter\'s printed total attaches only when the generalist stated NO length for that ' +
      'diameter anywhere (every segment length 0); a stated segment, a diameter with no ' +
      'generalist row (harvesting is not this specialist\'s scope), or two tables disagreeing ' +
      'on a diameter each refuse the fill and are recorded. ' +
      'Vision hook (PR 49, detector rebased PR 50, same kill switch): when NO channel claimed ' +
      'a table and a fill is still possible, a located non-texty page whose text layer is ' +
      'glyph garbage (>= 50 items, >= 40% single-character), whose recorded Phase-0 ' +
      'classification is claimed P2/P5, and whose own readable items carry its sheet title ' +
      'naming SERVICING (a title-shaped item of <= 40 chars — "SERVICING PLAN") earns ONE ' +
      'targeted vision read, at most 3 per job — mined through the identical grammar as ' +
      'channel \'vision\'. The stroke-font case (Panattoni) where the table exists in no ' +
      'text layer at all. (PR 49\'s transcript-fragment signature was dropped in PR 50: the ' +
      'live gate proved it a frozen-cache artifact.)',
    killSwitchEnv: 'DISABLE_WM_TABLE_MINER',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'S4-col-frag',
    name: 'Fragmented callout reassembly (COL-FRAG)',
    families: ['col-frag'],
    origin: 'PR 58 — first Phase 4 specialist, unparked by PR 56\'s second-sighting sweep (Oakville text path, PR 44; Stevenson transcript path, PR 56)',
    detector:
      'A run callout split at the length|diameter boundary leaves a length-only head: a line ' +
      'fully consumed by an optional status prefix, one length, and an optional trailing dash ' +
      '("PROPOSED 7.47m", "8.2m -"). The join commits ONLY under the parseColFragJoin ' +
      'conjunction: the first continuation line is diameter-bearing and supplies the parsed ' +
      'diameter, the joined text parses as a complete not-existing callout WITH a slope, and ' +
      'the joined text is fully consumed by callout vocabulary. Both joiners apply it ' +
      '(joinBlockLines in transcript-takeoff.ts, mergeLines in text-takeoff.ts, via head ' +
      'form (c) of isDanglingRunHead in callout-parser.ts); anything else leaves the lines ' +
      'untouched.',
    killSwitchEnv: 'DISABLE_COL_FRAG',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'dense-raster-tiling',
    name: 'Dense-raster tiling (print-to-PDF render-scale boost)',
    families: ['raster-image-only'],
    origin: 'PR 66 — Keele 10533 live failure (2026-12-30): a full-size set printed to letter arrived image-only with a 792x612pt box and points-driven tiling gave it 2 tiles/page instead of ~20, returning $18k of a $377k takeoff with no error',
    detector:
      'A located page about to be tiled whose text layer carries <= 10 items (no usable text ' +
      'layer; a stray stamp still qualifies) AND whose page box long edge is < 1100pt ' +
      '(office paper: letter 792 / A4 842 / legal 1008; tabloid and ARCH B half-size plots ' +
      'at 1224 / 1296 are excluded and keep their validated tiling) renders at a boosted ' +
      'DPI targeting a ~6600px long edge, capped at 600 DPI (letter lands at exactly 600 ' +
      '-> 20 tiles, inside the per-page cap). Both signals are read at tile-planning time ' +
      'from the page text extraction; an unreadable signal refuses the boost (fail-closed). ' +
      'PR66 census: zero of 135 golden pages satisfy the conjunction. Firings are recorded ' +
      'per page (denseRasterDpi in PageDiagnostics) and in the AUDIT sheet.',
    killSwitchEnv: 'DISABLE_DENSE_RASTER_TILING',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'S11-chamber-ogs',
    name: 'Chamber/OGS forming (Stage 1: formed, blank price, question)',
    families: ['chamber-ogs'],
    origin: 'PR 70 — pr67 census + design; Keele CULTEC/JF second sighting after 073 Shoppers',
    detector:
      'Per transcript block / text line: a chamber-family signal (brand CULTEC/JELLYFISH/' +
      'STORMCEPTOR, model code incl. XLHD product form and brand+JF block form, or system ' +
      'noun GALLERY/TANK/CHAMBER/BFP) AND callout shape (short, label-anchored or block-' +
      'headed; numbered gallery/tank/valve-chamber, or whole-line tank with stated area/' +
      'volume) AND not existing, not by-other, not spec prose (SHALL/SEE DETAIL/ASTM/AWWA/' +
      'PER T-). Suspect tier (MC/SC codes per PR25, unnumbered generic systems, prose ' +
      'mentions) records diagnostics and forms nothing. Budget <= 8 chamber facts/job. ' +
      'Stage 1 pricing: blank + withheld supplier-price question, never an invented price.',
    killSwitchEnv: 'DISABLE_CHAMBER_OGS',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'S12-wm-geometry',
    name: 'Watermain geometry (derived lengths, SME scale-off calibration)',
    families: ['watermain-geometry'],
    origin: 'PR 77 — pr76 census/design; Keele WM gap ~$43k (lengths not printed, transcripts carry no coordinates)',
    detector:
      'A watermain diameter fact with no stated length on a located servicing sheet. Route A: ' +
      'positioned-text anchors on text/vector sheets. Route B (PR90 v2): one dedicated per-tile ' +
      'endpoint-anchored grounding pass over the servicing page tiles on raster sheets ' +
      '(connection -> tee -> building entry nodes; shared-trench/branch model; whole-sheet ' +
      'grounding proven bad, pr76). PR91: model supplies anchors only, length measured by ' +
      'deterministic geodesic edge following on ink (wm-edge.ts; kill DISABLE_WM_EDGE_FOLLOWING). ' +
      'Model tracing SHELVED default-off behind ' +
      'ENABLE_WM_GEOMETRY_ROUTE_B=true: PR90 live verdict bar failed (Keele 38/blank, 42/45, ' +
      '40/36 vs desired 43/36; calibration spread 0.3-1.0% solved, tracing variance not). ' +
      'Calibration: >=3 fact-verified length-labelled reference runs (>=10m each, selected from ' +
      'sewer facts, model only grounds them), spread <=7% prices, else withhold + flag (v1 ' +
      'priced-uncertain tier dropped). Tee-aware duplicate guard withholds a copy-paste trace; ' +
      'equal lengths with tee geometry price (shared-trench corpus norm). Derived lengths ' +
      'rounded up, provenance-labelled in AUDIT; stated length always beats derived. Specials from ' +
      'the same pass cross-checked against route bends; disagreement flags, never invents. ' +
      'Firing/gate state recorded in diagnostics every job.',
    killSwitchEnv: 'DISABLE_WM_GEOMETRY',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'S13-raster-hydrogen',
    name: 'Raster-class transcription routing (Hydrogen)',
    families: ['transcription-routing'],
    origin: 'PR 80 — 2026-12-30 model A/B: Gerrard lite 33.0 -> Hydrogen 68.7 detF1; vector subjects neutral/negative',
    detector:
      '>=25% of located final pages carry zero text-layer characters (Gerrard 3/7; Ultimate/' +
      'Stevenson/Holiday/Uxbridge 0), decided after the locator and before transcription. ' +
      'Transcription/single/watermain roles run gemini-4-hydrogen @ us for the job; env model ' +
      'overrides win; job-start probe + NOT_FOUND fallback to lite, loud-logged.',
    killSwitchEnv: 'DISABLE_RASTER_HYDROGEN',
    killSwitchKind: 'disable-when-set',
  },
  {
    id: 'S14-endpoint-capture',
    name: 'Sewer run endpoint capture (vision)',
    families: ['endpoint-capture'],
    origin: 'PR 88 — PR85 depth/traversal dormant: 0/444 cached runs endpoint-named',
    detector:
      '>=2 dimension-only sewer runs and >=2 captured structures after hybrid assembly. ' +
      'ONE vision pass over servicing-page tiles reads run endpoints; a run relabels only on a ' +
      'unique length+diameter(+system) match with both endpoints resolving to captured ' +
      'structures/termini. Ambiguous stays dimension-only, flagged; stated labels never overwritten.',
    killSwitchEnv: 'DISABLE_ENDPOINT_CAPTURE',
    killSwitchKind: 'disable-when-set',
  },
];

const BY_ID = new Map(SPECIALIST_REGISTRY.map((e) => [e.id, e]));

export function specialistEntry(id: SpecialistId): SpecialistEntry {
  const entry = BY_ID.get(id);
  if (!entry) throw new Error(`unknown specialist id: ${id}`);
  return entry;
}

/**
 * True when the specialist's kill switch disables it in `env`. Each
 * entry's own convention decides (see the module header): a DISABLE_*
 * switch reads truthy-but-not-'false'/'0'/'no' as disable; the
 * ENABLE_* switch reads only the exact string 'false' as disable.
 */
export function isSpecialistDisabled(
  id: SpecialistId,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const entry = specialistEntry(id);
  const v = env[entry.killSwitchEnv];
  if (entry.killSwitchKind === 'enable-unless-false') return v === 'false';
  if (v === undefined) return false;
  const t = v.trim().toLowerCase();
  return t !== '' && t !== 'false' && t !== '0' && t !== 'no';
}
