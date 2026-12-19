/**
 * Session refresh with content-length ceilings — Issue #1839
 * Hardens session refresh endpoint against denial-of-service attacks by enforcing
 * strict content-length limits and validating request payloads.
 */

export interface SessionRefreshRequest {
  sessionId: string;
  refreshToken: string;
}

export interface SessionRefreshResponse {
  accessToken: string;
  expiresIn: number;
  refreshToken?: string;
}

/** Maximum allowed content length for session refresh requests (1 MB). */
export const MAX_SESSION_REFRESH_CONTENT_LENGTH = 1024 * 1024;

/** Default timeout for session refresh requests (5 seconds). */
export const SESSION_REFRESH_TIMEOUT_MS = 5000;

/** Maximum session ID length. */
export const MAX_SESSION_ID_LENGTH = 256;

/** Maximum token length. */
export const MAX_TOKEN_LENGTH = 4096;

export class SessionRefreshError extends Error {
  constructor(
    public code: string,
    message: string,
    public statusCode: number = 400,
  ) {
    super(message);
    this.name = 'SessionRefreshError';
  }
}

/**
 * Validate content-length header to prevent large request attacks.
 */
export function validateContentLength(contentLength: string | number | undefined): {
  valid: boolean;
  error?: string;
} {
  if (contentLength === undefined || contentLength === null) {
    return { valid: false, error: 'Content-Length header is required' };
  }

  const length = typeof contentLength === 'string' ? parseInt(contentLength, 10) : contentLength;

  if (!Number.isInteger(length)) {
    return { valid: false, error: 'Content-Length must be a valid integer' };
  }

  if (length < 0) {
    return { valid: false, error: 'Content-Length cannot be negative' };
  }

  if (length === 0) {
    return { valid: false, error: 'Content-Length cannot be zero' };
  }

  if (length > MAX_SESSION_REFRESH_CONTENT_LENGTH) {
    return {
      valid: false,
      error: `Content-Length exceeds maximum of ${MAX_SESSION_REFRESH_CONTENT_LENGTH} bytes`,
    };
  }

  return { valid: true };
}

/**
 * Validate session ID format and length.
 */
export function validateSessionId(sessionId: unknown): {
  valid: boolean;
  error?: string;
} {
  if (typeof sessionId !== 'string') {
    return { valid: false, error: 'Session ID must be a string' };
  }

  if (sessionId.trim().length === 0) {
    return { valid: false, error: 'Session ID cannot be empty' };
  }

  if (sessionId.length > MAX_SESSION_ID_LENGTH) {
    return { valid: false, error: `Session ID exceeds maximum length of ${MAX_SESSION_ID_LENGTH}` };
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
    return { valid: false, error: 'Session ID contains invalid characters' };
  }

  return { valid: true };
}

/**
 * Validate refresh token format and length.
 */
export function validateRefreshToken(refreshToken: unknown): {
  valid: boolean;
  error?: string;
} {
  if (typeof refreshToken !== 'string') {
    return { valid: false, error: 'Refresh token must be a string' };
  }

  if (refreshToken.trim().length === 0) {
    return { valid: false, error: 'Refresh token cannot be empty' };
  }

  if (refreshToken.length > MAX_TOKEN_LENGTH) {
    return { valid: false, error: `Refresh token exceeds maximum length of ${MAX_TOKEN_LENGTH}` };
  }

  // JWT-like tokens have three base64url parts separated by dots
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(refreshToken)) {
    return { valid: false, error: 'Refresh token has invalid format' };
  }

  return { valid: true };
}

/**
 * Validate session refresh request data.
 */
export function validateSessionRefreshRequest(request: unknown, contentLength?: string | number): {
  valid: boolean;
  error?: string;
} {
  // Validate content-length first
  const lengthValidation = validateContentLength(contentLength);
  if (!lengthValidation.valid) {
    return lengthValidation;
  }

  // Validate request is an object
  if (typeof request !== 'object' || request === null) {
    return { valid: false, error: 'Request must be a JSON object' };
  }

  const req = request as Record<string, unknown>;

  // Validate session ID
  const sessionIdValidation = validateSessionId(req.sessionId);
  if (!sessionIdValidation.valid) {
    return sessionIdValidation;
  }

  // Validate refresh token
  const tokenValidation = validateRefreshToken(req.refreshToken);
  if (!tokenValidation.valid) {
    return tokenValidation;
  }

  // Reject unexpected fields
  const allowedFields = new Set(['sessionId', 'refreshToken']);
  for (const key of Object.keys(req)) {
    if (!allowedFields.has(key)) {
      return { valid: false, error: `Unexpected field in request: ${key}` };
    }
  }

  return { valid: true };
}

/**
 * Handle session refresh with strict content-length validation.
 * This middleware should be applied before other session handling logic.
 */
export function createSessionRefreshValidator() {
  return (req: any, _res: any, next: any): void => {
    try {
      const contentLength = req.headers['content-length'];

      // Validate content-length first to catch oversized requests early
      const lengthValidation = validateContentLength(contentLength);
      if (!lengthValidation.valid) {
        throw new SessionRefreshError('INVALID_CONTENT_LENGTH', lengthValidation.error || 'Invalid content length', 413);
      }

      // Store validated content length on request for downstream handlers
      req.validatedContentLength = parseInt(contentLength as string, 10);

      next();
    } catch (error) {
      if (error instanceof SessionRefreshError) {
        next(error);
      } else {
        next(new SessionRefreshError('INTERNAL_ERROR', 'Failed to validate session refresh request', 500));
      }
    }
  };
}

/**
 * Create a handler that processes session refresh with full validation.
 */
export function createSessionRefreshHandler(
  refreshHandler: (req: SessionRefreshRequest) => Promise<SessionRefreshResponse>,
) {
  return async (req: any, res: any, next: any): Promise<void> => {
    try {
      const contentLength = req.headers['content-length'];
      const validation = validateSessionRefreshRequest(req.body, contentLength);

      if (!validation.valid) {
        throw new SessionRefreshError('INVALID_REQUEST', validation.error || 'Invalid session refresh request', 400);
      }

      const response = await Promise.race([
        refreshHandler(req.body as SessionRefreshRequest),
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new SessionRefreshError('REQUEST_TIMEOUT', 'Session refresh request timed out', 504)),
            SESSION_REFRESH_TIMEOUT_MS,
          ),
        ),
      ]);

      res.json(response);
    } catch (error) {
      if (error instanceof SessionRefreshError) {
        res.status(error.statusCode).json({
          error: {
            code: error.code,
            message: error.message,
          },
        });
      } else {
        next(error);
      }
    }
  };
}

const inflightRefreshes = new Map<string, Promise<SessionRefreshResponse>>();
const memoizedRefreshCache = new Map<string, { value: SessionRefreshResponse; expiresAt: number }>();

/**
 * Memoize session refresh responses and coalesce concurrent server writes (#1797).
 */
export async function memoizedSessionRefresh(
  request: SessionRefreshRequest,
  writer: (req: SessionRefreshRequest) => Promise<SessionRefreshResponse>,
  ttlMs = 5000,
): Promise<SessionRefreshResponse> {
  const now = Date.now();
  const cached = memoizedRefreshCache.get(request.sessionId);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const pending = inflightRefreshes.get(request.sessionId);
  if (pending) {
    return pending;
  }

  const promise = writer(request)
    .then((res) => {
      memoizedRefreshCache.set(request.sessionId, {
        value: res,
        expiresAt: Date.now() + ttlMs,
      });
      return res;
    })
    .finally(() => {
      inflightRefreshes.delete(request.sessionId);
    });

  inflightRefreshes.set(request.sessionId, promise);
  return promise;
}
