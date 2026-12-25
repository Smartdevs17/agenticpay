/**
 * Edge entry point for the credential vault (#1759).
 *
 * The backend remains authoritative for JWT verification, rollout decisions,
 * role checks, validation, idempotency and encrypted storage. The edge only
 * forwards the verified-by-backend bearer credential and the request
 * correlation/idempotency headers. Secret-bearing traffic is never cached or
 * logged here.
 */
import { backendFetch, type ServiceAuthEnv } from '../../serviceAuth';

export interface CredentialVaultEntryEnv extends ServiceAuthEnv {
  API_BASE_URL: string;
}

const PROXY_SCOPES = ['edge:proxy', 'edge:forward-client-ip'] as const;
const VAULT_PATHS = new Set([
  '/api/v1/credential-vault/availability',
  '/api/v1/credential-vault/entries',
]);

/**
 * GET /api/v1/credential-vault/availability
 * POST /api/v1/credential-vault/entries
 */
export async function handleCredentialVaultEntry(
  request: Request,
  env: CredentialVaultEntryEnv,
  url: URL,
  userId: string | null,
): Promise<Response> {
  if (!userId || !request.headers.get('authorization')?.startsWith('Bearer ')) {
    return Response.json(
      { error: { code: 'ERR_AUTH_UNAUTHENTICATED', message: 'Authentication required' } },
      { status: 401, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (!VAULT_PATHS.has(url.pathname)) {
    return Response.json(
      { error: { code: 'NOT_FOUND' } },
      { status: 404, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const allowedMethod = url.pathname.endsWith('/availability') ? 'GET' : 'POST';
  if (request.method !== allowedMethod) {
    return Response.json(
      { error: { code: 'METHOD_NOT_ALLOWED' } },
      { status: 405, headers: { 'Cache-Control': 'no-store', Allow: allowedMethod } },
    );
  }

  const headers = new Headers({
    'Authorization': request.headers.get('authorization')!,
    'Content-Type': request.headers.get('content-type') ?? 'application/json',
    'X-Forwarded-For': request.headers.get('cf-connecting-ip') ?? '',
    'X-Real-IP': request.headers.get('cf-connecting-ip') ?? '',
  });
  for (const name of ['idempotency-key', 'x-request-id']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  try {
    const backendUrl = `${env.API_BASE_URL}${url.pathname}${url.search}`;
    const backendResponse = await backendFetch(env, backendUrl, {
      scopes: [...PROXY_SCOPES],
      method: request.method,
      headers,
      ...(request.method === 'POST' ? { body: request.body } : {}),
    });

    // Do not read, parse, log or cache the secret-bearing request or response.
    const responseHeaders = new Headers({
      'Cache-Control': 'no-store',
      'Content-Type': backendResponse.headers.get('content-type') ?? 'application/json',
    });
    for (const name of ['x-request-id', 'x-trace-id']) {
      const value = backendResponse.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    return new Response(backendResponse.body, {
      status: backendResponse.status,
      headers: responseHeaders,
    });
  } catch {
    return Response.json(
      { error: { code: 'CREDENTIAL_VAULT_UNAVAILABLE' } },
      { status: 502, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
