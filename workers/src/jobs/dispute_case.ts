/**
 * Worker job for streaming dispute case updates (#1796).
 */

export interface DisputeCaseJobPayload {
  caseId: string;
  cursor?: number;
}

export const disputeCaseJobMetrics = {
  processed: 0,
  failed: 0,
};

export async function* streamDisputeCaseJob(
  payload: DisputeCaseJobPayload,
): AsyncGenerator<{ caseId: string; offset: number; status: string }> {
  try {
    const start = payload.cursor ?? 0;
    disputeCaseJobMetrics.processed += 1;
    yield {
      caseId: payload.caseId,
      offset: start,
      status: 'streamed',
    };
  } catch (err) {
    disputeCaseJobMetrics.failed += 1;
    throw err;
  }
}
