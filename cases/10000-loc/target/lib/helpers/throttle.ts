/**
 * Throttle decorator
 * @param {Function} fn
 * @param {Number} freq
 * @return {Array<Function>}
 */
function throttle<A extends unknown[]>(
  fn: (this: void, ...args: A) => void,
  freq: number
): [
  throttled: (...args: A) => void,
  flush: (ignored?: unknown) => void | null,
  flushWith: (...args: A) => void
] {
  let timestamp = 0;
  let threshold = 1000 / freq;
  let lastArgs: A | null | undefined;
  let timer: ReturnType<typeof setTimeout> | null | undefined;

  const invoke = (args: A, now = Date.now()) => {
    timestamp = now;
    lastArgs = null;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    fn(...args);
  };

  const throttled = (...args: A) => {
    const now = Date.now();
    const passed = now - timestamp;
    if (passed >= threshold) {
      invoke(args, now);
    } else {
      lastArgs = args;
      if (!timer) {
        timer = setTimeout(() => {
          timer = null;
          // Clearing lastArgs in invoke also cancels this timer.
          invoke(lastArgs!);
        }, threshold - passed);
      }
    }
  };

  const flush = () => lastArgs && invoke(lastArgs);
  const flushWith = (...args: A) => invoke(args);

  return [throttled, flush, flushWith];
}

export default throttle;
