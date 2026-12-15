'use strict';

import utils from './utils.js';
import bind from './helpers/bind.js';
import Axios from './core/Axios.js';
import mergeConfig from './core/mergeConfig.js';
import defaults from './defaults/index.js';
import formDataToJSON from './helpers/formDataToJSON.js';
import CanceledError from './cancel/CanceledError.js';
import CancelToken from './cancel/CancelToken.js';
import isCancel from './cancel/isCancel.js';
import { VERSION } from './env/data.js';
import toFormData from './helpers/toFormData.js';
import AxiosError from './core/AxiosError.js';
import spread from './helpers/spread.js';
import isAxiosError from './helpers/isAxiosError.js';
import AxiosHeaders from './core/AxiosHeaders.js';
import adapters from './adapters/adapters.js';
import HttpStatusCode from './helpers/HttpStatusCode.js';

type Config = NonNullable<ConstructorParameters<typeof Axios>[0]>;
type Instance = Axios['request'] & Axios & {
  create(config?: Config): Instance;
};

type SafeValue<T> = 0 extends (1 & T) ? unknown : T;
type Results<T extends readonly unknown[]> = T extends readonly [...infer Items]
  ? unknown[] extends Items
    ? SafeValue<Awaited<T[number]>>[]
    : { [K in keyof Items]: SafeValue<Awaited<Items[K]>> }
  : never;

type Static = Instance & {
  defaults: typeof defaults & { headers: { common: Partial<Record<string, string>> } };
  Axios: typeof Axios;
  CanceledError: typeof CanceledError;
  Cancel: Static['CanceledError'];
  CancelToken: typeof CancelToken;
  isCancel: typeof isCancel;
  readonly VERSION: typeof VERSION;
  toFormData: typeof toFormData;
  AxiosError: typeof AxiosError;
  all<T extends readonly unknown[] | []>(values: T): Promise<Results<T>>;
  spread: typeof spread;
  isAxiosError: typeof isAxiosError;
  mergeConfig: typeof mergeConfig;
  AxiosHeaders: typeof AxiosHeaders;
  formToJSON(
    thing: HTMLFormElement | ReturnType<typeof toFormData<object>>
  ): ReturnType<typeof formDataToJSON>;
  getAdapter: typeof adapters.getAdapter;
  HttpStatusCode: typeof HttpStatusCode;
  default: Static;
};

/**
 * Create an instance of Axios
 *
 * @param {Object} defaultConfig The default config for the instance
 *
 * @returns {Axios} A new instance of Axios
 */
function createInstance(defaultConfig: Config): Instance {
  const context = new Axios(defaultConfig);
  // The two extend calls supply the prototype and context members, then we
  // install create before the bound request is returned to any caller.
  const instance = bind(Axios.prototype.request, context) as Instance;

  // Copy axios.prototype to instance
  utils.extend(instance, Axios.prototype, context, { allOwnKeys: true });

  // Copy context to instance
  utils.extend(instance, context, null, { allOwnKeys: true });

  // Factory for creating new instances
  instance.create = function create(instanceConfig) {
    return createInstance(mergeConfig(defaultConfig, instanceConfig));
  };

  return instance;
}

// Only the root instance receives these statics. Initialization finishes
// before export, and VERSION is writable here only for its initial assignment.
const axios = createInstance(defaults) as Static & { VERSION: typeof VERSION };

// Expose Axios class to allow class inheritance
axios.Axios = Axios;

// Expose Cancel & CancelToken
axios.CanceledError = CanceledError;
axios.CancelToken = CancelToken;
axios.isCancel = isCancel;
axios.VERSION = VERSION;
axios.toFormData = toFormData;

// Expose AxiosError class
axios.AxiosError = AxiosError;

// alias for CanceledError for backward compatibility
axios.Cancel = axios.CanceledError;

// Expose all/spread
axios.all = function all<T extends readonly unknown[] | []>(promises: T) {
  // Promise.all preserves tuple positions. Results also treats untyped values as unknown.
  return Promise.all(promises) as Promise<Results<T>>;
};

axios.spread = spread;

// Expose isAxiosError
axios.isAxiosError = isAxiosError;

// Expose mergeConfig
axios.mergeConfig = mergeConfig;

axios.AxiosHeaders = AxiosHeaders;

// isHTMLForm distinguishes the HTML form from both FormData implementations,
// but its declaration only returns boolean.
axios.formToJSON = (thing) =>
  formDataToJSON(utils.isHTMLForm(thing) ? new FormData(thing as HTMLFormElement) : thing);

axios.getAdapter = adapters.getAdapter;

axios.HttpStatusCode = HttpStatusCode;

axios.default = axios;

// this module should only have a default export
export default axios as Static;
