/**
 * GET /api/jobs/[id]/debug — download the per-job debug bundle (PR78).
 *
 * Same access surface as GET /api/jobs/[id] (knowledge of the job id);
 * the bundle contains drawing transcripts, so it is never exposed any
 * wider than the workbook itself. Persisted with the job result under
 * jobs/<id>/debug.json with the same 7-day lifecycle. Absent when the
 * job predates PR78, is still running/failed (no result), or
 * DISABLE_DEBUG_BUNDLE was set — all reported as a plain 404 reason.
 */
import { NextResponse } from 'next/server';
import { jobStore } from '@/lib/jobs';
import type { ProcessResponse } from '@/lib/types';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const job = await jobStore.getAsync(id);
  if (!job) {
    return NextResponse.json({ error: 'Unknown job.' }, { status: 404 });
  }
  const result = job.result as ProcessResponse | undefined;
  if (job.status !== 'completed' || !result?.debugBundle) {
    return NextResponse.json(
      {
        error:
          job.status === 'completed'
            ? 'No debug bundle for this job (predates PR78 or DISABLE_DEBUG_BUNDLE was set).'
            : `Job is ${job.status}; the debug bundle is written on completion. Check structured logs for event job.heartbeat / job.failed with this jobId.`,
        status: job.status,
        stage: job.stage,
        failureKind: job.failureKind,
        diagnostic: job.diagnostic,
        lastProgressAt: job.lastProgressAt,
      },
      { status: 404, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  return new NextResponse(JSON.stringify(result.debugBundle, null, 2), {
    headers: {
      'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="autoinfra-debug-${id}.json"`,
      'Cache-Control': 'no-store',
    },
  });
}
