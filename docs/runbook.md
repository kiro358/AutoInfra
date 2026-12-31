# Runbook

## A job looks wrong
Download its debug bundle (`GET /api/jobs/[id]/debug`) — see
`docs/debugging-a-job.md`. Check routing decision, specialist
firings, drops with reason codes, blank/proxy price rows, stage
timings, per-model cost before touching code.

## A job looks stuck
Job view shows stage, elapsed, heartbeat age, queue position.
Guarantee: terminal within 30 min + one poll/sweep tick. A deploy
restart terminalizes in-flight jobs as `interrupted` — resubmit.
Parallel submissions queue (single worker); second finishing first
means the first was orphaned by a deploy overlap.

## Deploy didn't land
CI verify gates deploys. A deterministic test failure on main
stalls every deploy silently from the app's side. Check Actions
runs for recent main pushes; reproduce CI steps locally
(tsc + vitest + next build). Redeploy trigger: labelled
comment-only commit (no `workflow_dispatch`).

## Totals look wrong in preview
Delivered workbooks carry true cached values; SUMMARY is the first
sheet and the completion UI shows the grand total + section bridge.
A subtotal on a section sheet is not the grand total. Blank-price
rows (supplier-quoted chambers) and proxy-priced rows are flagged
in PRICING CHECK — totals exclude blanks by design.

## Shipping a change
Gates: vitest + tsc + next build, eval gate, cached A/B ×26 with
per-project veto, live proof with money coverage. Parallel lanes:
separate testbed copy/branch/evidence, serialize merges, rebase +
re-run gates on the exact merge candidate, grep prior-PR markers
(enforced by `prior-pr-markers.test.ts`), verify branch tree paths
(push paths are repo-root-relative). Workflow files cannot be
edited via the GitHub connector (no `workflow` scope).
