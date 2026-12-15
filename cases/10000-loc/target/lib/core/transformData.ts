'use strict';

import utils from '../utils.js';
import defaults from '../defaults/index.js';
import AxiosHeaders from '../core/AxiosHeaders.js';

type Body = { data?: unknown; headers?: Parameters<typeof AxiosHeaders.from>[0] };
type ResponseBody = {
  data?: unknown;
  headers?: Body['headers'] | Record<string, unknown>;
  status?: Response['status'];
};
type RequestContext = Exclude<ThisParameterType<(typeof defaults.transformRequest)[0]>, void>;
type ResponseContext = Exclude<ThisParameterType<(typeof defaults.transformResponse)[0]>, void>;
type Response = Pick<NonNullable<ResponseContext['response']>, 'status' | 'data' | 'headers'>;
type Context = Body &
  RequestContext &
  Omit<ResponseContext, 'response'> & {
    response?: Readonly<Response>;
  };
type Transform = (
  this: Readonly<Context | typeof defaults>,
  data: unknown,
  headers: AxiosHeaders,
  status: Response['status']
) => unknown;

/**
 * Transform the data for a request or a response
 *
 * @param {Array|Function} fns A single function or Array of functions
 * @param {?Object} response The response object
 *
 * @returns {*} The resulting transformed data
 */
export default function transformData(
  this: Context | void,
  fns: Transform | readonly Transform[] | undefined,
  response?: ResponseBody
): unknown {
  const config = this || defaults;
  const context: ResponseBody | (typeof defaults & { data?: unknown }) = response || config;
  // HTTP response maps and nested defaults reach from without prior conversion.
  // from normalizes object values too, beyond its flat record declaration.
  const headers = AxiosHeaders.from(context.headers as Body['headers']);
  let data = context.data;

  utils.forEach(fns, function transform(fn) {
    // A single function or a dense transform list supplies a callable at each index.
    data = fn!.call(config, data, headers.normalize(), response ? response.status : undefined);
  });

  headers.normalize();

  return data;
}
