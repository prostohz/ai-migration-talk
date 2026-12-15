'use strict';

import CanceledError from './CanceledError.js';

type Canceler = (message?: string, config?: object, request?: unknown) => void;
type Listener = (reason: CanceledError) => void;
type Subscription<T> = Promise<T> & { cancel(): void };
type CancellationSignal = AbortSignal & { unsubscribe(): void };

interface CancellationPromise extends Promise<CanceledError> {
  then(onfulfilled?: null): Subscription<CanceledError>;
  then<T>(onfulfilled: (reason: CanceledError) => T): Subscription<Awaited<T>>;
}

/**
 * A `CancelToken` is an object that can be used to request cancellation of an operation.
 *
 * @param {Function} executor The executor function.
 *
 * @returns {CancelToken}
 */
class CancelToken {
  declare readonly promise: CancellationPromise;
  declare readonly reason?: CanceledError;
  declare private _listeners?: Listener[] | null;

  constructor(executor: (cancel: Canceler) => void) {
    if (typeof executor !== 'function') {
      throw new TypeError('executor must be a function.');
    }

    // Promise executors run synchronously, before their resolvers are used.
    let resolvePromise!: Listener;

    // The cancellable then override is installed before the token escapes.
    this.promise = new Promise<CanceledError>(function promiseExecutor(resolve) {
      resolvePromise = resolve;
    }) as CancellationPromise;

    // Only the cancel function writes the externally readonly reason.
    const token: CancelToken & { reason?: CanceledError } = this;

    // eslint-disable-next-line func-names
    this.promise.then((cancel) => {
      if (!token._listeners) return;

      let i = token._listeners.length;

      while (i-- > 0) {
        token._listeners[i](cancel);
      }
      token._listeners = null;
    });

    // eslint-disable-next-line func-names
    this.promise.then = <T = CanceledError>(
      onfulfilled?: ((reason: CanceledError) => T) | null
    ) => {
      // The inner executor saves the listener before cancel becomes accessible.
      let _resolve!: Listener;
      // eslint-disable-next-line func-names
      const promise = new Promise<CanceledError>((resolve) => {
        token.subscribe(resolve);
        _resolve = resolve;
      }).then(onfulfilled) as Subscription<Awaited<T>>;

      // Native then unwraps the result. Attach cancel before returning the subscription.
      promise.cancel = function reject() {
        token.unsubscribe(_resolve);
      };

      return promise;
    };

    executor(function cancel(message, config, request) {
      if (token.reason) {
        // Cancellation has already been requested
        return;
      }

      token.reason = new CanceledError(message, config, request);
      resolvePromise(token.reason);
    });
  }

  /**
   * Throws a `CanceledError` if cancellation has been requested.
   */
  throwIfRequested() {
    if (this.reason) {
      throw this.reason;
    }
  }

  /**
   * Subscribe to the cancel signal
   */

  subscribe(listener: Listener) {
    if (this.reason) {
      listener(this.reason);
      return;
    }

    if (this._listeners) {
      this._listeners.push(listener);
    } else {
      this._listeners = [listener];
    }
  }

  /**
   * Unsubscribe from the cancel signal
   */

  unsubscribe(listener: Listener) {
    if (!this._listeners) {
      return;
    }
    const index = this._listeners.indexOf(listener);
    if (index !== -1) {
      this._listeners.splice(index, 1);
    }
  }

  toAbortSignal() {
    const controller = new AbortController();

    const abort = (err: CanceledError) => {
      controller.abort(err);
    };

    this.subscribe(abort);

    // The controller exposes the same signal with the unsubscribe hook added below.
    (controller.signal as CancellationSignal).unsubscribe = () => this.unsubscribe(abort);

    return controller.signal as CancellationSignal;
  }

  /**
   * Returns an object that contains a new `CancelToken` and a function that, when called,
   * cancels the `CancelToken`.
   */
  static source() {
    // The constructor invokes executor synchronously.
    let cancel!: Canceler;
    const token = new CancelToken(function executor(c) {
      cancel = c;
    });
    return {
      token,
      cancel,
    };
  }
}

export default CancelToken;
