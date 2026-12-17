import { describe, it, expect } from 'vitest';
import {
  validateContentLength,
  validateSessionId,
  validateRefreshToken,
  validateSessionRefreshRequest,
  SessionRefreshError,
} from '../session_refresh';

describe('Session Refresh Validators', () => {
  describe('validateContentLength', () => {
    it('accepts valid content lengths', () => {
      expect(validateContentLength(1000)).toEqual({ valid: true });
      expect(validateContentLength('5000')).toEqual({ valid: true });
    });

    it('rejects undefined content length', () => {
      expect(validateContentLength(undefined)).toEqual({
        valid: false,
        error: 'Content-Length header is required',
      });
    });

    it('rejects negative content length', () => {
      expect(validateContentLength(-100)).toEqual({
        valid: false,
        error: 'Content-Length cannot be negative',
      });
    });

    it('rejects zero content length', () => {
      expect(validateContentLength(0)).toEqual({
        valid: false,
        error: 'Content-Length cannot be zero',
      });
    });

    it('rejects content length exceeding maximum', () => {
      expect(validateContentLength(1024 * 1024 + 1)).toEqual({
        valid: false,
        error: 'Content-Length exceeds maximum of 1048576 bytes',
      });
    });

    it('rejects non-integer content length', () => {
      expect(validateContentLength('invalid')).toEqual({
        valid: false,
        error: 'Content-Length must be a valid integer',
      });
    });
  });

  describe('validateSessionId', () => {
    it('accepts valid session IDs', () => {
      expect(validateSessionId('sess_abc123')).toEqual({ valid: true });
      expect(validateSessionId('session-456')).toEqual({ valid: true });
    });

    it('rejects empty session ID', () => {
      expect(validateSessionId('')).toEqual({ valid: false, error: 'Session ID cannot be empty' });
    });

    it('rejects session ID exceeding length', () => {
      expect(validateSessionId('a'.repeat(257))).toEqual({
        valid: false,
        error: 'Session ID exceeds maximum length of 256',
      });
    });

    it('rejects session ID with invalid characters', () => {
      expect(validateSessionId('session@123')).toEqual({
        valid: false,
        error: 'Session ID contains invalid characters',
      });
      expect(validateSessionId('session.456')).toEqual({
        valid: false,
        error: 'Session ID contains invalid characters',
      });
    });

    it('rejects non-string session ID', () => {
      expect(validateSessionId(123)).toEqual({
        valid: false,
        error: 'Session ID must be a string',
      });
    });
  });

  describe('validateRefreshToken', () => {
    it('accepts valid JWT-like tokens', () => {
      const validToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
      expect(validateRefreshToken(validToken)).toEqual({ valid: true });
    });

    it('rejects empty token', () => {
      expect(validateRefreshToken('')).toEqual({
        valid: false,
        error: 'Refresh token cannot be empty',
      });
    });

    it('rejects token exceeding maximum length', () => {
      expect(validateRefreshToken('a'.repeat(4097))).toEqual({
        valid: false,
        error: 'Refresh token exceeds maximum length of 4096',
      });
    });

    it('rejects token with invalid format', () => {
      expect(validateRefreshToken('not.a.jwt')).toEqual({
        valid: false,
        error: 'Refresh token has invalid format',
      });
      expect(validateRefreshToken('invalid_token')).toEqual({
        valid: false,
        error: 'Refresh token has invalid format',
      });
    });

    it('rejects non-string token', () => {
      expect(validateRefreshToken(123)).toEqual({
        valid: false,
        error: 'Refresh token must be a string',
      });
    });
  });

  describe('validateSessionRefreshRequest', () => {
    const validRequest = {
      sessionId: 'sess_123',
      refreshToken: 'eyJ.eyJ.eyJ',
    };

    it('accepts valid request with valid content length', () => {
      expect(validateSessionRefreshRequest(validRequest, 1000)).toEqual({ valid: true });
    });

    it('rejects request without required fields', () => {
      const invalid = { sessionId: 'sess_123' };
      expect(validateSessionRefreshRequest(invalid, 1000)).toEqual({
        valid: false,
        error: expect.stringContaining('Refresh token'),
      });
    });

    it('rejects request with extra fields', () => {
      const invalid = { ...validRequest, extra: 'field' };
      expect(validateSessionRefreshRequest(invalid, 1000)).toEqual({
        valid: false,
        error: 'Unexpected field in request: extra',
      });
    });

    it('rejects request if content length exceeds limit', () => {
      expect(validateSessionRefreshRequest(validRequest, 1024 * 1024 + 1)).toEqual({
        valid: false,
        error: expect.stringContaining('Content-Length'),
      });
    });

    it('rejects non-object request', () => {
      expect(validateSessionRefreshRequest('not an object', 1000)).toEqual({
        valid: false,
        error: 'Request must be a JSON object',
      });
    });
  });

  describe('SessionRefreshError', () => {
    it('creates error with proper properties', () => {
      const error = new SessionRefreshError('TEST_ERROR', 'Test message', 400);
      expect(error.code).toBe('TEST_ERROR');
      expect(error.message).toBe('Test message');
      expect(error.statusCode).toBe(400);
    });

    it('defaults to status code 400', () => {
      const error = new SessionRefreshError('TEST_ERROR', 'Test message');
      expect(error.statusCode).toBe(400);
    });
  });
});
