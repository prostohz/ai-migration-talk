'use strict';

import utils from '../utils.js';
import AxiosError from '../core/AxiosError.js';
import transitionalDefaults from './transitional.js';
import toFormData from '../helpers/toFormData.js';
import toURLEncodedForm from '../helpers/toURLEncodedForm.js';
import platform from '../platform/index.js';
import formDataToJSON from '../helpers/formDataToJSON.js';
import methodList from '../core/methodList.js';

type Form = ReturnType<typeof toFormData<object>>;
type UrlOptions = NonNullable<Parameters<typeof toURLEncodedForm<object>>[1]>;
type Serializer = Pick<UrlOptions, 'dots' | 'indexes' | 'metaTokens' | 'maxDepth' | 'Blob'> & {
  visitor?: (
    this: Form | ReturnType<typeof toURLEncodedForm>,
    ...args: Parameters<NonNullable<UrlOptions['visitor']>>
  ) => boolean;
};
type RequestContext = object & {
  env?: { FormData?: (new () => Form) | null };
  formSerializer?: Serializer;
};
type ResponseContext = object & {
  transitional?: Partial<typeof transitionalDefaults>;
  responseType?: string;
  response?: AxiosError['response'];
  parseReviver?: (
    this: unknown,
    key: string,
    value: unknown,
    context?: { source?: string }
  ) => unknown;
};
type Headers = {
  getContentType(): string | string[] | false | null | undefined;
  setContentType: (
    value: 'application/json' | 'application/x-www-form-urlencoded;charset=utf-8',
    rewrite: false
  ) => void;
};
type Method = (typeof methodList)[number];

type Defaults = {
  transitional: typeof transitionalDefaults;
  adapter: ('xhr' | 'http' | 'fetch')[];
  transformRequest: [(this: RequestContext | void, data: unknown, headers: Headers) => unknown];
  transformResponse: [(this: ResponseContext | void, data: unknown) => unknown];
  timeout: number;
  xsrfCookieName: string;
  xsrfHeaderName: string;
  maxContentLength: number;
  maxBodyLength: number;
  env: Pick<typeof platform.classes, 'FormData' | 'Blob'>;
  validateStatus: (status: number) => boolean;
  headers: Record<Method, Partial<Record<string, string>>> & {
    common: { Accept: string; 'Content-Type': string | undefined };
  };
};

const own = <T extends object, K extends keyof T>(obj: T | void, key: K): T[K] | undefined =>
  obj != null && utils.hasOwnProp(obj, key) ? obj[key] : undefined;

function stringifySafely(
  rawValue: unknown,
  parser?: (value: string) => unknown,
  encoder?: (value: unknown) => string | undefined
): string | undefined {
  if (utils.isString(rawValue)) {
    try {
      (parser || JSON.parse)(rawValue);
      return utils.trim(rawValue);
    } catch (e) {
      // Read name directly, preserving the original throw for nullish exceptions.
      if ((e as { name?: unknown }).name !== 'SyntaxError') {
        throw e;
      }
    }
  }

  return (encoder || JSON.stringify)(rawValue);
}

const defaults: Defaults = {
  transitional: transitionalDefaults,

  adapter: ['xhr', 'http', 'fetch'],

  transformRequest: [
    function transformRequest(data, headers) {
      const contentType = headers.getContentType() || '';
      const hasJSONContentType = contentType.indexOf('application/json') > -1;
      const isObjectPayload = utils.isObject(data);

      if (isObjectPayload && utils.isHTMLForm(data)) {
        // isHTMLForm identifies the DOM constructor input (lib.dom.d.ts).
        data = new FormData(data as HTMLFormElement);
      }

      const isFormData = utils.isFormData(data);

      if (isFormData) {
        return hasJSONContentType ? JSON.stringify(formDataToJSON(data)) : data;
      }

      if (
        utils.isArrayBuffer(data) ||
        utils.isBuffer(data) ||
        utils.isStream(data) ||
        utils.isFile(data) ||
        utils.isBlob(data) ||
        utils.isReadableStream(data)
      ) {
        return data;
      }
      if (utils.isArrayBufferView(data)) {
        // The view check only needs to expose the backing store.
        return (data as { buffer: unknown }).buffer;
      }
      if (utils.isURLSearchParams(data)) {
        headers.setContentType('application/x-www-form-urlencoded;charset=utf-8', false);
        // isURLSearchParams establishes the string conversion method.
        return (data as Pick<URLSearchParams, 'toString'>).toString();
      }

      let isFileList: boolean;

      if (isObjectPayload) {
        // isObject checked the original payload. Only a FormData object can replace it.
        const payload = data as object;
        const formSerializer = own(this, 'formSerializer');
        if (contentType.indexOf('application/x-www-form-urlencoded') > -1) {
          return toURLEncodedForm(payload, formSerializer).toString();
        }

        if (
          (isFileList = utils.isFileList(data)) ||
          contentType.indexOf('multipart/form-data') > -1
        ) {
          const env = own(this, 'env');
          const _FormData = env && env.FormData;

          return toFormData(
            isFileList ? { 'files[]': payload } : payload,
            _FormData && new _FormData(),
            formSerializer
          );
        }
      }

      if (isObjectPayload || hasJSONContentType) {
        headers.setContentType('application/json', false);
        return stringifySafely(data);
      }

      return data;
    },
  ],

  transformResponse: [
    function transformResponse(data) {
      const transitional = own(this, 'transitional') || defaults.transitional;
      const forcedJSONParsing = transitional && transitional.forcedJSONParsing;
      const responseType = own(this, 'responseType');
      const JSONRequested = responseType === 'json';

      if (utils.isResponse(data) || utils.isReadableStream(data)) {
        return data;
      }

      if (data && utils.isString(data) && ((forcedJSONParsing && !responseType) || JSONRequested)) {
        const silentJSONParsing = transitional && transitional.silentJSONParsing;
        const strictJSONParsing = !silentJSONParsing && JSONRequested;

        try {
          const parsed: unknown = JSON.parse(data, own(this, 'parseReviver'));
          return parsed;
        } catch (e) {
          if (strictJSONParsing) {
            // Match by name, including errors from a reviver or another realm.
            if ((e as { name?: unknown }).name === 'SyntaxError') {
              // Only name is known. A reviver may omit message (read as undefined).
              // JSONRequested requires an own responseType on a defined context.
              throw AxiosError.from(
                e as { name: string; message: unknown },
                AxiosError.ERR_BAD_RESPONSE,
                this as ResponseContext,
                null,
                own(this, 'response')
              );
            }
            throw e;
          }
        }
      }

      return data;
    },
  ],

  /**
   * A timeout in milliseconds to abort a request. If set to 0 (default) a
   * timeout is not created.
   */
  timeout: 0,

  xsrfCookieName: 'XSRF-TOKEN',
  xsrfHeaderName: 'X-XSRF-TOKEN',

  maxContentLength: -1,
  maxBodyLength: -1,

  env: {
    FormData: platform.classes.FormData,
    Blob: platform.classes.Blob,
  },

  validateStatus: function validateStatus(status) {
    return status >= 200 && status < 300;
  },

  // The synchronous loop below fills all method entries before export.
  headers: {
    common: {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': undefined,
    },
  } as Defaults['headers'],
};

utils.forEach(methodList, (method) => {
  // methodList is a dense tuple, so each visited index has a method.
  defaults.headers[method!] = {};
});

export default defaults;
