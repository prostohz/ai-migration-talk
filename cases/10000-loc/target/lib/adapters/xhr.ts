import utils from '../utils.js';
import settle from '../core/settle.js';
import transitionalDefaults from '../defaults/transitional.js';
import AxiosError from '../core/AxiosError.js';
import CanceledError from '../cancel/CanceledError.js';
import normalizeURLForProtocolCheck from '../helpers/normalizeURLForProtocolCheck.js';
import parseProtocol from '../helpers/parseProtocol.js';
import platform from '../platform/index.js';
import AxiosHeaders from '../core/AxiosHeaders.js';
import cookies from '../helpers/cookies.js';
import { progressEventReducer } from '../helpers/progressEventReducer.js';
import resolveConfig from '../helpers/resolveConfig.js';
import { toByteStringHeaderObject } from '../helpers/sanitizeHeaderValue.js';

import type Params from '../helpers/AxiosURLSearchParams.js';

type Serializer<P extends object> = (this: void, params: P, options: Serialization<P>) => string;
type Serialization<P extends object> = NonNullable<ConstructorParameters<typeof Params<P>>[1]> & {
  encode?: Parameters<Params['toString']>[0];
  serialize?: Serializer<P>;
};
type Options<P extends object> = Serialization<P> | Serializer<P> | null | undefined;
type CheckSerializer<P extends object, O> =
  Extract<O, (...args: never[]) => unknown> extends Serializer<P> ? [] : never;
type Progress = Parameters<typeof progressEventReducer>[0];
type Cancel = (reason: unknown) => void;
type Config<P extends object, O extends Options<NoInfer<P>>> = Omit<
  Parameters<typeof resolveConfig<P, O>>[0],
  'params'
> & {
  // Infer P from params, then check it against the resolver's own input type.
  params?: (P & Parameters<typeof resolveConfig<NoInfer<P>, O>>[0]['params']) | null;
  method: string;
  timeout?: number;
  timeoutErrorMessage?: string;
  validateStatus?: ((this: void, status: number) => boolean) | null;
  onUploadProgress?: Progress;
  onDownloadProgress?: Progress;
  signal?: AbortSignal;
  cancelToken?: { subscribe: (fn: Cancel) => void; unsubscribe: (fn: Cancel) => void };
  transitional?: { clarifyTimeoutError?: boolean };
  withCredentials?: boolean;
  responseType?: XMLHttpRequestResponseType;
};
type Response<P extends object, O extends Options<NoInfer<P>>> = {
  data: unknown;
  status: number;
  statusText: string;
  headers: AxiosHeaders;
  config: Config<P, O>;
  request: XMLHttpRequest;
};

const isXHRAdapterSupported = typeof XMLHttpRequest !== 'undefined';

export default isXHRAdapterSupported &&
  function <P extends object, O extends Options<NoInfer<P>>>(
    config: Config<P, O>,
    ...check: CheckSerializer<P, O>
  ): Promise<Response<P, O>> {
    return new Promise(function dispatchXhrRequest(resolve, reject) {
      let useAsyncXsrf: boolean | undefined;
      try {
        const store =
          platform.hasStandardBrowserEnv && typeof window !== 'undefined' && window.cookieStore;
        useAsyncXsrf = store && utils.isFunction(store.get);
      } catch (e) {
        // A restricted Cookie Store getter must retain the synchronous fallback.
      }
      let xsrfCookieName: string | undefined;
      const _config = resolveConfig<P, Options<P>>(
        config,
        useAsyncXsrf
          ? (name) => {
              xsrfCookieName = name;
              return null;
            }
          : undefined
      ) as ReturnType<typeof resolveConfig> & Config<P, O>; // resolveConfig copies adapter options and replaces url and headers.
      let requestData = _config.data;
      const requestHeaders = AxiosHeaders.from(_config.headers).normalize();
      let { responseType, onUploadProgress, onDownloadProgress } = _config;
      type Reducer = ReturnType<typeof progressEventReducer>;
      let onCanceled: (reason?: unknown) => void;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let uploadThrottled: Reducer[0] | undefined, downloadThrottled: Reducer[0] | undefined;
      let flushUpload: Reducer[1] | undefined,
        flushDownload: Reducer[1] | undefined,
        flushDownloadWithEvent: Reducer[2] | undefined;

      function done() {
        clearTimeout(timeoutId);
        // A final progress callback must not prevent the remaining cleanup.
        // Report errors asynchronously, as onloadend and the throttle timer do.
        try {
          flushUpload && flushUpload(); // flush events
        } catch (err) {
          setTimeout(() => {
            throw err;
          });
        }
        try {
          flushDownload && flushDownload(); // flush events
        } catch (err) {
          setTimeout(() => {
            throw err;
          });
        }

        // A flush can synchronously cancel the request and reenter done().
        // In that case the inner call has already detached these listeners.
        if (request) {
          downloadThrottled && request.removeEventListener('progress', downloadThrottled);
          if (request.upload) {
            uploadThrottled && request.upload.removeEventListener('progress', uploadThrottled);
            flushUpload && request.upload.removeEventListener('loadend', flushUpload);
          }
        }

        _config.cancelToken && _config.cancelToken.unsubscribe(onCanceled);

        _config.signal && _config.signal.removeEventListener('abort', onCanceled);
      }

      let request: XMLHttpRequest | null = new XMLHttpRequest();

      request.open(_config.method.toUpperCase(), _config.url, true);

      // Set the request timeout in MS
      // Web IDL converts an omitted timeout to zero on assignment.
      request.timeout = _config.timeout as number;

      function onloadend(event?: ProgressEvent) {
        if (!request) {
          return;
        }

        // Status 0 means no response was received, which onerror and onabort normally
        // reject before this runs. Firefox 152 fires only readystatechange and loadend for
        // navigation-canceled requests (https://bugzilla.mozilla.org/show_bug.cgi?id=1505389),
        // leaving settle() to resolve them as an empty success. ECONNABORTED is the error
        // onabort raised on Firefox 151. Reads over file:, which some environments report as
        // status 0 on success, are excluded by the request URL's scheme after browser-style
        // preprocessing, by the page origin's scheme for relative URLs (which inherit it), or
        // by responseURL where implemented.
        if (
          request.status === 0 &&
          (parseProtocol(normalizeURLForProtocolCheck(_config.url)) ||
            parseProtocol(platform.origin)) !== 'file' &&
          !(request.responseURL && request.responseURL.startsWith('file:'))
        ) {
          reject(new AxiosError('Request aborted', AxiosError.ECONNABORTED, config, request));
          done();

          // Clean up request
          request = null;
          return;
        }

        // When loadend is still dispatching, flushing with it gives progress
        // listeners a final delivery whose event has a live target. The legacy
        // ready-state fallback has no event, so replay its pending progress.
        // A throwing listener must not block settlement; rethrow asynchronously,
        // matching how listener errors surface on the throttle timer path.
        try {
          if (event) {
            flushDownloadWithEvent && flushDownloadWithEvent(event);
          } else {
            flushDownload && flushDownload();
          }
        } catch (err) {
          setTimeout(() => {
            throw err;
          });
        }

        // A final progress callback can cancel the request synchronously.
        if (!request) {
          return;
        }

        // Prepare the response
        const responseHeaders = AxiosHeaders.from(
          'getAllResponseHeaders' in request && request.getAllResponseHeaders()
        );
        const responseData: unknown =
          !responseType || responseType === 'text' || responseType === 'json'
            ? request.responseText
            : request.response;
        const response = {
          data: responseData,
          status: request.status,
          statusText: request.statusText,
          headers: responseHeaders,
          config,
          request,
        };

        settle(
          function _resolve(value) {
            resolve(value);
            done();
          },
          function _reject(err) {
            reject(err);
            done();
          },
          response
        );

        // Clean up request
        request = null;
      }

      // Legacy browsers can lack onloadend despite the modern DOM declaration.
      if ('onloadend' in (request as Partial<XMLHttpRequest>)) {
        // Use onloadend if available
        request.onloadend = onloadend;
      } else {
        // Listen for ready state to emulate onloadend
        request.onreadystatechange = function handleLoad() {
          if (!request || request.readyState !== 4) {
            return;
          }

          // The request errored out and we didn't get a response, this will be
          // handled by onerror instead
          // With one exception: request that using file: protocol, most browsers
          // will return status as 0 even though it's a successful request
          if (
            request.status === 0 &&
            !(request.responseURL && request.responseURL.startsWith('file:'))
          ) {
            return;
          }
          // readystate handler is calling before onerror or ontimeout handlers,
          // so we should call onloadend on the next 'tick'
          setTimeout(onloadend);
        };
      }

      // Handle browser request cancellation (as opposed to a manual cancellation)
      request.onabort = function handleAbort() {
        if (!request) {
          return;
        }

        reject(new AxiosError('Request aborted', AxiosError.ECONNABORTED, config, request));
        done();

        // Clean up request
        request = null;
      };

      // Handle low level network errors
      request.onerror = function handleError(event: ProgressEvent & { message?: string }) {
        // Browsers deliver a ProgressEvent in XHR onerror
        // (message may be empty; when present, surface it)
        // See https://developer.mozilla.org/docs/Web/API/XMLHttpRequest/error_event
        const msg = event && event.message ? event.message : 'Network Error';
        const err = new AxiosError(msg, AxiosError.ERR_NETWORK, config, request);
        // attach the underlying event for consumers who want details
        err.event = event || null;
        reject(err);
        done();
        request = null;
      };

      // Handle timeout
      request.ontimeout = function handleTimeout() {
        if (!request) return;
        let timeoutErrorMessage = _config.timeout
          ? 'timeout of ' + _config.timeout + 'ms exceeded'
          : 'timeout exceeded';
        const transitional = _config.transitional || transitionalDefaults;
        if (_config.timeoutErrorMessage) {
          timeoutErrorMessage = _config.timeoutErrorMessage;
        }
        reject(
          new AxiosError(
            timeoutErrorMessage,
            transitional.clarifyTimeoutError ? AxiosError.ETIMEDOUT : AxiosError.ECONNABORTED,
            config,
            request
          )
        );
        done();

        // Clean up request
        request = null;
      };

      // Remove Content-Type if data is undefined
      requestData === undefined && requestHeaders.setContentType(null);

      // Add withCredentials to request if needed
      if (!utils.isUndefined(_config.withCredentials)) {
        request.withCredentials = !!_config.withCredentials;
      }

      // Add responseType to request if needed
      if (responseType && responseType !== 'json') {
        request.responseType = _config.responseType!; // checked above on the resolved copy
      }

      // Handle progress if needed
      if (onDownloadProgress) {
        [downloadThrottled, flushDownload, flushDownloadWithEvent] = progressEventReducer(
          onDownloadProgress,
          true
        );
        request.addEventListener('progress', downloadThrottled);
      }

      // Not all browsers support upload events
      if (onUploadProgress && request.upload) {
        [uploadThrottled, flushUpload] = progressEventReducer(onUploadProgress);

        request.upload.addEventListener('progress', uploadThrottled);

        request.upload.addEventListener('loadend', flushUpload);
      }

      if (_config.cancelToken || _config.signal) {
        // Handle cancellation
        // eslint-disable-next-line func-names
        onCanceled = (cancel) => {
          if (!request) {
            return;
          }
          reject(
            !cancel || (cancel as { type?: unknown }).type
              ? new CanceledError(null, config, request)
              : cancel
          );
          const xhr = request;
          done();
          request = null;
          xhr.abort();
        };

        _config.cancelToken && _config.cancelToken.subscribe(onCanceled);
        if (!request) return;
        if (_config.signal) {
          _config.signal.aborted
            ? onCanceled()
            : _config.signal.addEventListener('abort', onCanceled);
        }
      }

      if (!request) return;

      const protocol = parseProtocol(_config.url);

      if (protocol && !platform.protocols.includes(protocol)) {
        reject(
          new AxiosError(
            'Unsupported protocol ' + protocol + ':',
            AxiosError.ERR_BAD_REQUEST,
            config
          )
        );
        done();
        return;
      }

      const sendRequest = () => {
        if (!request) return;
        // Apply headers after an asynchronous XSRF read so existing headers are
        // replaced through AxiosHeaders rather than appended by the native XHR.
        if ('setRequestHeader' in request) {
          utils.forEach(
            toByteStringHeaderObject(requestHeaders),
            function setRequestHeader(val, key) {
              // lib.dom describes the converted strings. In Playwright WebKit 2370,
              // WebCore::jsXMLHttpRequestPrototypeFunction_setRequestHeader calls
              // valueToByteString for both arguments (WebCore/JSDOMConvertStrings.h).
              // Its JSC::JSValue accepts JSArray via JSCell (JSArray.h, JSObject.h,
              // JSCJSValue.h). Keep conversion and its exceptions inside native XHR.
              // Offline: const x = new XMLHttpRequest(); x.open('GET', 'https://example.invalid/');
              // x.setRequestHeader('X-Test', ['a','b']); // succeeds; ['Ā'] throws TypeError
              type SetHeader = XMLHttpRequest['setRequestHeader'];
              type ByteString = Parameters<SetHeader>[1];
              type SetHeaderFromJS = (
                name: Parameters<SetHeader>[0],
                value: ByteString | ByteString[] | undefined
              ) => ReturnType<SetHeader>;
              // forEach runs synchronously after the request check.
              (request!.setRequestHeader as SetHeaderFromJS)(key, val);
            }
          );
        }
        // Pass transformed bodies unchanged to the native Web IDL conversion.
        request.send((requestData || null) as Parameters<XMLHttpRequest['send']>[0]);
      };

      if (xsrfCookieName) {
        // Native XHR timeout starts at send(). Cover cookie preparation and the
        // subsequent request with the same budget and existing timeout handler.
        const now =
          typeof performance !== 'undefined' && utils.isFunction(performance.now)
            ? () => performance.now()
            : Date.now;
        const deadline = request.timeout > 0 ? now() + Number(request.timeout) : undefined;
        const abortOnTimeout = () => {
          if (!request) return;
          const xhr = request;
          // The installed timeout handler takes no event.
          (xhr.ontimeout as () => void)();
          xhr.abort();
        };
        if (deadline !== undefined) {
          const scheduleTimeout = () => {
            const remaining = deadline - now();
            if (remaining > 0) {
              // Browser timers overflow above the signed 32-bit delay limit.
              timeoutId = setTimeout(scheduleTimeout, Math.min(remaining, 0x7fffffff));
            } else {
              abortOnTimeout();
            }
          };
          scheduleTimeout();
        }

        cookies
          .readAsync(xsrfCookieName)
          .then((value) => {
            if (!request) return;
            // Promise callbacks may run before an overdue timer after a busy task.
            if (deadline !== undefined && now() >= deadline) {
              abortOnTimeout();
              return;
            }
            if (value) {
              const headerName =
                utils.hasOwnProp(_config, 'xsrfHeaderName') && _config.xsrfHeaderName;
              // Keep the original falsy sentinel if the header name is absent.
              requestHeaders.set(headerName as string, value);
            }
            sendRequest();
          })
          .catch((error: unknown) => {
            if (!request) return;
            // A rejection need not be an Error. Forward it unchanged and
            // assume nothing about the conversion result, which is only rejected.
            type FromArgs = Parameters<typeof AxiosError.from>;
            type FromThrown = (
              reason: unknown,
              code: FromArgs[1],
              config: FromArgs[2],
              request: FromArgs[3]
            ) => unknown;
            reject((AxiosError.from as FromThrown)(error, null, config, request));
            done();
            request = null;
          });
      } else {
        sendRequest();
      }
    });
  };
