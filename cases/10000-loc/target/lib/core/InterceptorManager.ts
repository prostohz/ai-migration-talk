'use strict';

import utils from '../utils.js';

// The synchronous request loop passes a returned promise directly to the next handler.
type Result<T> = T | Promise<T>;
type Handler<T> = {
  fulfilled: ((this: void, value: Result<T>) => Result<T>) | null | undefined;
  rejected: ((this: unknown, reason: unknown) => Result<T>) | null | undefined;
  synchronous: boolean | undefined;
  runWhen: ((this: Handler<T>, config: T) => boolean) | null | undefined;
};

type Id = number | string | boolean | null | undefined;
type Handlers<T> = (Handler<T> | null)[] | null | undefined;
type Internals<T> = {
  handlersRef: Handlers<T>;
  handlersLength: number;
  handlerEntries: Map<Id, { handler: Handler<T>; index: number }>;
  iterationDepth: number;
  nextId: number;
};

const $internals = Symbol('internals');

// The constructor initializes this symbol before any manager method reads it.
// Keep the storage slot local to the implementation.
function internalSlots<T>(manager: InterceptorManager<T>) {
  return manager as InterceptorManager<T> & { [$internals]: Internals<T> };
}

// `handlers` is public and may be replaced with a nullish value by user code;
// `clear()` has always tolerated that. Treat it as an empty stack rather than
// dereferencing it.
function countHandlers<T>(handlers: Handlers<T>) {
  return handlers ? handlers.length : 0;
}

function trimHandlers<T>(handlers: Handlers<T>) {
  if (!handlers) {
    return;
  }

  while (handlers.length && handlers[handlers.length - 1] === null) {
    handlers.pop();
  }
}

// Preserve the array-key coercion used before IDs were stored in a Map, without
// treating null, empty strings, or noncanonical numeric strings as ID zero.
function normalizeHandlerId(id: Id) {
  if (typeof id === 'string' && id !== '' && String(Number(id)) === id) {
    return Number(id);
  }

  return id;
}

function syncHandlerEntries<T>(manager: InterceptorManager<T>, internals: Internals<T>) {
  const handlers = manager.handlers;
  const length = countHandlers(handlers);

  if (handlers !== internals.handlersRef) {
    internals.handlersRef = handlers;
    internals.handlerEntries.clear();
  } else if (length !== internals.handlersLength) {
    if (!length) {
      internals.handlerEntries.clear();
    } else {
      internals.handlerEntries.forEach(function removeStaleEntry(entry, id) {
        // A nonzero length implies a live array.
        if (handlers![entry.index] !== entry.handler) {
          internals.handlerEntries.delete(id);
        }
      });
    }
  }

  internals.handlersLength = length;
}

class InterceptorManager<T = unknown> {
  declare handlers: Handlers<T>;

  constructor() {
    this.handlers = [];
    internalSlots(this)[$internals] = {
      handlersRef: this.handlers,
      handlersLength: this.handlers.length,
      handlerEntries: new Map(),
      iterationDepth: 0,
      nextId: 0,
    };
  }

  /**
   * Add a new interceptor to the stack
   *
   * @param {Function} fulfilled The function to handle `then` for a `Promise`
   * @param {Function} rejected The function to handle `reject` for a `Promise`
   * @param {Object} options The options for the interceptor, synchronous and runWhen
   *
   * @return {Number} An ID used to remove interceptor later
   */
  use(
    fulfilled?: Handler<T>['fulfilled'],
    rejected?: Handler<T>['rejected'],
    options?: { synchronous?: boolean; runWhen?: Handler<T>['runWhen'] }
  ): number {
    const handler: Handler<T> = {
      fulfilled,
      rejected,
      synchronous: options ? options.synchronous : false,
      runWhen: options ? options.runWhen : null,
    };
    const internals = internalSlots(this)[$internals];

    if (this.handlers == null) {
      this.handlers = [];
    }

    syncHandlerEntries(this, internals);

    const id = internals.nextId++;

    this.handlers.push(handler);
    internals.handlerEntries.set(id, {
      handler,
      index: this.handlers.length - 1,
    });
    internals.handlersLength = this.handlers.length;

    return id;
  }

  /**
   * Remove an interceptor from the stack
   *
   * @param {Number} id The ID that was returned by `use`
   *
   * @returns {void}
   */
  eject(id: Id) {
    const internals = internalSlots(this)[$internals];

    syncHandlerEntries(this, internals);

    const handlerId = normalizeHandlerId(id);
    const entry = internals.handlerEntries.get(handlerId);

    if (entry) {
      internals.handlerEntries.delete(handlerId);

      // Ignore IDs invalidated by clear or direct replacement of handlers.
      // syncHandlerEntries clears all entries for a nullish array.
      if (this.handlers![entry.index] !== entry.handler) {
        return;
      }

      this.handlers![entry.index] = null;

      // Do not reuse an index while forEach is walking its length snapshot.
      if (!internals.iterationDepth) {
        trimHandlers(this.handlers);
        internals.handlersLength = this.handlers!.length;
      }
    }
  }

  /**
   * Clear all interceptors from the stack
   *
   * @returns {void}
   */
  clear() {
    if (this.handlers) {
      this.handlers = [];
      syncHandlerEntries(this, internalSlots(this)[$internals]);
    }
  }

  /**
   * Iterate over all the registered interceptors
   *
   * This method is particularly useful for skipping over any
   * interceptors that may have become `null` calling `eject`.
   *
   * @param {Function} fn The function to call for each interceptor
   *
   * @returns {void}
   */
  forEach(fn: (this: void, handler: Handler<T> | undefined) => void) {
    const internals = internalSlots(this)[$internals];

    syncHandlerEntries(this, internals);

    internals.iterationDepth++;

    try {
      utils.forEach(this.handlers, function forEachHandler(h) {
        if (h !== null) {
          fn(h);
        }
      });
    } finally {
      if (!--internals.iterationDepth) {
        syncHandlerEntries(this, internals);
        trimHandlers(this.handlers);
        internals.handlersLength = countHandlers(this.handlers);
      }
    }
  }
}

export default InterceptorManager;
