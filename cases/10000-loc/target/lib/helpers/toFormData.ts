'use strict';

import utils from '../utils.js';
import AxiosError from '../core/AxiosError.js';
// temporary hotfix to avoid circular references until AxiosURLSearchParams is refactored
import PlatformFormData from '../platform/node/classes/FormData.js';
import PlatformBuffer from '../platform/node/classes/Buffer.js';

// Default nesting limit shared with the inverse transform (formDataToJSON) so
// the FormData <-> JSON round-trip stays symmetric.
export const DEFAULT_FORM_DATA_MAX_DEPTH = 100;

/**
 * Determines if the given thing is a array or js object.
 */
function isVisitable(thing: unknown) {
  return utils.isPlainObject(thing) || utils.isArray(thing);
}

/**
 * It removes the brackets from the end of a string
 */
function removeBrackets(key: Key) {
  // Only string keys can have the [] suffix.
  return utils.endsWith(key, '[]') ? (key as string).slice(0, -2) : key;
}

/**
 * It takes a path, a key, and a boolean, and returns a string
 */
function renderKey(path: Path, key: Key, dots: boolean) {
  if (!path) return key;
  return path
    .concat(key)
    .map(function each(token, i) {
      // eslint-disable-next-line no-param-reassign
      token = removeBrackets(token);
      return !dots && i ? '[' + token + ']' : token;
    })
    .join(dots ? '.' : '');
}

/**
 * If the array is an array and none of its elements are visitable, then it's a flat array.
 */
function isFlatArray(arr: unknown) {
  return utils.isArray(arr) && !arr.some(isVisitable);
}

const predicates = utils.toFlatObject(utils, {}, null, function filter(prop) {
  return /^is[A-Z]/.test(prop);
});

type Key = string | number;
type Path = Key[] | undefined;
type DefaultForm = PlatformFormData | FormData;
type Sink = { append: (name: Key, value: unknown) => void };
type Target = DefaultForm | URLSearchParams | Sink;
type Result<T> = T extends null | undefined ? DefaultForm : T;
type Helpers = {
  defaultVisitor: (value: unknown, key: Key, path: Path, helpers?: Helpers) => boolean;
  convertValue: (value: unknown) => unknown;
  isVisitable: (value: unknown) => boolean;
};

type Checked<T, B extends ArrayBufferLike = ArrayBufferLike> = T extends
  BigInt64Array | BigUint64Array
  ? T & { readonly length: 0; readonly buffer: B }
  : T extends NodeJS.TypedArray
    ? T & { readonly buffer: B }
    : T extends ArrayBufferView | Date | Blob
      ? T
      : T extends object
        ? { [K in keyof T]: Checked<T[K], B> }
        : T;
// The conditional already prevents inference from Blob. Keep S intact so
// generic serializers forwarding a subset of Options share the same backing type.
type Backing<S> = S extends Checked<S, ArrayBuffer> ? ArrayBuffer : ArrayBufferLike;
type Options<T, S> = {
  visitor?: (this: NoInfer<T>, value: unknown, key: Key, path: Path, helpers: Helpers) => boolean;
  dots?: boolean;
  metaTokens?: boolean;
  indexes?: boolean | null;
  maxDepth?: number;
  Blob?: new (parts: [ArrayBuffer | NodeJS.TypedArray<Backing<S>>]) => object;
};

export default function toFormData<S extends object>(obj: S & Checked<S>): DefaultForm;
export default function toFormData<S extends object, T extends Sink>(
  obj: S & Checked<S>,
  formData: T,
  options?: NoInfer<Options<T, S>> | null
): T;
export default function toFormData<S extends object, T extends Target | null | undefined>(
  obj: S & Checked<S>,
  formData: T,
  options?: Options<Result<T>, S> | null
): Result<T>;
export default function toFormData<S extends object, T extends Target | null | undefined>(
  obj: S,
  target?: T,
  options?: Options<Result<T>, S> | null
): Target {
  if (!utils.isObject(obj)) {
    throw new TypeError('target must be an object');
  }

  // Every supplied target is truthy. The fallback is used only for nullish targets.
  const formData = (target || new (PlatformFormData || FormData)()) as Result<T>;

  type Config = Options<Result<T>, S>;
  function option<K extends keyof Config>(name: K): Config[K];
  function option<K extends keyof Config>(
    name: K,
    fallback: Required<Config>[K]
  ): Required<Config>[K];
  function option<K extends keyof Config>(name: K, fallback?: Config[K]): Config[K] {
    // Safe lookup preserves a declared property or omits it.
    const value = utils.getSafeProp(options, name) as Config[K];
    return utils.isUndefined(value) ? fallback : value;
  }

  const metaTokens = option('metaTokens', true);
  // eslint-disable-next-line no-use-before-define
  const visitor = option('visitor') || defaultVisitor;
  const dots = option('dots', false);
  const indexes = option('indexes', false);
  const _Blob = option('Blob') || (typeof Blob !== 'undefined' && Blob);
  const maxDepth = option('maxDepth', DEFAULT_FORM_DATA_MAX_DEPTH);
  const useBlob = _Blob && utils.isSpecCompliantForm(formData);
  const stack: unknown[] = [];

  if (!utils.isFunction(visitor)) {
    throw new TypeError('visitor must be a function');
  }

  function convertValue(value: unknown): unknown {
    if (value === null) return '';

    if (utils.isDate(value)) {
      // isDate is a boolean predicate in utils.
      return (value as Date).toISOString();
    }

    if (utils.isBoolean(value)) {
      return value.toString();
    }

    if (!useBlob && utils.isBlob(value)) {
      throw new AxiosError('Blob is not supported. Use a Buffer instead.');
    }

    if (utils.isArrayBuffer(value) || utils.isTypedArray(value)) {
      if (useBlob && typeof _Blob === 'function') {
        // utils identifies the part and Checked<S> tracks its backing store.
        return new _Blob([value as ArrayBuffer | NodeJS.TypedArray<Backing<S>>]);
      }
      if (PlatformBuffer && PlatformBuffer.isBufferAvailable()) {
        // Checked<S> excludes nonempty BigInt views. Unchecked JS inputs
        // still reach Buffer.from and retain its native TypeError.
        return PlatformBuffer.from(value as Parameters<typeof PlatformBuffer.from>[0]);
      }
      throw new AxiosError(
        'Blob is not supported. Use a Buffer instead.',
        AxiosError.ERR_NOT_SUPPORT
      );
    }

    return value;
  }

  function throwIfMaxDepthExceeded(depth: number) {
    if (depth > maxDepth) {
      throw new AxiosError(
        'Object is too deeply nested (' + depth + ' levels). Max depth: ' + maxDepth,
        AxiosError.ERR_FORM_DATA_DEPTH_EXCEEDED
      );
    }
  }

  function stringifyWithDepthLimit(value: object, depth: number): string | undefined {
    if (maxDepth === Infinity) {
      return JSON.stringify(value);
    }

    const ancestors: unknown[] = [];

    return JSON.stringify(
      value,
      function limitDepth(this: unknown, _key: string, currentValue: unknown) {
        if (!utils.isObject(currentValue)) {
          return currentValue;
        }

        while (ancestors.length && ancestors[ancestors.length - 1] !== this) {
          ancestors.pop();
        }

        ancestors.push(currentValue);
        throwIfMaxDepthExceeded(depth + ancestors.length - 1);

        return currentValue;
      }
    );
  }

  // Node 22.17 (undici 6.21.2) stores append(0, 123) as ["0", "123"] in
  // both FormData and URLSearchParams. undici-types accepts unknown values,
  // node:url and the DOM require strings for URLSearchParams. Assert only
  // at the call site so native conversion, Blob handling and raw Sink
  // arguments are preserved, including the receiver and method lookup order.
  type NodeFormAppend = import('undici-types').FormData['append'];
  type NodeParamsAppend = import('node:url').URLSearchParams['append'];
  type AppendArgs = Parameters<NodeFormAppend> &
    Parameters<NodeParamsAppend> &
    Parameters<URLSearchParams['append']>;
  type AppendResult = ReturnType<NodeFormAppend> &
    ReturnType<NodeParamsAppend> &
    ReturnType<Target['append']>;

  function defaultVisitor(value: unknown, key: Key, path: Path): boolean {
    let arr = value;

    if (utils.isReactNative(formData) && utils.isReactNativeBlob(value)) {
      formData.append(
        renderKey(path, key, dots) as AppendArgs[0],
        convertValue(value) as AppendArgs[1]
      ) satisfies AppendResult;
      return false;
    }

    if (value && !path && typeof value === 'object') {
      if (utils.endsWith(key, '{}')) {
        // eslint-disable-next-line no-param-reassign
        // A numeric key cannot end in {}.
        key = metaTokens ? key : (key as string).slice(0, -2);
        // eslint-disable-next-line no-param-reassign
        value = stringifyWithDepthLimit(value, 1);
      } else if (
        (utils.isArray(value) && isFlatArray(value)) ||
        ((utils.isFileList(value) || utils.endsWith(key, '[]')) && (arr = utils.toArray(value)))
      ) {
        // eslint-disable-next-line no-param-reassign
        key = removeBrackets(key);

        // Either the original array is flat or toArray returned an array.
        (arr as unknown[]).forEach(function each(el, index) {
          !(utils.isUndefined(el) || el === null) &&
            (formData.append(
              // eslint-disable-next-line no-nested-ternary
              (indexes === true
                ? renderKey([key], index, dots)
                : indexes === null
                  ? key
                  : key + '[]') as AppendArgs[0],
              convertValue(el) as AppendArgs[1]
            ) satisfies AppendResult);
        });
        return false;
      }
    }

    if (isVisitable(value)) {
      return true;
    }

    formData.append(
      renderKey(path, key, dots) as AppendArgs[0],
      convertValue(value) as AppendArgs[1]
    ) satisfies AppendResult;

    return false;
  }

  const exposedHelpers = Object.assign(predicates, {
    defaultVisitor,
    convertValue,
    isVisitable,
  });

  function build(value: unknown, path?: Key[], depth = 0) {
    if (utils.isUndefined(value)) return;

    throwIfMaxDepthExceeded(depth);

    if (stack.indexOf(value) !== -1) {
      // The root starts with an empty stack, so a cycle always has a path.
      throw new Error('Circular reference detected in ' + path!.join('.'));
    }

    stack.push(value);

    utils.forEach(value, function each(el: unknown, key: Key) {
      const result =
        !(utils.isUndefined(el) || el === null) &&
        visitor.call(formData, el, utils.isString(key) ? key.trim() : key, path, exposedHelpers);

      if (result === true) {
        build(el, path ? path.concat(key) : [key], depth + 1);
      }
    });

    stack.pop();
  }

  if (!utils.isObject(obj)) {
    throw new TypeError('data must be an object');
  }

  build(obj);

  return formData;
}
