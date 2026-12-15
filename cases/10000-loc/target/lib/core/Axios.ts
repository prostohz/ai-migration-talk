'use strict';

import utils from '../utils.js';
import buildURL from '../helpers/buildURL.js';
import InterceptorManager from './InterceptorManager.js';
import dispatchRequest from './dispatchRequest.js';
import mergeConfig from './mergeConfig.js';
import buildFullPath from './buildFullPath.js';
import methodList from './methodList.js';
import validator from '../helpers/validator.js';
import AxiosHeaders from './AxiosHeaders.js';
import transitionalDefaults from '../defaults/transitional.js';
import { getCauseStackIndex } from './AxiosError.js';

type Request = Exclude<Parameters<typeof dispatchRequest>[0], Promise<unknown>>;
type Config = {
  [K in keyof Request as K extends 'headers' ? never : K]: Request[K];
} & { headers?: Request['headers'] | Record<string, unknown> };
type ReadMethod = (url: string, config?: Config) => Promise<unknown>;
type WriteMethod = (url: string, data?: unknown, config?: Config) => Promise<unknown>;
type Options = Exclude<NonNullable<Request['paramsSerializer']>, (...args: never[]) => unknown>;
type Serialize<P extends object> = (this: void, params: P, options: Settings<P>) => string;
type Settings<P extends object> = Omit<Options, 'serialize'> & { serialize?: Serialize<P> };
type Uri<P extends object> = {
  [K in keyof Config as K extends 'params' | 'paramsSerializer' ? never : K]: Config[K];
} & {
  params?: P | null;
  paramsSerializer?: Serialize<NoInfer<P>> | Settings<NoInfer<P>> | null;
};

type Handler<T> = NonNullable<NonNullable<InterceptorManager<T>['handlers']>[number]>;
type Step<T> = Handler<T>['fulfilled'] | Handler<T>['rejected'];

const validators = validator.validators;

// Recognize header maps without consuming objects intended as literal values.
// AxiosHeaders from other builds share a brand and header-container interface,
// but not constructor identity. A tag and toJSON alone can describe a literal.
const isHeadersBucket = (value: unknown): value is object | null | undefined => {
  if (value == null || utils.isPlainObject(value) || value instanceof AxiosHeaders) {
    return true;
  }

  try {
    return (
      utils.isObject(value) &&
      utils.getSafeProp(value, Symbol.toStringTag) === 'AxiosHeaders' &&
      [
        'toJSON',
        'set',
        'get',
        'has',
        'delete',
        'clear',
        'normalize',
        'concat',
        'toString',
        Symbol.iterator,
      ].every((method) => utils.isFunction(utils.getSafeProp(value, method)))
    );
  } catch (e) {
    // A failed optional brand probe must not prevent literal header serialization.
    return false;
  }
};

/**
 * Create a new instance of Axios
 *
 * @param {Object} instanceConfig The default config for the instance
 *
 * @return {Axios} A new instance of Axios
 */
class Axios {
  declare defaults: Config;
  declare interceptors: {
    request: InterceptorManager<Request>;
    response: InterceptorManager<unknown>;
  };

  constructor(instanceConfig?: Config) {
    this.defaults = instanceConfig || {};
    this.interceptors = {
      request: new InterceptorManager(),
      response: new InterceptorManager(),
    };
  }

  /**
   * Dispatch a request
   *
   * @param {String|Object} configOrUrl The config specific for this request (merged with this.defaults)
   * @param {?Object} config
   *
   * @returns {Promise} The Promise to be fulfilled
   */
  async request(configOrUrl: Config | string, config?: Config): Promise<unknown> {
    try {
      return await this._request(configOrUrl, config);
    } catch (err) {
      if (err instanceof Error) {
        try {
          let dummy: { stack?: unknown } = {};

          Error.captureStackTrace ? Error.captureStackTrace(dummy) : (dummy = new Error());

          const dummyStack = dummy.stack;
          let stack = '';

          // slice off the Error: ... line
          if (typeof dummyStack === 'string') {
            const firstNewlineIndex = dummyStack.indexOf('\n');

            stack = firstNewlineIndex === -1 ? '' : dummyStack.slice(firstNewlineIndex + 1);
          }

          if (!err.stack) {
            err.stack = stack;
          } else if (stack) {
            // Match a common suffix after the 2 top frames when available,
            // otherwise compare the full reconstructed stack.
            const firstNewlineIndex = stack.indexOf('\n');
            const secondNewlineIndex =
              firstNewlineIndex === -1 ? -1 : stack.indexOf('\n', firstNewlineIndex + 1);
            const duplicateCheckSuffix =
              secondNewlineIndex === -1 ? stack : stack.slice(secondNewlineIndex + 1);

            // `AxiosError.from()` may have already inlined the wrapped error's
            // stack under a `Caused by:` marker. Keep the reconstructed caller
            // frames ahead of that marker so stack-only reporters do not read
            // them as part of the low-level cause.
            const currentStack = String(err.stack);
            const causeIndex = getCauseStackIndex(err, currentStack);
            const stackHead = causeIndex === -1 ? currentStack : currentStack.slice(0, causeIndex);
            const causeSection = causeIndex === -1 ? '' : currentStack.slice(causeIndex);

            if (!stackHead.endsWith(duplicateCheckSuffix)) {
              err.stack = stackHead + '\n' + stack + causeSection;
            }
          }
        } catch (e) {
          // Ignore failures from custom stack hooks or un-writable stack properties.
        }
      }

      throw err;
    }
  }

  _request(configOrUrl: Config | string, config?: Config): Promise<unknown> {
    /*eslint no-param-reassign:0*/
    // Allow for axios('example/url'[, config]) a la fetch API
    if (typeof configOrUrl === 'string') {
      config = config || {};
      config.url = configOrUrl;
    } else {
      config = configOrUrl || {};
    }

    config = mergeConfig(this.defaults, config);

    const { transitional, paramsSerializer, headers } = config;

    if (transitional !== undefined) {
      validator.assertOptions(
        transitional,
        {
          silentJSONParsing: validators.transitional(validators.boolean),
          forcedJSONParsing: validators.transitional(validators.boolean),
          clarifyTimeoutError: validators.transitional(validators.boolean),
          legacyInterceptorReqResOrdering: validators.transitional(validators.boolean),
          advertiseZstdAcceptEncoding: validators.transitional(validators.boolean),
          validateStatusUndefinedResolves: validators.transitional(validators.boolean),
          encodeBasicAuthUsername: validators.transitional(validators.boolean),
        },
        false
      );
    }

    if (paramsSerializer != null) {
      if (utils.isFunction(paramsSerializer)) {
        config.paramsSerializer = {
          serialize: paramsSerializer,
        };
      } else {
        validator.assertOptions(
          paramsSerializer,
          {
            encode: validators.function,
            serialize: validators.function,
          },
          true
        );
      }
    }

    // Set config.allowAbsoluteUrls
    if (config.allowAbsoluteUrls !== undefined) {
      // do nothing
    } else if (
      utils.hasOwnProp(this.defaults, 'allowAbsoluteUrls') &&
      this.defaults.allowAbsoluteUrls !== undefined
    ) {
      config.allowAbsoluteUrls = this.defaults.allowAbsoluteUrls;
    } else {
      config.allowAbsoluteUrls = true;
    }

    validator.assertOptions(
      config,
      {
        baseUrl: validators.spelling('baseURL'),
        withXsrfToken: validators.spelling('withXSRFToken'),
      },
      true
    );

    // Safe lookups preserve the declared optional string values.
    config.method = (
      (utils.getSafeProp(config, 'method') ||
        utils.getSafeProp(this.defaults, 'method') ||
        'get') as string
    ).toLowerCase();

    // Flatten header defaults without consuming literal method-named headers.
    const commonHeaders = utils.getSafeProp(headers, 'common');
    const methodHeaders = utils.getSafeProp(headers, config.method);
    const contextHeaders =
      headers &&
      utils.merge(
        isHeadersBucket(commonHeaders) ? commonHeaders : undefined,
        isHeadersBucket(methodHeaders) ? methodHeaders : undefined
      );

    const methods: readonly string[] = methodList;
    headers &&
      utils.forEach(methods.concat('common'), (key) => {
        // concat preserves the dense list. Only named bucket keys are removed.
        const method = key!;
        if (isHeadersBucket(utils.getSafeProp(headers, method))) {
          delete (headers as Record<string, unknown>)[method];
        }
      });

    // concat consumes the merged buckets and remaining literal fields. Its
    // Source type omits literal objects and the falsy sentinel accepted by set.
    type Source = Parameters<typeof AxiosHeaders.concat>[number];
    config.headers = AxiosHeaders.concat(contextHeaders as Source, headers as Source);
    // Request excludes nested header buckets, which concat has now flattened.
    const request = config as Request;

    // filter out skipped interceptors
    const requestInterceptorChain: Step<Request>[] = [];
    let synchronousRequestInterceptors: boolean | undefined = true;
    this.interceptors.request.forEach(function unshiftRequestInterceptors(entry) {
      // forEach skips ejected handlers in the manager's dense storage.
      const interceptor = entry!;
      if (typeof interceptor.runWhen === 'function' && interceptor.runWhen(request) === false) {
        return;
      }

      synchronousRequestInterceptors = synchronousRequestInterceptors && interceptor.synchronous;

      const transitional = request.transitional || transitionalDefaults;
      const legacyInterceptorReqResOrdering =
        transitional && transitional.legacyInterceptorReqResOrdering;

      if (legacyInterceptorReqResOrdering) {
        requestInterceptorChain.unshift(interceptor.fulfilled, interceptor.rejected);
      } else {
        requestInterceptorChain.push(interceptor.fulfilled, interceptor.rejected);
      }
    });

    const responseInterceptorChain: Step<unknown>[] = [];
    this.interceptors.response.forEach(function pushResponseInterceptors(entry) {
      // forEach skips ejected handlers in the manager’s dense storage.
      const interceptor = entry!;
      responseInterceptorChain.push(interceptor.fulfilled, interceptor.rejected);
    });

    let promise: Promise<unknown> | undefined;
    let i = 0;
    let len: number;

    if (!synchronousRequestInterceptors) {
      const chain: (Step<Request> | Step<unknown> | typeof dispatchRequest)[] = [
        dispatchRequest.bind(this),
        undefined,
      ];
      chain.unshift(...requestInterceptorChain);
      chain.push(...responseInterceptorChain);
      len = chain.length;

      // Each pair before dispatch resolves to a request. The dispatch pair
      // separates these slots from response handlers, whose input is unknown.
      let pending: Promise<Request> = Promise.resolve(request);
      while (i < requestInterceptorChain.length) {
        pending = pending.then(
          chain[i++] as Handler<Request>['fulfilled'],
          chain[i++] as Handler<Request>['rejected']
        );
      }

      promise = pending.then(chain[i++] as typeof dispatchRequest, chain[i++] as undefined);
      while (i < len) {
        promise = promise.then(chain[i++] as Step<unknown>, chain[i++] as Step<unknown>);
      }

      return promise;
    }

    len = requestInterceptorChain.length;

    let newConfig: Request | Promise<Request> = request;

    while (i < len) {
      const onFulfilled = requestInterceptorChain[i++];
      // Odd slots always hold the rejection callback of the preceding handler.
      const onRejected = requestInterceptorChain[i++] as Handler<Request>['rejected'];
      try {
        newConfig = onFulfilled ? onFulfilled(newConfig) : newConfig;
      } catch (error) {
        if (!onRejected) {
          promise = Promise.reject(error);
          break;
        }

        try {
          const rejectedResult = onRejected.call(this, error);

          if (utils.isThenable(rejectedResult)) {
            promise = Promise.resolve(rejectedResult).then(() =>
              dispatchRequest.call(this, newConfig)
            );
          }
        } catch (rejectedError) {
          promise = Promise.reject(rejectedError);
        }

        break;
      }
    }

    if (!promise) {
      try {
        promise = dispatchRequest.call(this, newConfig);
      } catch (error) {
        promise = Promise.reject(error);
      }
    }

    i = 0;
    len = responseInterceptorChain.length;

    while (i < len) {
      promise = promise.then(responseInterceptorChain[i++], responseInterceptorChain[i++]);
    }

    return promise;
  }

  getUri<P extends object>(config: Uri<P> & { url: string }): string;
  getUri<P extends object>(config?: Uri<P>): string | undefined;
  getUri<P extends object>(input?: Uri<P>): string | undefined {
    const config: Config = mergeConfig(this.defaults, input);
    const fullPath = buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls, config);
    return buildURL(fullPath, config.params, config.paramsSerializer);
  }
}

interface Axios {
  get: ReadMethod;
  delete: ReadMethod;
  head: ReadMethod;
  options: ReadMethod;
  post: WriteMethod;
  put: WriteMethod;
  patch: WriteMethod;
  query: WriteMethod;
  postForm: WriteMethod;
  putForm: WriteMethod;
  patchForm: WriteMethod;
}

// Provide aliases for supported request methods
utils.forEach(['delete', 'get', 'head', 'options'] as const, function forEachMethodNoData(key) {
  // The literal method lists are dense.
  const method = key!;
  /*eslint func-names:0*/
  Axios.prototype[method] = async function (url, config) {
    return this.request(
      mergeConfig(config || {}, {
        method,
        url,
        data: config && utils.hasOwnProp(config, 'data') ? config.data : undefined,
      })
    );
  };
});

utils.forEach(['post', 'put', 'patch', 'query'] as const, function forEachMethodWithData(key) {
  // The literal method lists are dense.
  const method = key!;
  function generateHTTPMethod(isForm?: boolean): WriteMethod {
    return async function httpMethod(this: Axios, url, data, config) {
      return this.request(
        mergeConfig(config || {}, {
          method,
          headers: isForm
            ? {
                'Content-Type': 'multipart/form-data',
              }
            : {},
          url,
          data,
        })
      );
    };
  }

  Axios.prototype[method] = generateHTTPMethod();

  // QUERY is a safe/idempotent read method; multipart form bodies don't fit
  // its semantics, so no queryForm shorthand is generated.
  if (method !== 'query') {
    Axios.prototype[`${method}Form` as const] = generateHTTPMethod(true);
  }
});

export default Axios;
