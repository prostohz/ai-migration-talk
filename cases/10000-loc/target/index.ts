import axios from './lib/axios.js';

// This module is intended to unwrap Axios default export as named.
// Keep top-level export same with static properties
// so that it can keep same with es module or cjs
const Axios: typeof axios.Axios = axios.Axios;
const AxiosError: typeof axios.AxiosError = axios.AxiosError;
const CanceledError: typeof axios.CanceledError = axios.CanceledError;
const isCancel: typeof axios.isCancel = axios.isCancel;
const CancelToken: typeof axios.CancelToken = axios.CancelToken;
const VERSION: typeof axios.VERSION = axios.VERSION;
const all: typeof axios.all = axios.all;
const Cancel: typeof axios.Cancel = axios.Cancel;
const isAxiosError: typeof axios.isAxiosError = axios.isAxiosError;
const spread: typeof axios.spread = axios.spread;
const toFormData: typeof axios.toFormData = axios.toFormData;
const AxiosHeaders: typeof axios.AxiosHeaders = axios.AxiosHeaders;
const HttpStatusCode: typeof axios.HttpStatusCode = axios.HttpStatusCode;
const formToJSON: typeof axios.formToJSON = axios.formToJSON;
const getAdapter: typeof axios.getAdapter = axios.getAdapter;
const mergeConfig: typeof axios.mergeConfig = axios.mergeConfig;
const create: typeof axios.create = axios.create;

export {
  axios as default,
  create,
  Axios,
  AxiosError,
  CanceledError,
  isCancel,
  CancelToken,
  VERSION,
  all,
  Cancel,
  isAxiosError,
  spread,
  toFormData,
  AxiosHeaders,
  HttpStatusCode,
  formToJSON,
  getAdapter,
  mergeConfig,
};
