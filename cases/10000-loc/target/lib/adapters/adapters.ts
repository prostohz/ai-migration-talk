import utils from '../utils.js';
import httpAdapter from './http.js';
import xhrAdapter from './xhr.js';
import * as fetchAdapter from './fetch.js';
import AxiosError from '../core/AxiosError.js';

type LookupConfig = NonNullable<Parameters<typeof fetchAdapter.getFetch>[0]> & {
  [key: string]: unknown;
};
type Handle = (...args: never[]) => unknown;
type Choice = string | Handle | null | false;
type Builtins = {
  http: typeof httpAdapter;
  xhr: typeof xhrAdapter;
  fetch: ReturnType<typeof fetchAdapter.getFetch>;
};
type Resolved<T> = T extends Handle
  ? T
  : T extends string
    ? Lowercase<T> extends keyof Builtins
      ? Exclude<Builtins[Lowercase<T>], false>
      : Handle
    : never;

/**
 * Known adapters mapping.
 * Provides environment-specific adapters for Axios:
 * - `http` for Node.js
 * - `xhr` for browsers
 * - `fetch` for fetch API-based requests
 */
const knownAdapters: {
  http: typeof httpAdapter;
  xhr: typeof xhrAdapter;
  fetch: { get: typeof fetchAdapter.getFetch };
} = {
  http: httpAdapter,
  xhr: xhrAdapter,
  fetch: {
    get: fetchAdapter.getFetch,
  },
};

// Assign adapter names for easier debugging and identification
utils.forEach(knownAdapters, (fn, value) => {
  if (fn) {
    try {
      // Null-proto descriptors so a polluted Object.prototype.get cannot turn
      // these data descriptors into accessor descriptors on the way in.
      const descriptor = { __proto__: null, value };
      Object.defineProperty(fn, 'name', descriptor);
    } catch (e) {
      // eslint-disable-next-line no-empty
    }
    const descriptor = { __proto__: null, value };
    Object.defineProperty(fn, 'adapterName', descriptor);
  }
});

/**
 * Render a rejection reason string for unknown or unsupported adapters
 */
const renderReason = (reason: string) => `- ${reason}`;

/**
 * Check if the adapter is resolved (function, null, or false)
 */
const isResolvedHandle = (adapter: Choice): adapter is Handle | null | false =>
  utils.isFunction(adapter) || adapter === null || adapter === false;

const isList = (input: Choice | readonly Choice[]): input is readonly Choice[] =>
  utils.isArray(input);

/**
 * Get the first suitable adapter from the provided list.
 * Tries each adapter in order until a supported one is found.
 * Throws an AxiosError if no adapter is suitable.
 *
 * @throws {AxiosError} If no suitable adapter is available
 */
function getAdapter<const T extends Choice>(
  adapters: T | readonly T[],
  config?: LookupConfig
): Resolved<T>;
function getAdapter(adapters: Choice | readonly Choice[], config?: LookupConfig): Handle {
  adapters = isList(adapters) ? adapters : [adapters];

  const { length } = adapters;
  type Entry = Handle | null | false | typeof knownAdapters.fetch;
  const registry: Record<string, Entry | undefined> = knownAdapters;

  const rejectedReasons: Record<string, false | null> = {};

  for (let i = 0; i < length; i++) {
    const nameOrAdapter = adapters[i];
    let adapter: Entry | undefined;
    let id: string | undefined;

    if (isResolvedHandle(nameOrAdapter)) {
      adapter = nameOrAdapter;
    } else {
      adapter = registry[(id = String(nameOrAdapter)).toLowerCase()];

      if (adapter === undefined) {
        throw new AxiosError(`Unknown adapter '${id}'`);
      }
    }

    if (adapter && (utils.isFunction(adapter) || (adapter = adapter.get(config)))) {
      return adapter;
    }

    rejectedReasons[id || '#' + i] = adapter;
  }

  const reasons = Object.entries(rejectedReasons).map(
    ([id, state]) =>
      `adapter ${id} ` +
      (state === false ? 'is not supported by the environment' : 'is not available in the build')
  );

  const s = length
    ? reasons.length > 1
      ? 'since :\n' + reasons.map(renderReason).join('\n')
      : ' ' + renderReason(reasons[0])
    : 'as no adapter specified';

  throw new AxiosError(
    `There is no suitable adapter to dispatch the request ` + s,
    AxiosError.ERR_NOT_SUPPORT
  );
}

/**
 * Exports Axios adapters and utility to resolve an adapter
 */
export default {
  getAdapter,
  adapters: knownAdapters,
};
