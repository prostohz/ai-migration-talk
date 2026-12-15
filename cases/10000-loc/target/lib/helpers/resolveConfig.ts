import platform from '../platform/index.js';
import utils from '../utils.js';
import AxiosError from '../core/AxiosError.js';
import isURLSameOrigin from './isURLSameOrigin.js';
import cookies from './cookies.js';
import buildFullPath from '../core/buildFullPath.js';
import mergeConfig from '../core/mergeConfig.js';
import AxiosHeaders from '../core/AxiosHeaders.js';
import setFormDataHeaders from '../core/setFormDataHeaders.js';
import buildURL from './buildURL.js';

import type Params from './AxiosURLSearchParams.js';

type Resolved = {
  url: string;
  headers: AxiosHeaders;
  [key: string]: unknown;
};

type Serializer<P extends object> = (this: void, params: P, options: Serialization<P>) => string;
type Serialization<P extends object> = NonNullable<ConstructorParameters<typeof Params<P>>[1]> & {
  encode?: Parameters<Params['toString']>[0];
  serialize?: Serializer<P>;
};
type Options<P extends object> = Serialization<P> | Serializer<P> | null | undefined;
type CheckSerializer<P extends object, O> =
  Extract<O, (...args: never[]) => unknown> extends Serializer<P> ? [] : never;

type ParamsInput<P extends object> = ConstructorParameters<typeof Params<P>>[0];

type Config<P extends object, O> = {
  url: string;
  method?: string;
  baseURL?: string;
  allowAbsoluteUrls?: boolean;
  headers?: Parameters<typeof AxiosHeaders.from>[0];
  data?: unknown;
  auth?: { username?: string; password?: string };
  transitional?: {
    silentJSONParsing?: boolean;
    forcedJSONParsing?: boolean;
    encodeBasicAuthUsername?: boolean;
  };
  formDataHeaderPolicy?: 'legacy' | 'content-only';
  // P supplies the required keys. Check their values without requiring a
  // second recursive Checked<P & Checked<P>> from generic callers.
  params?: (P & Partial<ParamsInput<P>>) | null;
  paramsSerializer?: O;
  xsrfHeaderName?: string;
  xsrfCookieName?: string;
  withXSRFToken?: boolean | ((this: void, config: Resolved) => boolean | undefined);
};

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

const readCookie = (name: string) => cookies.read(name);

function resolveConfig<P extends object, O extends Options<NoInfer<P>>>(
  config: Config<P, O>,
  readXsrfCookie: (this: void, name: string) => string | null = readCookie,
  ..._check: CheckSerializer<P, O>
): Resolved {
  const newConfig = mergeConfig({}, config);

  // Read only own properties to prevent prototype pollution gadgets
  // (e.g. Object.prototype.baseURL = 'https://evil.com').
  // Merging into an empty config retains the input field types for these keys.
  const own = <K extends keyof Config<P, O>>(key: K) =>
    utils.hasOwnProp(newConfig, key) ? newConfig[key] as Config<P, O>[K] : undefined;

  const data = own('data');
  let withXSRFToken = own('withXSRFToken');
  const xsrfHeaderName = own('xsrfHeaderName');
  const xsrfCookieName = own('xsrfCookieName');
  let headers = own('headers');
  const auth = own('auth');
  const baseURL = own('baseURL');
  const allowAbsoluteUrls = own('allowAbsoluteUrls');
  // The adapter supplies url as a required own property.
  const url = own('url')!;

  newConfig.headers = headers = AxiosHeaders.from(headers);

  newConfig.url = buildURL<P, Options<P>>(
    buildFullPath(baseURL, url, allowAbsoluteUrls, newConfig),
    // Partial above only relaxes key presence, which P already determines.
    own('params') as ParamsInput<P>,
    own('paramsSerializer')
  );

  // Both required fields have now been assigned on the merged object.
  const resolved = newConfig as Resolved;

  // HTTP basic authentication
  if (auth) {
    // Safe lookup can omit either string field of auth.
    const username = (utils.getSafeProp(auth, 'username') as string | undefined) || '';
    const password = (utils.getSafeProp(auth, 'password') as string | undefined) || '';
    const transitional = own('transitional');
    const encodeUsername =
      transitional &&
      utils.hasOwnProp(transitional, 'encodeBasicAuthUsername') &&
      transitional.encodeBasicAuthUsername === true;

    try {
      headers.set(
        'Authorization',
        // Preserve legacy username bytes unless the caller opts in to UTF-8.
        'Basic ' +
          btoa(
            (encodeUsername ? encodeUTF8(username) : username) +
              ':' +
              (password ? encodeUTF8(password) : '')
          )
      );
    } catch (e) {
      // encodeURIComponent and btoa throw URIError and DOMException respectively.
      throw AxiosError.from(e as URIError | DOMException, AxiosError.ERR_BAD_OPTION_VALUE, config);
    }
  }

  if (utils.isFormData(data)) {
    // isFormData identifies an object. Node form-data supplies the optional
    // getHeaders method consumed by setFormDataHeaders (including null results).
    const form = data as object;
    type GetHeaders = () => Parameters<typeof setFormDataHeaders>[1];
    const getHeaders = utils.getSafeProp(form, 'getHeaders') as GetHeaders | undefined;

    if (
      platform.hasStandardBrowserEnv ||
      platform.hasStandardBrowserWebWorkerEnv ||
      utils.isReactNative(form)
    ) {
      headers.setContentType(undefined); // browser/web worker/RN handles it
    } else if (utils.isFunction(getHeaders)) {
      // Node.js FormData (like form-data package)
      setFormDataHeaders(headers, getHeaders.call(data), own('formDataHeaderPolicy'));
    }
  }

  // Add xsrf header
  // This is only done if running in a standard browser environment.
  // Specifically not if we're in a web worker, or react-native.

  if (platform.hasStandardBrowserEnv) {
    if (utils.isFunction(withXSRFToken)) {
      withXSRFToken = withXSRFToken(resolved);
    }

    // Strict boolean check — prevents proto-pollution gadgets (e.g. Object.prototype.withXSRFToken = 1)
    // and misconfigurations (e.g. "false") from short-circuiting the same-origin check and leaking
    // the XSRF token cross-origin.
    const shouldSendXSRF =
      withXSRFToken === true || (withXSRFToken == null && isURLSameOrigin(resolved.url));

    if (shouldSendXSRF) {
      const xsrfValue = xsrfHeaderName && xsrfCookieName && readXsrfCookie(xsrfCookieName);

      if (xsrfValue) {
        headers.set(xsrfHeaderName, xsrfValue);
      }
    }
  }

  return resolved;
}

export default resolveConfig;
