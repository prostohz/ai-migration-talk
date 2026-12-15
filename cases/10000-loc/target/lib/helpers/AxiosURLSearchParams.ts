'use strict';

import toFormData from './toFormData.js';

/**
 * It encodes a string by replacing all characters that are not in the unreserved set with
 * their percent-encoded equivalents
 */
function encode(str: unknown) {
  const charMap: Record<string, string> = {
    '!': '%21',
    "'": '%27',
    '(': '%28',
    ')': '%29',
    '~': '%7E',
    '%20': '+',
  };
  // Leave ToString (including Symbol errors) to the native encoder.
  return encodeURIComponent(str as string).replace(/[!'()~]|%20/g, function replacer(match) {
    return charMap[match];
  });
}

type Input<S extends object> = Parameters<typeof toFormData<S>>[0];
type Options<S extends object> = Parameters<typeof toFormData<S, AxiosURLSearchParams>>[2];

interface AxiosURLSearchParams<S extends object = object> {
  append: (name: string | number, value: unknown) => void;
  toString: (
    encoder?: (this: AxiosURLSearchParams, value: unknown, defaultEncode: typeof encode) => string
  ) => string;
}
interface State extends AxiosURLSearchParams {
  _pairs: [string | number, unknown][];
}
type Constructor = {
  readonly prototype: AxiosURLSearchParams;
  new <S extends object = object>(
    params?: (S & Input<S>) | null,
    options?: Options<S>
  ): AxiosURLSearchParams<S>;
};

// Preserve the function constructor and enumerable prototype methods.
// TS does not infer a construct signature from the explicit instance parameter.
const AxiosURLSearchParams = function AxiosURLSearchParams<S extends object>(
  this: State,
  params?: (S & Input<S>) | null,
  options?: Options<S>
) {
  this._pairs = [];

  params && toFormData<S, AxiosURLSearchParams>(params, this, options);
} as unknown as Constructor;

const prototype = AxiosURLSearchParams.prototype;

prototype.append = function append(this: State, name, value) {
  this._pairs.push([name, value]);
};

prototype.toString = function toString(this: State, encoder) {
  const _encode = encoder ? (value: unknown) => encoder.call(this, value, encode) : encode;

  return this._pairs
    .map(function each(pair) {
      return _encode(pair[0]) + '=' + _encode(pair[1]);
    }, '')
    .join('&');
};

export default AxiosURLSearchParams;
