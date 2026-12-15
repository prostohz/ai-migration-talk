'use strict';

import transformData from './transformData.js';
import isCancel from '../cancel/isCancel.js';
import defaults from '../defaults/index.js';
import CanceledError from '../cancel/CanceledError.js';
import AxiosHeaders from '../core/AxiosHeaders.js';
import adapters from '../adapters/adapters.js';
import utils from '../utils.js';

import type { getFetch } from '../adapters/fetch.js';
import type xhr from '../adapters/xhr.js';
import type http from '../adapters/http.js';
import type buildURL from '../helpers/buildURL.js';

type Context = Exclude<ThisParameterType<typeof transformData>, void>;
type Transforms = Parameters<typeof transformData>[0];
type HeaderSource = Parameters<typeof AxiosHeaders.from>[0];
type Raw = {
  data?: unknown;
  headers?: HeaderSource & object;
  status?: number;
  statusText?: string;
  config?: object | null;
  request?: unknown;
};
type Prepared = Config & { headers: AxiosHeaders };
type Adapter = (this: void, config: Prepared) => Promise<Raw>;
type Http = Exclude<typeof http, false>;
type Xhr = Exclude<typeof xhr, false>;
type Fetch = Exclude<ReturnType<typeof getFetch>, false>;
type TransportConfig = Parameters<Http>[0] & Parameters<Xhr>[0] & Parameters<Fetch>[0];
type AdapterInput = Prepared &
  Pick<TransportConfig, 'url' | 'method' | 'cancelToken' | 'responseType' | 'data' | 'env'>;
type Rejection = {
  response?: {
    data?: unknown;
    headers?: Raw['headers'] | Awaited<ReturnType<Http>>['headers'];
    status?: NonNullable<Context['response']>['status'];
    duration?: number;
  };
};
type Choice = (typeof defaults.adapter)[number] | Adapter;
type Serialization = Parameters<typeof buildURL>[2];
type Fn = (...args: never[]) => unknown;
type Serializer =
  Extract<Serialization, Fn> | (Exclude<Serialization, Fn> & { call?: never }) | null;
type Callbacks = Pick<
  Parameters<Xhr>[0],
  'withXSRFToken' | 'validateStatus' | 'onUploadProgress' | 'onDownloadProgress'
> &
  Pick<Parameters<Http>[0], 'lookup' | 'beforeRedirect' | 'transport'>;
type Config = Context &
  Callbacks & {
    [key: string]: unknown;
    url?: string;
    baseURL?: string;
    allowAbsoluteUrls?: boolean;
    params?: object | null;
    paramsSerializer?: Serializer;
    method?: string;
    timeout?: number;
    signal?: AbortSignal;
    cancelToken?: { throwIfRequested(): void };
    env?: NonNullable<Parameters<typeof getFetch>[0]>['env'];
    adapter?: Choice | readonly (Choice | false | null)[];
    transformRequest?: Transforms;
    transformResponse?: Transforms;
  };
type Result = Omit<Raw, 'headers' | 'data'> & {
  headers: AxiosHeaders;
  data: unknown;
  duration: number;
};

/**
 * Throws a `CanceledError` if cancellation has been requested.
 *
 * @param {Object} config The config that is to be used for the request
 *
 * @returns {void}
 */
function throwIfCancellationRequested(config: Config) {
  if (config.cancelToken) {
    config.cancelToken.throwIfRequested();
  }

  if (config.signal && config.signal.aborted) {
    throw new CanceledError(null, config);
  }
}

/**
 * Milliseconds elapsed since `start`, floored at zero.
 *
 * Wall-clock, to match the rest of the codebase (speedometer, throttle,
 * AxiosTransformStream). A backwards clock adjustment mid-request would
 * otherwise produce a negative duration, so the result is clamped.
 *
 * @param {number} start Timestamp from `Date.now()`
 *
 * @returns {number} Non-negative elapsed milliseconds
 */
function elapsedSince(start: number) {
  return Math.max(0, Date.now() - start);
}

/**
 * Dispatch a request to the server using the configured adapter.
 *
 * @param {object} config The config that is to be used for the request
 *
 * @returns {Promise} The Promise to be fulfilled
 */
export default function dispatchRequest(_config: Config | Promise<Config>): Promise<Result> {
  // Interceptors may replace the merged config with an ordinary object. Flatten
  // it at the dispatch boundary so shared prototype members cannot become
  // request behavior, while preserving intentional template/class members.
  // Flattening copies config fields without awaiting a synchronous interceptor's
  // Promise. All fields are optional, including those absent on a Promise.
  const config: Config = utils.toSafeFlatObject(_config);

  throwIfCancellationRequested(config);

  config.headers = AxiosHeaders.from(
    // The safe lookup can omit the field but does not convert its value.
    utils.getSafeProp(config, 'headers') as Config['headers']
  );

  // Transform request data
  config.data = transformData.call(config, config.transformRequest);

  const bodyMethods: readonly (string | undefined)[] = ['post', 'put', 'patch'];
  if (bodyMethods.indexOf(config.method) !== -1) {
    config.headers.setContentType('application/x-www-form-urlencoded', false);
  }

  const adapter = adapters.getAdapter(config.adapter || defaults.adapter, config);

  const start = Date.now();

  type Incoming = Awaited<ReturnType<typeof adapter>> & { duration?: number };

  // A union call requires all transport inputs at once. Only the selected
  // adapter interprets the body, cancellation API, response type and Blob
  // constructor. Pass even an incomplete config through unchanged: missing
  // url/method can fail in the transport and must not fail earlier here.
  return adapter(config as AdapterInput).then(
    function onAdapterResolution(response: Incoming) {
      throwIfCancellationRequested(config);

      response.duration = elapsedSince(start);

      // Expose the current response on config so that transformResponse can
      // attach it to any AxiosError it throws (e.g. on JSON parse failure).
      // We clean it up afterwards to avoid polluting the config object.
      config.response = response;
      try {
        response.data = transformData.call(config, config.transformResponse, response);
      } finally {
        delete config.response;
      }

      // HTTP may supply a plain map. from normalizes its values at this boundary.
      response.headers = AxiosHeaders.from(response.headers as HeaderSource);

      // The assignments above populated all three required result fields.
      return response as Result;
    },
    function onAdapterRejection(error: unknown) {
      // Only the optional adapter response is consumed on rejection. Its status
      // can also be a string on errors propagated from fetch.
      const reason = error as Rejection | null | undefined;
      if (!isCancel(reason)) {
        throwIfCancellationRequested(config);

        // Transform response data
        if (reason && reason.response) {
          reason.response.duration = elapsedSince(start);
          config.response = reason.response;
          try {
            reason.response.data = transformData.call(
              config,
              config.transformResponse,
              reason.response
            );
          } finally {
            delete config.response;
          }
          // Error responses use the same raw HTTP maps as successful responses.
          reason.response.headers = AxiosHeaders.from(reason.response.headers as HeaderSource);
        }
      }

      return Promise.reject(reason);
    }
  );
}
