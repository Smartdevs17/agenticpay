const PASSED_THROUGH = ['Allow', 'X-Trace-Id', 'X-Request-Id'];

/**
 * Headers from a route handler's response that the edge keeps when it rebuilds
 * the response. A handler that says `no-store` overrides the edge's caching.
 */
export function preservedHandlerHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  if (response.headers.get('cache-control')?.includes('no-store')) headers['Cache-Control'] = 'no-store';
  for (const name of PASSED_THROUGH) {
    const value = response.headers.get(name);
    if (value) headers[name] = value;
  }
  return headers;
}
