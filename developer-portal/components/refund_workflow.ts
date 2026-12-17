export type RefundWorkflowRequest =
  | { action: 'evaluate'; evaluation: Record<string, unknown> }
  | { action: 'process'; refundId: string };

export interface RefundWorkflowResult<T = unknown> {
  data: T;
}

export class RefundWorkflowClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'RefundWorkflowClientError';
  }
}

/**
 * Calls the edge workflow locally by default; production can override the URL
 * without requiring another development-time configuration step.
 */
export async function runRefundWorkflow<T = unknown>(
  input: RefundWorkflowRequest,
  options: {
    endpoint?: string;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<RefundWorkflowResult<T>> {
  const response = await (options.fetcher ?? fetch)(options.endpoint ?? '/api/v1/refund-workflow', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal: options.signal,
  });

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new RefundWorkflowClientError('Refund workflow returned an invalid response', response.status);
  }
  if (!response.ok) {
    const message =
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      typeof body.error === 'object' &&
      body.error !== null &&
      'message' in body.error &&
      typeof body.error.message === 'string'
        ? body.error.message
        : 'Refund workflow request failed';
    throw new RefundWorkflowClientError(message, response.status);
  }
  return body as RefundWorkflowResult<T>;
}
