/**
 * debounce.test.ts — Tests for Issue #1814
 *
 * Tests debounce functionality for dispute case handling with AVIF support.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { debounce, debounceAsync, throttle } from './debounce.js';

describe('Debounce Utility', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('debounce', () => {
    it('should delay execution until after delay period', async () => {
      const func = vi.fn();
      const debounced = debounce(func, { delay: 100 });

      debounced();
      expect(func).not.toHaveBeenCalled();

      vi.advanceTimersByTime(50);
      expect(func).not.toHaveBeenCalled();

      vi.advanceTimersByTime(50);
      await Promise.resolve();
      expect(func).toHaveBeenCalledTimes(1);
    });

    it('should reset timer on subsequent calls', async () => {
      const func = vi.fn();
      const debounced = debounce(func, { delay: 100 });

      debounced();
      vi.advanceTimersByTime(50);
      
      debounced(); // Reset timer
      vi.advanceTimersByTime(50);
      expect(func).not.toHaveBeenCalled();

      vi.advanceTimersByTime(50);
      await Promise.resolve();
      expect(func).toHaveBeenCalledTimes(1);
    });

    it('should respect maxWait option', async () => {
      const func = vi.fn();
      const debounced = debounce(func, { delay: 100, maxWait: 200 });

      debounced();
      vi.advanceTimersByTime(50);
      
      debounced();
      vi.advanceTimersByTime(50);
      
      debounced();
      vi.advanceTimersByTime(50);
      
      debounced();
      vi.advanceTimersByTime(50);
      
      await Promise.resolve();
      expect(func).toHaveBeenCalledTimes(1); // Forced by maxWait
    });

    it('should execute on leading edge when specified', async () => {
      const func = vi.fn();
      const debounced = debounce(func, { delay: 100, leading: true, trailing: false });

      debounced();
      await Promise.resolve();
      expect(func).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(100);
      await Promise.resolve();
      expect(func).toHaveBeenCalledTimes(1); // No trailing execution
    });

    it('should cancel pending execution', async () => {
      const func = vi.fn();
      const debounced = debounce(func, { delay: 100 });

      debounced();
      debounced.cancel();

      vi.advanceTimersByTime(100);
      await Promise.resolve();
      expect(func).not.toHaveBeenCalled();
    });

    it('should flush immediately', async () => {
      const func = vi.fn(() => 'result');
      const debounced = debounce(func, { delay: 100 });

      debounced();
      const result = await debounced.flush();

      expect(func).toHaveBeenCalledTimes(1);
      expect(result).toBe('result');
    });

    it('should track pending state', () => {
      const func = vi.fn();
      const debounced = debounce(func, { delay: 100 });

      expect(debounced.pending()).toBe(false);
      
      debounced();
      expect(debounced.pending()).toBe(true);

      vi.advanceTimersByTime(100);
      expect(debounced.pending()).toBe(false);
    });
  });

  describe('debounceAsync', () => {
    it('should work with async functions', async () => {
      const asyncFunc = vi.fn(async (value: string) => {
        await Promise.resolve();
        return value.toUpperCase();
      });

      const debounced = debounceAsync(asyncFunc, { delay: 100 });

      const promise = debounced('test');
      vi.advanceTimersByTime(100);
      
      const result = await promise;
      expect(result).toBe('TEST');
      expect(asyncFunc).toHaveBeenCalledTimes(1);
    });

    it('should batch multiple calls into one execution', async () => {
      const asyncFunc = vi.fn(async (value: string) => value);
      const debounced = debounceAsync(asyncFunc, { delay: 100 });

      const promise1 = debounced('first');
      const promise2 = debounced('second');
      const promise3 = debounced('third');

      vi.advanceTimersByTime(100);
      
      const [result1, result2, result3] = await Promise.all([promise1, promise2, promise3]);
      
      expect(asyncFunc).toHaveBeenCalledTimes(1);
      expect(asyncFunc).toHaveBeenCalledWith('third'); // Last call wins
      expect(result1).toBe('third');
      expect(result2).toBe('third');
      expect(result3).toBe('third');
    });
  });

  describe('throttle', () => {
    it('should execute immediately on first call', async () => {
      const func = vi.fn();
      const throttled = throttle(func, 100);

      throttled();
      await Promise.resolve();
      expect(func).toHaveBeenCalledTimes(1);
    });

    it('should ignore subsequent calls within interval', async () => {
      const func = vi.fn();
      const throttled = throttle(func, 100);

      throttled();
      await Promise.resolve();
      
      throttled();
      throttled();
      throttled();
      
      vi.advanceTimersByTime(50);
      await Promise.resolve();
      
      expect(func).toHaveBeenCalledTimes(1);
    });

    it('should allow execution after interval passes', async () => {
      const func = vi.fn();
      const throttled = throttle(func, 100);

      throttled();
      await Promise.resolve();
      expect(func).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(100);
      
      throttled();
      await Promise.resolve();
      expect(func).toHaveBeenCalledTimes(2);
    });
  });

  describe('Dispute Case - Real World Scenario', () => {
    it('should debounce rapid dispute evidence uploads', async () => {
      const uploadEvidence = vi.fn(async (disputeId: string, file: { name: string; size: number }) => {
        return {
          id: 'ev-123',
          fileName: file.name,
          fileSize: file.size,
          timestamp: new Date().toISOString(),
        };
      });

      const debouncedUpload = debounceAsync(uploadEvidence, { delay: 300, maxWait: 1000 });

      // Simulate rapid successive uploads (e.g., user clicking upload button multiple times)
      const promise1 = debouncedUpload('dispute-1', { name: 'evidence1.avif', size: 1024 });
      const promise2 = debouncedUpload('dispute-1', { name: 'evidence2.avif', size: 2048 });
      const promise3 = debouncedUpload('dispute-1', { name: 'evidence3.avif', size: 4096 });

      vi.advanceTimersByTime(300);
      
      await Promise.all([promise1, promise2, promise3]);

      // Only one actual upload should happen (last one)
      expect(uploadEvidence).toHaveBeenCalledTimes(1);
      expect(uploadEvidence).toHaveBeenCalledWith('dispute-1', { name: 'evidence3.avif', size: 4096 });
    });

    it('should respect maxWait for time-sensitive dispute operations', async () => {
      const createDispute = vi.fn(async (paymentId: string) => {
        return { id: 'disp-123', paymentId, status: 'pending' };
      });

      const debouncedCreate = debounceAsync(createDispute, { delay: 500, maxWait: 2000 });

      // User keeps retrying due to perceived slow response
      debouncedCreate('pay-1');
      vi.advanceTimersByTime(400);
      
      debouncedCreate('pay-1');
      vi.advanceTimersByTime(400);
      
      debouncedCreate('pay-1');
      vi.advanceTimersByTime(400);
      
      debouncedCreate('pay-1');
      vi.advanceTimersByTime(400);
      
      debouncedCreate('pay-1');
      vi.advanceTimersByTime(400);

      await Promise.resolve();

      // maxWait forces execution even though delay hasn't fully elapsed
      expect(createDispute).toHaveBeenCalledTimes(1);
    });
  });
});
