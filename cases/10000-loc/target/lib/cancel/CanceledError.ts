'use strict';

import AxiosError from '../core/AxiosError.js';

class CanceledError extends AxiosError {
  declare readonly name: 'CanceledError';
  declare readonly __CANCEL__: true;

  /**
   * A `CanceledError` is an object that is thrown when an operation is canceled.
   *
   * @param {unknown=} message The message.
   * @param {Object=} config The config.
   * @param {Object=} request The request.
   *
   * @returns {CanceledError} The created error.
   */
  constructor(message?: unknown, config?: object, request?: unknown) {
    super(message == null ? 'canceled' : message, AxiosError.ERR_CANCELED, config, request);
    this.name = 'CanceledError';
    this.__CANCEL__ = true;
  }
}

export default CanceledError;
