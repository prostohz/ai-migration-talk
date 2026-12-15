'use strict';

import utils from '../utils.js';
import AxiosHeaders from './AxiosHeaders.js';

type Code = string | number;
type ResponseInfo = object & {
  status?: number | string;
  data?: unknown;
  statusText?: string;
  headers?: object;
  config?: object;
  request?: unknown;
};
type ErrorSource = {
  name: string;
  message: unknown;
  code?: Code | null;
  status?: number | string | null;
  stack?: unknown;
  errors?: unknown[];
};
type CustomProps = ({ url: unknown; exists: boolean } | { stack: string }) &
  Partial<Record<Exclude<keyof AxiosError, 'stack'> | '__proto__', never>>;

// Axios retains the original message and supports non-string stack hooks.
// Native Error accepts arbitrary messages and performs its own coercion.
const ErrorBase: new (message?: ConstructorParameters<typeof Error>[0]) => Pick<Error, 'cause'> =
  Error;
type NullDescriptor = PropertyDescriptor & { __proto__: null };

export const REDACTED = '[REDACTED ****]';

function hasOwnOrPrototypeToJSON(source: object) {
  if (utils.hasOwnProp(source, 'toJSON')) {
    return true;
  }

  let prototype: object | null = Object.getPrototypeOf(source);

  while (prototype && prototype !== Object.prototype) {
    if (utils.hasOwnProp(prototype, 'toJSON')) {
      return true;
    }

    prototype = Object.getPrototypeOf(prototype);
  }

  return false;
}

// Build a plain-object snapshot of `config` and replace the value of any key
// (case-insensitive) listed in `redactKeys` with REDACTED. Walks through arrays
// and AxiosHeaders, and short-circuits on circular references.
function redactConfig(config: unknown, redactKeys: unknown[]) {
  const lowerKeys = new Set(redactKeys.map((k) => String(k).toLowerCase()));
  const seen: object[] = [];

  const visit = (input: unknown): unknown => {
    if (input === null || typeof input !== 'object') return input;
    let source: object = input;
    if (utils.isBuffer(source)) return source;
    if (seen.indexOf(source) !== -1) return undefined;

    if (source instanceof AxiosHeaders) {
      source = source.toJSON();
    }

    seen.push(source);

    let result: unknown[] | Record<string, unknown>;
    if (utils.isArray(source)) {
      const items: unknown[] = [];
      result = items;
      source.forEach((v, i) => {
        const reducedValue = visit(v);
        if (!utils.isUndefined(reducedValue)) {
          items[i] = reducedValue;
        }
      });
    } else {
      if (!utils.isPlainObject(source) && hasOwnOrPrototypeToJSON(source)) {
        seen.pop();
        return source;
      }

      const fields: Record<string, unknown> = Object.create(null);
      result = fields;
      const entries: [string, unknown][] = Object.entries(source);
      for (const [key, value] of entries) {
        const reducedValue = lowerKeys.has(key.toLowerCase()) ? REDACTED : visit(value);
        if (!utils.isUndefined(reducedValue)) {
          fields[key] = reducedValue;
        }
      }
    }

    seen.pop();
    return result;
  };

  return visit(config);
}

function stringifySafely(value: unknown) {
  try {
    return String(value);
  } catch (err) {
    return '';
  }
}

function aggregateErrorMessage(error: ErrorSource) {
  // Called only after the array and length checks in from().
  const message = error
    .errors!.map((item) => {
      // Property reads on non-null primitives also work via JS boxing.
      const entry = item as { message?: unknown } | null | undefined;
      try {
        return entry && entry.message ? stringifySafely(entry.message) : stringifySafely(entry);
      } catch (err) {
        return '';
      }
    })
    .filter(Boolean)
    .join('; ');

  return message || error.name || 'AggregateError';
}

// Shared with `Axios.prototype.request`, which splices the reconstructed
// caller frames in ahead of this marker.
export const CAUSED_BY_SEPARATOR = '\nCaused by: ';
const $causeStack = Symbol('causeStack');

// Match the section we appended, not marker-like text in an error message or
// a replacement stack supplied by the caller. Do not re-read the cause's stack.
export function getCauseStackIndex(error: object, stack: string) {
  // Only appendCauseStack writes this module-private symbol.
  const causeStack =
    utils.hasOwnProp(error, $causeStack) && (error as { [$causeStack]?: string })[$causeStack];

  return causeStack && stack.endsWith(causeStack) ? stack.length - causeStack.length : -1;
}

/**
 * Append the stack of a wrapped error to `target.stack`.
 *
 * `cause` already exposes the original error for tooling that walks the standard
 * cause chain, but many error reporters read `stack` and nothing else. Inlining
 * the wrapped stack there means those reporters surface the underlying failure
 * instead of the axios frames that normalized it (see #6670).
 *
 * Every read is defensive: a custom `Error.prepareStackTrace` hook, a runtime
 * without stack support, or a replaced `stack` property can leave the value
 * missing, non-string, or read-only, and normalizing an error must not throw
 * because of that.
 *
 * @param {Error} target The AxiosError being built.
 * @param {Error} source The error being wrapped.
 *
 * @returns {void}
 */
function appendCauseStack(target: AxiosError, source: ErrorSource) {
  try {
    const sourceStack = source && source.stack;

    if (typeof sourceStack !== 'string' || !sourceStack) {
      return;
    }

    const targetStack = target.stack;

    if (typeof targetStack !== 'string' || !targetStack) {
      return;
    }

    // Each call to `from()` creates a fresh target. Re-wrapping includes the
    // previous stack verbatim, adding one cause section per wrap.
    const causeStack = CAUSED_BY_SEPARATOR + sourceStack;
    target.stack = targetStack + causeStack;
    const descriptor: NullDescriptor = { __proto__: null, value: causeStack };
    Object.defineProperty(target, $causeStack, descriptor);
  } catch (e) {
    // Ignore failures from custom stack hooks or un-writable stack properties.
  }
}

class AxiosError extends ErrorBase {
  declare message: unknown;
  declare name: string;
  declare stack?: unknown;
  declare code?: Code;
  declare status?: number | string;
  declare config?: object;
  declare request?: unknown;
  declare response?: ResponseInfo;
  declare isAxiosError: boolean;
  declare event?: unknown;
  declare static readonly ERR_BAD_OPTION_VALUE: 'ERR_BAD_OPTION_VALUE';
  declare static readonly ERR_BAD_OPTION: 'ERR_BAD_OPTION';
  declare static readonly ECONNABORTED: 'ECONNABORTED';
  declare static readonly ETIMEDOUT: 'ETIMEDOUT';
  declare static readonly ECONNREFUSED: 'ECONNREFUSED';
  declare static readonly ERR_NETWORK: 'ERR_NETWORK';
  declare static readonly ERR_FR_TOO_MANY_REDIRECTS: 'ERR_FR_TOO_MANY_REDIRECTS';
  declare static readonly ERR_DEPRECATED: 'ERR_DEPRECATED';
  declare static readonly ERR_BAD_RESPONSE: 'ERR_BAD_RESPONSE';
  declare static readonly ERR_BAD_REQUEST: 'ERR_BAD_REQUEST';
  declare static readonly ERR_CANCELED: 'ERR_CANCELED';
  declare static readonly ERR_NOT_SUPPORT: 'ERR_NOT_SUPPORT';
  declare static readonly ERR_INVALID_URL: 'ERR_INVALID_URL';
  declare static readonly ERR_FORM_DATA_DEPTH_EXCEEDED: 'ERR_FORM_DATA_DEPTH_EXCEEDED';

  static from(
    error: ErrorSource,
    code?: Code | null,
    config?: object | null,
    request?: unknown,
    response?: ResponseInfo | null,
    customProps?: undefined
  ): AxiosError;
  // Object.assign can overwrite instance fields (e.g. name: null in public JS).
  // With custom properties the result requires narrowing before field access.
  static from(
    error: ErrorSource,
    code: Code | null | undefined,
    config: object | null | undefined,
    request: unknown,
    response: ResponseInfo | null | undefined,
    customProps: CustomProps | undefined
  ): object;
  static from(
    error: ErrorSource,
    code?: Code | null,
    config?: object | null,
    request?: unknown,
    response?: ResponseInfo | null,
    customProps?: CustomProps
  ): object {
    // `AggregateError` (thrown by Node on dual-stack/Happy-Eyeballs connection
    // failures) has an empty `message`; its detail lives in `errors[]`. Without
    // this, the wrapped error surfaces with a blank message (see #6721).
    let message = error.message;
    if (!message && utils.isArray(error.errors) && error.errors.length) {
      message = aggregateErrorMessage(error);
    }

    const axiosError = new AxiosError(message, code || error.code, config, request, response);
    // Match native `Error` `cause` semantics: non-enumerable. The wrapped
    // error often carries circular internals (sockets, requests, agents), so
    // an enumerable `cause` makes structured loggers (pino/winston) and any
    // own-property walk throw "Converting circular structure to JSON".
    // Regression from #6982; see #7205. `__proto__: null` mirrors the
    // `message` descriptor below (prototype-pollution-safe descriptor).
    const causeDescriptor: NullDescriptor = {
      __proto__: null,
      value: error,
      writable: true,
      enumerable: false,
      configurable: true,
    };
    Object.defineProperty(axiosError, 'cause', causeDescriptor);
    axiosError.name = error.name;

    // Inline the wrapped stack for reporters that read only `stack`; the `cause`
    // property above already covers cause-aware tooling.
    appendCauseStack(axiosError, error);

    // Preserve status from the original error if not already set from response
    if (error.status != null && axiosError.status == null) {
      axiosError.status = error.status;
    }

    customProps && Object.assign(axiosError, customProps);
    return axiosError;
  }

  /**
   * Create an Error with the specified message, config, error code, request and response.
   *
   * @param {string} message The error message.
   * @param {string} [code] The error code (for example, 'ECONNABORTED').
   * @param {Object} [config] The config.
   * @param {Object} [request] The request.
   * @param {Object} [response] The response.
   *
   * @returns {Error} The created error.
   */
  constructor(
    message: unknown,
    code?: Code | null,
    config?: object | null,
    request?: unknown,
    response?: ResponseInfo | null
  ) {
    // Pass the original value through to the native coercion, even for cancellation objects.
    super(message as ConstructorParameters<typeof Error>[0]);

    // Make message enumerable to maintain backward compatibility
    // The native Error constructor sets message as non-enumerable,
    // but axios < v1.13.3 had it as enumerable
    const messageDescriptor: NullDescriptor = {
      // Null-proto descriptor so a polluted Object.prototype.get cannot turn
      // this data descriptor into an accessor descriptor on the way in.
      __proto__: null,
      value: message,
      enumerable: true,
      writable: true,
      configurable: true,
    };
    Object.defineProperty(this, 'message', messageDescriptor);

    this.name = 'AxiosError';
    this.isAxiosError = true;
    code && (this.code = code);
    config && (this.config = config);
    request && (this.request = request);
    if (response) {
      this.response = response;
      this.status = response.status;
    }
  }

  toJSON() {
    // Opt-in redaction: when the request config carries a `redact` array, the
    // value of any matching key (case-insensitive, at any depth) is replaced
    // with REDACTED in the serialized snapshot. Undefined or empty leaves the
    // existing serialization behavior unchanged.
    const config: { redact?: unknown } | undefined = this.config;
    const redactKeys = config && utils.hasOwnProp(config, 'redact') ? config.redact : undefined;
    const serializedConfig =
      utils.isArray(redactKeys) && redactKeys.length > 0
        ? redactConfig(config, redactKeys)
        : utils.toJSONObject(config);

    // Nonstandard engine fields may be absent or have arbitrary values.
    const details: object & {
      description?: unknown;
      number?: unknown;
      fileName?: unknown;
      lineNumber?: unknown;
      columnNumber?: unknown;
    } = this;
    return {
      // Standard
      message: this.message,
      name: this.name,
      // Microsoft
      description: details.description,
      number: details.number,
      // Mozilla
      fileName: details.fileName,
      lineNumber: details.lineNumber,
      columnNumber: details.columnNumber,
      stack: this.stack,
      // Axios
      config: serializedConfig,
      code: this.code,
      status: this.status,
    };
  }
}

// The JS properties are assigned once after class creation, then exposed as readonly.
const codes: { -readonly [K in keyof typeof AxiosError]: (typeof AxiosError)[K] } = AxiosError;
codes.ERR_BAD_OPTION_VALUE = 'ERR_BAD_OPTION_VALUE';
codes.ERR_BAD_OPTION = 'ERR_BAD_OPTION';
codes.ECONNABORTED = 'ECONNABORTED';
codes.ETIMEDOUT = 'ETIMEDOUT';
codes.ECONNREFUSED = 'ECONNREFUSED';
codes.ERR_NETWORK = 'ERR_NETWORK';
codes.ERR_FR_TOO_MANY_REDIRECTS = 'ERR_FR_TOO_MANY_REDIRECTS';
codes.ERR_DEPRECATED = 'ERR_DEPRECATED';
codes.ERR_BAD_RESPONSE = 'ERR_BAD_RESPONSE';
codes.ERR_BAD_REQUEST = 'ERR_BAD_REQUEST';
codes.ERR_CANCELED = 'ERR_CANCELED';
codes.ERR_NOT_SUPPORT = 'ERR_NOT_SUPPORT';
codes.ERR_INVALID_URL = 'ERR_INVALID_URL';
codes.ERR_FORM_DATA_DEPTH_EXCEEDED = 'ERR_FORM_DATA_DEPTH_EXCEEDED';

export default AxiosError;
