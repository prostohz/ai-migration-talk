import platform from '../platform/index.js';
import utils from '../utils.js';
import AxiosError from '../core/AxiosError.js';
import composeSignals from '../helpers/composeSignals.js';
import { trackStream } from '../helpers/trackStream.js';
import createMultipartBody from '../core/createMultipartBody.js';
import AxiosHeaders from '../core/AxiosHeaders.js';
import {
  progressEventReducer,
  progressEventDecorator,
  asyncDecorator,
} from '../helpers/progressEventReducer.js';
import resolveConfig from '../helpers/resolveConfig.js';
import settle from '../core/settle.js';
import estimateDataURLDecodedBytes from '../helpers/estimateDataURLDecodedBytes.js';
import { VERSION } from '../env/data.js';
import { toByteStringHeaderObject } from '../helpers/sanitizeHeaderValue.js';

import type Params from '../helpers/AxiosURLSearchParams.js';
import type { RequestInit as NodeInit } from 'undici-types';
import type { OutgoingHttpHeaders } from 'undici-types/header.js';

// Keep iterator completion and next values unknown even though undici-types
// uses AsyncIterable's library defaults.
type NodeBody<T extends NodeInit['body']> = T;
type Body =
  | Exclude<BodyInit, ReadableStream<unknown>>
  | ReadableStream<Uint8Array>
  | NodeBody<AsyncIterable<Uint8Array, unknown, unknown>>
  | null;
type Options = Omit<RequestInit, 'body' | 'headers' | 'method' | 'signal' | 'credentials'>;
type Init = Options & {
  headers: ReturnType<typeof toByteStringHeaderObject>;
  method: string;
  body?: Body;
  signal?: AbortSignal | null;
  credentials?: RequestCredentials;
  duplex: NonNullable<NodeInit['duplex']>;
};

type Environment = {
  fetch?: (this: void, input: Request | string, init?: Options | Init) => Promise<Response>;
  Request?:
    | (new (
        input: string,
        init?: Options | Init | { method: string; body?: Body; duplex: 'half' }
      ) => Request)
    | null;
  Response?:
    | (new (
        body: string | ReadableStream<Uint8Array<ArrayBuffer>>,
        init?: ResponseInit
      ) => Response)
    | null;
  Blob?: Parameters<typeof createMultipartBody>[1];
};

type Serializer<P extends object> = (this: void, params: P, options: Serialization<P>) => string;
type Serialization<P extends object> = NonNullable<ConstructorParameters<typeof Params<P>>[1]> & {
  encode?: Parameters<Params['toString']>[0];
  serialize?: Serializer<P>;
};
type SerializerOptions<P extends object> = Serialization<P> | Serializer<P> | null | undefined;
type Listener = Parameters<typeof progressEventReducer>[0];
type Config<P extends object, O extends SerializerOptions<NoInfer<P>>> = Parameters<
  typeof resolveConfig<P, O>
>[0] & {
  method: string;
  data?: Body;
  signal?: AbortSignal;
  cancelToken?: { toAbortSignal(): AbortSignal };
  timeout?: number;
  onDownloadProgress?: Listener;
  onUploadProgress?: Listener;
  responseType?: string;
  withCredentials?: boolean | RequestCredentials;
  fetchOptions?: Omit<RequestInit, 'body'> & { body?: Body };
  maxContentLength?: number;
  maxBodyLength?: number;
  maxRedirects?: number;
  validateStatus?: ((this: void, status: number) => boolean) | null;
  env?: Environment;
};

type CheckSerializer<P extends object, O> =
  Extract<O, (...args: never[]) => unknown> extends Serializer<P> ? [] : never;

type Adapter = <P extends object, O extends SerializerOptions<NoInfer<P>>>(
  // Keep inference at call sites, but compare the whole config when matching
  // generic adapters so the checked params aren't inferred as a new P.
  config: Config<P, O> & NoInfer<Config<P, O>>,
  ...check: CheckSerializer<P, O>
) => Promise<{
  data: string | ArrayBuffer | Blob | FormData | ReadableStream<Uint8Array> | null;
  status: number;
  statusText: string;
  headers: AxiosHeaders;
  config: Config<P, O>;
  request: Request | false;
}>;

type Result = Awaited<ReturnType<Adapter>>;
type Resolver = (res: Response, config: object) => Result['data'] | Promise<Result['data']>;
type Seed = Environment[keyof Environment];
type Cache = Map<Seed, Cache | Adapter | false>;

const DEFAULT_CHUNK_SIZE = 64 * 1024;

const DEFAULT_REQUEST_OPTIONS: Options = {
  cache: 'default',
  redirect: 'follow',
  referrer: 'about:client',
  referrerPolicy: '',
  mode: 'cors',
  integrity: '',
  keepalive: false,
  priority: 'auto',
  window: null,
};

const { isFunction } = utils;

/**
 * Encode a UTF-8 string to a Latin-1 byte string for use with btoa().
 * This is a modern replacement for the deprecated unescape(encodeURIComponent(str)) pattern.
 *
 * @param {string} str The string to encode
 *
 * @returns {string} UTF-8 bytes as a Latin-1 string
 */
const encodeUTF8 = (str: string) =>
  encodeURIComponent(str).replace(/%([0-9A-F]{2})/gi, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16))
  );

// Node's WHATWG URL parser returns `username` and `password` percent-encoded.
// Decode before composing the `auth` option so credentials such as
// `my%40email.com:pass` are sent as `my@email.com:pass`. Falls back to the
// original value for malformed input so a bad encoding never throws.
const decodeURIComponentSafe = (value: string) => {
  if (!utils.isString(value)) {
    return value;
  }

  try {
    return decodeURIComponent(value);
  } catch (error) {
    return value;
  }
};

const test = <A extends unknown[]>(fn: (...args: A) => unknown, ...args: A) => {
  try {
    return !!fn(...args);
  } catch (e) {
    return false;
  }
};

const maybeWithAuthCredentials = (url: string) => {
  const protocolIndex = url.indexOf('://');
  let urlToCheck = url;
  if (protocolIndex !== -1) {
    urlToCheck = urlToCheck.slice(protocolIndex + 3);
  }
  return urlToCheck.includes('@') || urlToCheck.includes(':');
};

const factory = (env: Environment): Adapter | false => {
  const globalObject =
    utils.global !== undefined && utils.global !== null ? utils.global : globalThis;
  const { ReadableStream, TextEncoder } = globalObject;

  // Global Request uses Web IDL string conversion for header arrays. Node also
  // accepts async byte bodies with duplex (undici-types RequestInit). The DOM
  // declaration used by @types/node with lib.dom omits these inputs.
  // merge only overlays the four configured entries, skipping undefined.
  env = utils.merge.call(
    {
      skipUndefined: true,
    },
    {
      Request: globalObject.Request,
      Response: globalObject.Response,
      Blob: globalObject.Blob,
    },
    env
  ) as Environment;

  const envFetch = utils.hasOwnProp(env, 'fetch') ? env.fetch : undefined;
  const { Request, Response, Blob } = env;
  const isFetchSupported = envFetch ? isFunction(envFetch) : typeof fetch === 'function';
  const isRequestSupported = isFunction(Request);
  const isResponseSupported = isFunction(Response);

  if (!isFetchSupported) {
    return false;
  }

  const isReadableStreamSupported = isFetchSupported && isFunction(ReadableStream);

  const encodeText =
    isFetchSupported &&
    (typeof TextEncoder === 'function'
      ? (
          (encoder: TextEncoder) => (str: string) =>
            encoder.encode(str)
        )(new TextEncoder())
      : // Without TextEncoder the legacy fallback requires Request and throws if absent.
        async (str: string) => new Uint8Array(await new Request!(str).arrayBuffer()));

  const supportsRequestStream =
    isRequestSupported &&
    isReadableStreamSupported &&
    test(() => {
      let duplexAccessed = false;

      const request = new Request(platform.origin, {
        body: new ReadableStream<Uint8Array>(),
        method: 'POST',
        get duplex(): 'half' {
          duplexAccessed = true;
          return 'half';
        },
      });

      const hasContentType = request.headers.has('Content-Type');

      if (request.body != null) {
        request.body.cancel();
      }

      return duplexAccessed && !hasContentType;
    });

  const supportsResponseStream =
    isResponseSupported &&
    isReadableStreamSupported &&
    test(() => utils.isReadableStream(new Response('').body));

  // Some runtimes reject every explicit cache mode. Use own defaults for both
  // probes so unrelated polluted options cannot affect cache-mode detection.
  // Object.create(null) supplies an empty target for each options copy.
  const requestDefaults = Object.assign(Object.create(null) as object, DEFAULT_REQUEST_OPTIONS);

  if (isRequestSupported && !test(() => new Request(platform.origin, requestDefaults))) {
    delete requestDefaults.cache;

    // Only omit cache when that makes Request construction succeed. Otherwise
    // retain the explicit default that protects supporting runtimes from pollution.
    if (!test(() => new Request(platform.origin, requestDefaults))) {
      requestDefaults.cache = DEFAULT_REQUEST_OPTIONS.cache;
    }
  }

  const resolvers: Record<string, Resolver | false> = {
    stream: supportsResponseStream && ((res) => res.body),
  };

  isFetchSupported &&
    (() => {
      (['text', 'arrayBuffer', 'blob', 'formData', 'stream'] as const).forEach((type) => {
        !resolvers[type] &&
          (resolvers[type] = (res, config) => {
            // A custom response may supply stream() when native streaming is unavailable.
            let method: (() => ReturnType<Resolver>) | undefined =
              res && (res as Response & { stream?: () => ReturnType<Resolver> })[type];

            if (method) {
              return method.call(res);
            }

            throw new AxiosError(
              `Response type '${type}' is not supported`,
              AxiosError.ERR_NOT_SUPPORT,
              config
            );
          });
      });
    })();

  const getBodyLength = async (body: Body | undefined) => {
    if (body == null) {
      return 0;
    }

    if (utils.isBlob(body)) {
      return (body as Blob).size;
    }

    if (utils.isArrayBufferView(body) || utils.isArrayBuffer(body)) {
      return (body as ArrayBufferView | ArrayBuffer).byteLength;
    }

    if (utils.isURLSearchParams(body)) {
      body = body + '';
    }

    if (utils.isString(body)) {
      return (await encodeText(body)).byteLength;
    }
  };

  const resolveBodyLength = async (headers: AxiosHeaders, body: Body | undefined) => {
    const length = utils.toFiniteNumber(headers.getContentLength());

    return length == null ? getBodyLength(body) : length;
  };

  return async <P extends object, O extends SerializerOptions<NoInfer<P>>>(
    config: Config<P, O>,
    ..._check: CheckSerializer<P, O>
  ) => {
    // resolveConfig normalizes URL and headers and forwards the adapter fields.
    let {
      url,
      method,
      data,
      signal,
      cancelToken,
      timeout,
      onDownloadProgress,
      onUploadProgress,
      responseType,
      headers,
      withCredentials = 'same-origin',
      fetchOptions,
      maxContentLength,
      maxBodyLength,
      maxRedirects,
    } = resolveConfig<P, SerializerOptions<P>>(config) as ReturnType<typeof resolveConfig> &
      Omit<Config<P, O>, 'headers'>;

    const hasMaxContentLength = utils.isNumber(maxContentLength) && maxContentLength > -1;
    const hasMaxBodyLength = utils.isNumber(maxBodyLength) && maxBodyLength > -1;
    const own = <K extends 'auth' | 'headers'>(key: K) =>
      utils.hasOwnProp(config, key) ? config[key] : undefined;

    // Same platform inputs as Request above. With Request disabled the
    // original options (including array-valued headers) go directly to fetch.
    let _fetch = envFetch || (fetch as NonNullable<Environment['fetch']>);

    responseType = responseType ? (responseType + '').toLowerCase() : 'text';

    let composedSignal = composeSignals(
      [signal, cancelToken && cancelToken.toAbortSignal()],
      timeout
    );

    let request: Request | false | null = null;

    const unsubscribe =
      composedSignal &&
      composedSignal.unsubscribe &&
      (() => {
        composedSignal.unsubscribe();
      });

    let requestContentLength: number | undefined;

    // AxiosErrors we raise while request or response bodies are being streamed. Captured
    // by identity so the catch block can surface it directly, regardless of
    // how the runtime wraps the resulting fetch rejection (undici exposes it
    // as `err.cause`; some browsers drop the original error entirely).
    let pendingBodyError: AxiosError | null = null;
    let pendingResponseError: AxiosError | null = null;

    const maxBodyLengthError = () =>
      new AxiosError(
        'Request body larger than maxBodyLength limit',
        AxiosError.ERR_BAD_REQUEST,
        config,
        request
      );

    try {
      // HTTP basic authentication
      let auth = undefined;
      const configAuth = own('auth');

      if (configAuth) {
        const username = utils.getSafeProp(configAuth, 'username') || '';
        const password = utils.getSafeProp(configAuth, 'password') || '';
        auth = {
          username,
          password,
        };
      }

      let parsedURL;
      if (maybeWithAuthCredentials(url)) {
        parsedURL = new URL(url, platform.origin);

        if (!auth && (parsedURL.username || parsedURL.password)) {
          const urlUsername = decodeURIComponentSafe(parsedURL.username);
          const urlPassword = decodeURIComponentSafe(parsedURL.password);
          auth = {
            username: urlUsername,
            password: urlPassword,
          };
        }

        if (parsedURL.username || parsedURL.password) {
          parsedURL.username = '';
          parsedURL.password = '';
          url = parsedURL.href;
        }
      }

      if (auth) {
        headers.delete('authorization');
        headers.set(
          'Authorization',
          'Basic ' + btoa(encodeUTF8((auth.username || '') + ':' + (auth.password || '')))
        );
      }

      // Enforce maxContentLength for data: URLs up-front so we never materialize
      // an oversized payload. The HTTP adapter applies the same check (see http.js
      // "if (protocol === 'data:')" branch).
      if (hasMaxContentLength && parsedURL && parsedURL.protocol === 'data:') {
        const estimated = estimateDataURLDecodedBytes(parsedURL.href);
        if (estimated > maxContentLength) {
          throw new AxiosError(
            'maxContentLength size of ' + maxContentLength + ' exceeded',
            AxiosError.ERR_BAD_RESPONSE,
            config,
            request
          );
        }
      }

      const formContentType =
        utils.isSpecCompliantForm(data) && AxiosHeaders.from(own('headers')).getContentType();
      let formBoundary;
      if (
        utils.isString(formContentType) &&
        /^multipart\/form-data(?:\s*;|$)/i.test(formContentType.trim())
      ) {
        const parameters = AxiosHeaders.parseParameters(formContentType);
        if (utils.hasOwnProp(parameters, 'boundary')) formBoundary = parameters.boundary;
      }

      if (
        utils.isSpecCompliantForm(data) &&
        method !== 'get' &&
        method !== 'head' &&
        (hasMaxBodyLength ||
          (onUploadProgress && supportsRequestStream) ||
          formBoundary !== undefined)
      ) {
        data = createMultipartBody(
          // isSpecCompliantForm selects FormData from Body.
          data as FormData,
          Blob,
          hasMaxBodyLength ? maxBodyLength : Infinity,
          maxBodyLengthError,
          formBoundary
        );
        // Blob.type lowercases its value, including a case-sensitive boundary.
        // Retain the caller's header when an explicit boundary was serialized.
        headers.setContentType(formBoundary === undefined ? data.type : formContentType);
        requestContentLength = data.size;
      }

      // Enforce maxBodyLength against known-size bodies before dispatch using
      // the body's *actual* size — never a caller-declared Content-Length,
      // which could under-report to slip an oversized body past the check.
      // Unknown-size streams return undefined here and are counted per-chunk
      // below as fetch consumes them.
      if (hasMaxBodyLength && method !== 'get' && method !== 'head') {
        const outboundLength = await getBodyLength(data);
        if (typeof outboundLength === 'number' && isFinite(outboundLength)) {
          requestContentLength = outboundLength;
          if (outboundLength > maxBodyLength) {
            throw maxBodyLengthError();
          }
        }
      }

      // A streamed body under maxBodyLength must be counted as fetch consumes
      // it; its size is never trusted from a caller-declared Content-Length.
      const mustEnforceStreamBody =
        hasMaxBodyLength && (utils.isReadableStream(data) || utils.isStream(data));

      const trackRequestStream = (
        stream: Parameters<typeof trackStream>[0],
        onProgress?: Parameters<typeof trackStream>[2],
        flush?: Parameters<typeof trackStream>[3]
      ) =>
        trackStream(
          stream,
          DEFAULT_CHUNK_SIZE,
          (loadedBytes) => {
            if (hasMaxBodyLength && loadedBytes > maxBodyLength) {
              throw (pendingBodyError = maxBodyLengthError());
            }
            onProgress && onProgress(loadedBytes);
          },
          flush
        );

      if (
        supportsRequestStream &&
        method !== 'get' &&
        method !== 'head' &&
        (onUploadProgress || mustEnforceStreamBody)
      ) {
        requestContentLength =
          requestContentLength == null
            ? await resolveBodyLength(headers, data)
            : requestContentLength;

        // A declared length of 0 is only trusted to skip the wrap when we are
        // not enforcing a stream limit (which must not rely on that header).
        if (requestContentLength !== 0 || mustEnforceStreamBody) {
          let _request = new Request(url, {
            method: 'POST',
            body: data,
            duplex: 'half',
          });

          let contentTypeHeader;

          if (
            utils.isFormData(data) &&
            (contentTypeHeader = _request.headers.get('content-type'))
          ) {
            headers.setContentType(contentTypeHeader);
          }

          if (_request.body) {
            const [onProgress, flush] =
              (onUploadProgress &&
                progressEventDecorator(
                  requestContentLength,
                  progressEventReducer(asyncDecorator(onUploadProgress))
                )) ||
              [];

            data = trackRequestStream(_request.body, onProgress, flush);
          }
        }
      } else if (
        mustEnforceStreamBody &&
        !isRequestSupported &&
        isReadableStreamSupported &&
        method !== 'get' &&
        method !== 'head'
      ) {
        // mustEnforceStreamBody selected a web or Node byte stream.
        data = trackRequestStream(data as Parameters<typeof trackStream>[0]);
      } else if (
        mustEnforceStreamBody &&
        isRequestSupported &&
        !supportsRequestStream &&
        method !== 'get' &&
        method !== 'head'
      ) {
        throw new AxiosError(
          'Stream request bodies are not supported by the current fetch implementation',
          AxiosError.ERR_NOT_SUPPORT,
          config,
          request
        );
      }

      if (!utils.isString(withCredentials)) {
        withCredentials = withCredentials ? 'include' : 'omit';
      }

      // Cloudflare Workers throws when credentials are defined
      // see https://github.com/cloudflare/workerd/issues/902
      const isCredentialsSupported = isRequestSupported && 'credentials' in Request.prototype;

      // If data is FormData and Content-Type is multipart/form-data without boundary,
      // delete it so fetch can set it correctly with the boundary
      if (utils.isFormData(data)) {
        // RegExp.test applies ToString to both single and array values.
        const contentType = headers.getContentType();
        if (
          contentType &&
          /^multipart\/form-data/i.test(contentType as string) &&
          !/boundary=/i.test(contentType as string)
        ) {
          headers.delete('content-type');
        }
      }

      // Set User-Agent header if not already set (fetch defaults to 'node' in Node.js)
      headers.set('User-Agent', 'axios/' + VERSION, false);

      const safeFetchOptions =
        fetchOptions == null
          ? fetchOptions
          : Object.assign(Object.create(null) as { duplex?: unknown }, fetchOptions);

      if (safeFetchOptions) {
        // These options are owned by Axios and are already reflected in the
        // resolved Request passed to fetch.
        delete safeFetchOptions.body;
        delete safeFetchOptions.headers;
        delete safeFetchOptions.method;
        delete safeFetchOptions.signal;
        delete safeFetchOptions.duplex;
        delete safeFetchOptions.credentials;
      }

      const resolvedOptions: Init = Object.assign(Object.create(null) as object, safeFetchOptions, {
        signal: composedSignal,
        method: method.toUpperCase(),
        headers: toByteStringHeaderObject(headers.normalize()) satisfies OutgoingHttpHeaders,
        body: data,
        duplex: 'half',
        credentials: isCredentialsSupported ? withCredentials : undefined,
      } satisfies Init);

      if (isRequestSupported) {
        utils.forEach(requestDefaults, (value, key) => {
          // forEach copies each default to the identical option key.
          const options: Record<string, unknown> = resolvedOptions;
          if (options[key] === undefined) {
            options[key] = value;
          }
        });

        if (resolvedOptions.signal === undefined) {
          resolvedOptions.signal = null;
        }

        if (resolvedOptions.body === undefined) {
          resolvedOptions.body = null;
        }
      }

      if (maxRedirects === 0) {
        resolvedOptions.redirect = 'manual';

        if (safeFetchOptions) {
          safeFetchOptions.redirect = 'manual';
        }
      }

      request = isRequestSupported && new Request(url, resolvedOptions);

      // The same capability flag guards both construction and dispatch.
      let response = await (isRequestSupported
        ? _fetch(request as Request, safeFetchOptions)
        : _fetch(url, resolvedOptions));

      const responseHeaders = AxiosHeaders.from(response.headers);

      // Cheap pre-check: if the server honestly declares a content-length that
      // already exceeds the cap, reject before we start streaming.
      if (hasMaxContentLength) {
        const declaredLength = utils.toFiniteNumber(responseHeaders.getContentLength());
        if (declaredLength != null && declaredLength > maxContentLength) {
          throw new AxiosError(
            'maxContentLength size of ' + maxContentLength + ' exceeded',
            AxiosError.ERR_BAD_RESPONSE,
            config,
            request
          );
        }
      }

      const isStreamResponse =
        supportsResponseStream && (responseType === 'stream' || responseType === 'response');

      if (
        supportsResponseStream &&
        response.body &&
        (onDownloadProgress || hasMaxContentLength || (isStreamResponse && unsubscribe))
      ) {
        const options: ResponseInit = {};

        (['status', 'statusText', 'headers'] as const).forEach(
          <K extends keyof ResponseInit>(prop: K) => {
            options[prop] = response[prop];
          }
        );

        const responseContentLength = utils.toFiniteNumber(responseHeaders.getContentLength());

        const [onProgress, flush] =
          (onDownloadProgress &&
            progressEventDecorator(
              responseContentLength,
              progressEventReducer(asyncDecorator(onDownloadProgress), true)
            )) ||
          [];

        let bytesRead = 0;
        const onChunkProgress = (loadedBytes: number) => {
          if (hasMaxContentLength) {
            bytesRead = loadedBytes;
            if (bytesRead > maxContentLength) {
              throw (pendingResponseError = new AxiosError(
                'maxContentLength size of ' + maxContentLength + ' exceeded',
                AxiosError.ERR_BAD_RESPONSE,
                config,
                request
              ));
            }
          }
          onProgress && onProgress(loadedBytes);
        };

        response = new Response(
          trackStream(response.body, DEFAULT_CHUNK_SIZE, onChunkProgress, () => {
            flush && flush();
            unsubscribe && unsubscribe();
          }),
          options
        );
      }

      responseType = responseType || 'text';

      // Initialization above replaces even the false stream entry with a resolver.
      let responseData = await (
        resolvers[utils.findKey(resolvers, responseType) || 'text'] as Resolver
      )(response, config);

      // Fallback enforcement for environments without ReadableStream support
      // (legacy runtimes). Detect materialized size from typed output; skip
      // streams/Response passthrough since the user will read those themselves.
      if (hasMaxContentLength && !supportsResponseStream && !isStreamResponse) {
        let materializedSize;
        if (responseData != null) {
          // Probe optional properties without changing access on primitive strings.
          const sized = responseData as { byteLength?: unknown; size?: unknown };
          if (typeof sized.byteLength === 'number') {
            materializedSize = sized.byteLength;
          } else if (typeof sized.size === 'number') {
            materializedSize = sized.size;
          } else if (typeof responseData === 'string') {
            materializedSize =
              typeof TextEncoder === 'function'
                ? new TextEncoder().encode(responseData).byteLength
                : responseData.length;
          }
        }
        if (typeof materializedSize === 'number' && materializedSize > maxContentLength) {
          throw new AxiosError(
            'maxContentLength size of ' + maxContentLength + ' exceeded',
            AxiosError.ERR_BAD_RESPONSE,
            config,
            request
          );
        }
      }

      !isStreamResponse && unsubscribe && unsubscribe();

      return await new Promise<Omit<Result, 'config'> & { config: typeof config }>(
        (resolve, reject) => {
          settle(resolve, reject, {
            data: responseData,
            headers: AxiosHeaders.from(response.headers),
            status: response.status,
            statusText: response.statusText,
            config,
            // Dispatch above assigned either a Request or false.
            request: request as Request | false,
          });
        }
      );
    } catch (caught) {
      // Fetch errors are Error-like. Keep the original lazy property accesses
      // for foreign rejections, including throwing DOMException getters.
      const err = caught as Pick<Error, 'name' | 'message' | 'cause'> & {
        code?: AxiosError['code'];
        response?: AxiosError['response'];
      };
      unsubscribe && unsubscribe();

      // Safari can surface fetch aborts as a DOMException-like object whose
      // branded getters throw. Prefer our composed signal reason before reading
      // the caught error, preserving timeout vs cancellation semantics.
      if (composedSignal && composedSignal.aborted && composedSignal.reason instanceof AxiosError) {
        const canceledError = composedSignal.reason;
        canceledError.config = config;
        request && (canceledError.request = request);
        if (err !== canceledError) {
          // Non-enumerable to match native Error `cause` semantics so loggers
          // don't recurse into circular fetch internals (see #7205).
          const descriptor = {
            __proto__: null,
            value: err,
            writable: true,
            enumerable: false,
            configurable: true,
          };
          Object.defineProperty(canceledError, 'cause', descriptor);
        }
        throw canceledError;
      }

      // Surface a maxBodyLength violation we raised while the request body was
      // being streamed. Keeping the original error (rather than reading
      // `err.cause.isAxiosError`) keeps the error deterministic across runtimes
      // and avoids both prototype-pollution reads and mis-attributing a foreign
      // AxiosError that merely happened to land in `err.cause`.
      // TypeScript cannot see the assignment in the upload callback.
      const bodyError = pendingBodyError as AxiosError | null;
      const responseError = pendingResponseError as AxiosError | null;
      if (bodyError) {
        request && !bodyError.request && (bodyError.request = request);
        throw bodyError;
      }

      if (responseError) {
        throw responseError;
      }

      // Re-throw AxiosErrors we raised synchronously (data: URL / content-length
      // pre-checks, response size enforcement) without re-wrapping them.
      if (err instanceof AxiosError) {
        request && !err.request && (err.request = request);
        throw err;
      }

      if (err && err.name === 'TypeError' && /Load failed|fetch/i.test(err.message)) {
        const networkError = new AxiosError(
          'Network Error',
          AxiosError.ERR_NETWORK,
          config,
          request,
          err && err.response
        );
        // Non-enumerable to match native Error `cause` semantics so loggers
        // don't recurse into circular fetch internals (see #7205).
        const descriptor = {
          __proto__: null,
          value: err.cause || err,
          writable: true,
          enumerable: false,
          configurable: true,
        };
        Object.defineProperty(networkError, 'cause', descriptor);
        throw networkError;
      }

      throw AxiosError.from(err, err && err.code, config, request, err && err.response);
    }
  };
};

const seedCache: Cache = new Map();

export const getFetch = (config?: { env?: Environment }): Adapter | false => {
  // Empty dictionaries have no inherited properties.
  const env: Environment = Object.create(null);
  const configuredEnv = config && utils.hasOwnProp(config, 'env') && config.env;
  (['fetch', 'Request', 'Response', 'Blob'] as const).forEach(
    <K extends keyof Environment>(key: K) => {
      if (configuredEnv && utils.hasOwnProp(configuredEnv, key)) {
        env[key] = configuredEnv[key];
      }
    }
  );
  const { fetch, Request, Response, Blob } = env;
  const seeds = [Request, Response, fetch, Blob];

  let len = seeds.length,
    i = len,
    seed: Seed,
    target: Cache | Adapter | false | undefined,
    map: Cache | Adapter | false = seedCache;

  while (i--) {
    seed = seeds[i];
    // All levels before the fourth are maps. The fourth holds factory results.
    const current = map as Cache;
    target = current.get(seed);

    target === undefined &&
      current.set(seed, (target = i ? new Map<Seed, Cache | Adapter | false>() : factory(env)));

    map = target;
  }

  // The four seeds always end at the factory result.
  return target as Adapter | false;
};

const adapter = getFetch();

export default adapter;
