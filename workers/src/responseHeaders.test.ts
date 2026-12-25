import { describe, expect, it } from 'vitest';
import { preservedHandlerHeaders } from './responseHeaders';

describe('preservedHandlerHeaders', () => {
  it('keeps no-store, Allow and the trace id from the handler', () => {
    const response = new Response(null, {
      status: 405,
      headers: { 'Cache-Control': 'no-store', Allow: 'POST', 'X-Trace-Id': 'ray-123', 'X-Request-Id': 'req-123', 'X-Other': 'dropped' },
    });

    expect(preservedHandlerHeaders(response)).toEqual({
      'Cache-Control': 'no-store',
      Allow: 'POST',
      'X-Trace-Id': 'ray-123',
      'X-Request-Id': 'req-123',
    });
  });

  it('leaves caching to the edge when the handler does not forbid it', () => {
    const response = new Response('{}', { headers: { 'Cache-Control': 'max-age=600' } });

    expect(preservedHandlerHeaders(response)).toEqual({});
  });
});
