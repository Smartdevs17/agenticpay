/**
 * debounce.ts — Issue #1814
 *
 * Debounce utility for dispute case operations with AVIF variant support.
 * Reduces tail-latency by batching rapid successive calls.
 */

export interface DebounceOptions {
  /** Delay in milliseconds before executing. Default 300ms. */
  delay?: number;
  /** Max wait time in milliseconds before forcing execution. Default 1000ms. */
  maxWait?: number;
  /** Whether to execute on the leading edge. Default false. */
  leading?: boolean;
  /** Whether to execute on the trailing edge. Default true. */
  trailing?: boolean;
}

interface DebouncedFunction<T extends (...args: unknown[]) => unknown> {
  (...args: Parameters<T>): Promise<ReturnType<T>>;
  cancel: () => void;
  flush: () => Promise<ReturnType<T> | undefined>;
  pending: () => boolean;
}

/**
 * Creates a debounced function that delays execution until after `delay` milliseconds
 * have elapsed since the last invocation.
 */
export function debounce<T extends (...args: unknown[]) => unknown>(
  func: T,
  options: DebounceOptions = {}
): DebouncedFunction<T> {
  const delay = options.delay ?? 300;
  const maxWait = options.maxWait ?? 1000;
  const leading = options.leading ?? false;
  const trailing = options.trailing !== false;

  let timerId: NodeJS.Timeout | undefined;
  let maxWaitTimer: NodeJS.Timeout | undefined;
  let lastArgs: Parameters<T> | undefined;
  let lastThis: unknown;
  let result: ReturnType<T> | undefined;
  let lastCallTime: number | undefined;
  let lastInvokeTime = 0;
  let pending = false;

  // Pending promises resolution queue
  const pendingResolvers: Array<{
    resolve: (value: ReturnType<T>) => void;
    reject: (error: unknown) => void;
  }> = [];

  function invokeFunc(time: number): ReturnType<T> {
    const args = lastArgs!;
    const thisArg = lastThis;

    lastArgs = undefined;
    lastThis = undefined;
    lastInvokeTime = time;
    pending = false;

    try {
      result = func.apply(thisArg, args) as ReturnType<T>;

      // Resolve all pending promises
      pendingResolvers.forEach(({ resolve }) => resolve(result!));
      pendingResolvers.length = 0;

      return result;
    } catch (error) {
      // Reject all pending promises
      pendingResolvers.forEach(({ reject }) => reject(error));
      pendingResolvers.length = 0;
      throw error;
    }
  }

  function shouldInvoke(time: number): boolean {
    const timeSinceLastCall = lastCallTime !== undefined ? time - lastCallTime : 0;
    const timeSinceLastInvoke = time - lastInvokeTime;

    return (
      lastCallTime === undefined ||
      timeSinceLastCall >= delay ||
      timeSinceLastCall < 0 ||
      (maxWait !== undefined && timeSinceLastInvoke >= maxWait)
    );
  }

  function timerExpired(): void {
    const time = Date.now();
    if (shouldInvoke(time)) {
      return trailingEdge(time);
    }
    // Restart the timer
    const timeSinceLastCall = lastCallTime !== undefined ? time - lastCallTime : 0;
    const timeWaiting = delay - timeSinceLastCall;
    timerId = setTimeout(timerExpired, timeWaiting);
  }

  function trailingEdge(time: number): void {
    timerId = undefined;

    if (trailing && lastArgs) {
      invokeFunc(time);
    }

    if (maxWaitTimer) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = undefined;
    }

    lastArgs = undefined;
    lastThis = undefined;
    pending = false;
  }

  function cancel(): void {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
    if (maxWaitTimer !== undefined) {
      clearTimeout(maxWaitTimer);
    }

    // Reject all pending promises
    const error = new Error('Debounced function cancelled');
    pendingResolvers.forEach(({ reject }) => reject(error));
    pendingResolvers.length = 0;

    lastInvokeTime = 0;
    lastArgs = undefined;
    lastCallTime = undefined;
    lastThis = undefined;
    timerId = undefined;
    maxWaitTimer = undefined;
    pending = false;
  }

  function flush(): Promise<ReturnType<T> | undefined> {
    if (timerId === undefined) {
      return Promise.resolve(result);
    }

    return new Promise((resolve, reject) => {
      pendingResolvers.push({ resolve, reject });
      trailingEdge(Date.now());
    });
  }

  function isPending(): boolean {
    return pending;
  }

  function debounced(this: unknown, ...args: Parameters<T>): Promise<ReturnType<T>> {
    const time = Date.now();
    const isInvoking = shouldInvoke(time);

    lastArgs = args;
    lastThis = this;
    lastCallTime = time;
    pending = true;

    return new Promise((resolve, reject) => {
      pendingResolvers.push({ resolve, reject });

      if (isInvoking) {
        if (timerId === undefined) {
          // Leading edge
          if (leading) {
            lastInvokeTime = time;
            timerId = setTimeout(timerExpired, delay);

            const leadingResult = invokeFunc(time);
            return resolve(leadingResult);
          }

          // Start the timer for trailing edge
          lastInvokeTime = time;
          timerId = setTimeout(timerExpired, delay);

          // Start max wait timer
          if (maxWait !== undefined) {
            maxWaitTimer = setTimeout(() => {
              if (lastArgs) {
                invokeFunc(Date.now());
              }
            }, maxWait);
          }
        }
      } else {
        // Reset the timer
        if (timerId !== undefined) {
          clearTimeout(timerId);
        }
        timerId = setTimeout(timerExpired, delay);
      }
    });
  }

  debounced.cancel = cancel;
  debounced.flush = flush;
  debounced.pending = isPending;

  return debounced as DebouncedFunction<T>;
}

/**
 * Creates a debounced version of a promise-returning function.
 * Useful for async operations like API calls.
 */
export function debounceAsync<T extends (...args: unknown[]) => Promise<unknown>>(
  func: T,
  options: DebounceOptions = {}
): DebouncedFunction<T> {
  return debounce(func, options);
}

/**
 * Throttle function - ensures function is called at most once per interval.
 * Unlike debounce, throttle guarantees execution at regular intervals.
 */
export function throttle<T extends (...args: unknown[]) => unknown>(
  func: T,
  delay: number
): DebouncedFunction<T> {
  return debounce(func, {
    delay,
    maxWait: delay,
    leading: true,
    trailing: false,
  });
}
