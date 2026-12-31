/**
 * POST /api/process — validate an upload and start a background takeoff job.
 *
 * Returns 202 `{ jobId }` immediately; poll GET /api/jobs/[id] for progress and
 * the result. (Running the whole extraction inside this request is what caused
 * the production 504s — see lib/jobs.ts.)
 */
import { NextRequest, NextResponse } from 'next/server';
import { extractFromPDF } from '@/lib/extraction';
import { priceTakeoff } from '@/lib/costing-rules';
import { populateTemplate, type PopulateReport } from '@/lib/spreadsheet';
import {
  buildDebugBundle,
  classifyFailure,
  errorFields,
  isDebugBundleDisabled,
  logEvent,
  noteStage,
  specialistKillSwitchState,
  withJobDebug,
} from '@/lib/observability';
import { generateQuote } from '@/lib/quote-generator';
import { jobStore, JobCapacityError } from '@/lib/jobs';
import {
  InputError,
  parseMode,
  parseParams,
  parseProjectName,
  validatePdf,
} from '@/lib/process-input';
import type { ProcessResponse } from '@/lib/types';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    let formData: FormData;
    try {
      formData = await request.formData();
    } catch {
      throw new InputError('Expected a multipart/form-data upload with a "pdf" field.');
    }

    const file = formData.get('pdf');
    if (!(file instanceof File)) {
      throw new InputError('No PDF file provided.');
    }

    const pdfBuffer = Buffer.from(await file.arrayBuffer());
    validatePdf(pdfBuffer, file.name || 'upload.pdf');

    const mode = parseMode(formData.get('extractionMode'));
    const params = parseParams(formData.get('params'));
    const projectName = parseProjectName(
      formData.get('projectName') || file.name.replace(/\.pdf$/i, '')
    );

    const jobId = jobStore.start(file.name || 'upload.pdf', (setStage, id) =>
      withJobDebug(id, file.name || 'upload.pdf', async (ctx) => {
        logEvent('INFO', 'job.started', {
          mode: mode ?? 'default',
          pdfBytes: pdfBuffer.length,
          specialists: specialistKillSwitchState(),
          debugBundle: !isDebugBundleDisabled(),
        });
        try {
          // Stage 1: physical facts only (no pricing)
          noteStage('extracting');
          const facts = await extractFromPDF(pdfBuffer, projectName, undefined, { mode });
          logEvent('INFO', 'extraction.done', {
            structures: facts.structures.length,
            sewers: facts.sewers.length,
            watermain: facts.watermain.length,
            warnings: facts.warnings.length,
            cost: facts.cost ?? null,
            diagnostics: facts.diagnostics
              ? {
                  mode: facts.diagnostics.mode,
                  durationMs: facts.diagnostics.durationMs,
                  finalPages: facts.diagnostics.locator.finalPages,
                  tiles: facts.diagnostics.tiles,
                  specialists: facts.diagnostics.specialists ?? null,
                  modelFallback: facts.diagnostics.modelFallback ?? null,
                }
              : null,
          });

          // Stage 2: deterministic costing rules -> priced takeoff
          setStage('pricing');
          noteStage('pricing');
          const extraction = priceTakeoff(facts);
          logEvent('INFO', 'pricing.done', {
            manholes: extraction.manholes.length,
            sewers: extraction.sewers.length,
            withheld: extraction.withheld?.length ?? 0,
            warnings: extraction.warnings.length,
          });

          // Stage 3: workbook + quote
          setStage('documents');
          noteStage('documents');
          const report: PopulateReport = { summaryCells: {}, summaryErrors: [] };
          // PR84: workbook and quote are independent outputs of the same
          // priced extraction — overlap them instead of serialising.
          const [xlsxBuffer, quoteBuffer] = await Promise.all([
            populateTemplate(extraction, params, report),
            generateQuote(extraction, params),
          ]);
          noteStage('done');
          logEvent('INFO', 'documents.done', {
            summaryCells: report.summaryCells,
            summaryErrors: report.summaryErrors,
          });

          const response: ProcessResponse = {
            projectId: id,
            extraction,
            xlsxBase64: xlsxBuffer.toString('base64'),
            quoteBase64: quoteBuffer.toString('base64'),
            status: 'completed',
            totals: report.totals,
            cost: facts.cost,
            processedAt: new Date().toISOString(),
            ...(isDebugBundleDisabled()
              ? {}
              : {
                  debugBundle: buildDebugBundle({
                    ctx,
                    status: 'completed',
                    facts,
                    extraction,
                    workbookSummaryCells: report.summaryCells,
                    workbookSummaryErrors: report.summaryErrors,
                  }),
                }),
          };
          return response;
        } catch (err) {
          ctx.failure = {
            kind: classifyFailure(err),
            message: err instanceof Error ? err.message : String(err),
          };
          logEvent('ERROR', 'job.work_failed', {
            failureKind: ctx.failure.kind,
            ...errorFields(err),
          });
          throw err;
        }
      })
    );

    return NextResponse.json({ jobId }, { status: 202 });
  } catch (error) {
    if (error instanceof InputError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof JobCapacityError) {
      return NextResponse.json({ error: error.message }, { status: 429 });
    }
    console.error('Process submission error:', error);
    return NextResponse.json({ error: 'Could not start processing.' }, { status: 500 });
  }
}
