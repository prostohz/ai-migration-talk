'use strict';

import AxiosError from './AxiosError.js';

type ResponseLike = {
  status?: number;
  config: object & { validateStatus?: ((this: void, status: number) => boolean) | null };
  request?: unknown;
  data?: unknown;
  headers?: object;
  statusText?: string;
};

/**
 * Resolve or reject a Promise based on response status.
 *
 * @param {Function} resolve A function that resolves the promise.
 * @param {Function} reject A function that rejects the promise.
 * @param {object} response The response.
 */
export default function settle<R extends ResponseLike>(
  resolve: (this: void, value: NoInfer<R>) => void,
  reject: (this: void, error: AxiosError) => void,
  response: R
): void {
  const validateStatus = response.config.validateStatus;
  if (!response.status || !validateStatus || validateStatus(response.status)) {
    resolve(response);
  } else {
    reject(
      new AxiosError(
        'Request failed with status code ' + response.status,
        response.status >= 400 && response.status < 500
          ? AxiosError.ERR_BAD_REQUEST
          : AxiosError.ERR_BAD_RESPONSE,
        response.config,
        response.request,
        response
      )
    );
  }
}
