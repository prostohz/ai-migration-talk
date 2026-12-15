import CanceledError from '../cancel/CanceledError.js';
import AxiosError from '../core/AxiosError.js';
import utils from '../utils.js';

type Source = {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener: (type: 'abort', listener: EventListener, options: { once: true }) => void;
  removeEventListener: (type: 'abort', listener: EventListener) => void;
  unsubscribe?: (listener: EventListener) => void;
};
interface Composed extends AbortSignal {
  readonly reason: unknown;
  unsubscribe(): void;
}

type ComposeSignals = {
  (signals?: readonly (null | undefined)[] | null, timeout?: 0): undefined;
  (signals: readonly [Source, ...(Source | null | undefined)[]], timeout?: number): Composed;
  (signals?: readonly (Source | null | undefined)[] | null, timeout?: number): Composed | undefined;
};

const composeSignals = (
  sources?: readonly (Source | null | undefined)[] | null,
  timeout?: number
): Composed | undefined => {
  // Only nullish entries are falsy here.
  let signals: Source[] | null = sources ? (sources.filter(Boolean) as Source[]) : [];

  if (!timeout && !signals.length) {
    return;
  }

  const controller = new AbortController();

  let aborted = false;

  const onabort = function (this: Source | void, reason?: Event | AxiosError) {
    if (!aborted) {
      aborted = true;
      unsubscribe();
      // Only the timeout calls onabort without a signal, always with an Error.
      const err: unknown = reason instanceof Error ? reason : (this as Source).reason;
      controller.abort(
        err instanceof AxiosError
          ? err
          : new CanceledError(err instanceof Error ? err.message : err)
      );
    }
  };

  let timer: ReturnType<typeof setTimeout> | 0 | null | undefined =
    timeout &&
    setTimeout(() => {
      timer = null;
      onabort(new AxiosError(`timeout of ${timeout}ms exceeded`, AxiosError.ETIMEDOUT));
    }, timeout);

  const unsubscribe = () => {
    if (!signals) {
      return;
    }
    timer && clearTimeout(timer);
    timer = null;
    signals.forEach((signal) => {
      // Safe lookup can only omit the optional Source method.
      const unsubscribeSignal = utils.getSafeProp(signal, 'unsubscribe') as Source['unsubscribe'];
      utils.isFunction(unsubscribeSignal)
        ? unsubscribeSignal.call(signal, onabort)
        : signal.removeEventListener('abort', onabort);
    });
    signals = null;
  };

  signals.forEach((signal) => {
    if (aborted) {
      return;
    }

    if (signal.aborted) {
      onabort.call(signal);
      return;
    }

    signal.addEventListener('abort', onabort, { once: true });
  });

  const { signal } = controller;

  // Install the additional method before publishing the signal.
  (signal as Composed).unsubscribe = () => utils.asap(unsubscribe);

  return signal as Composed;
};

// No timeout and no sources returns undefined. A first source survives filter(Boolean).
export default composeSignals as ComposeSignals;
