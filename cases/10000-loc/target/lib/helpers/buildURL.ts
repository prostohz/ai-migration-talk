'use strict';

import utils from '../utils.js';
import AxiosURLSearchParams from './AxiosURLSearchParams.js';

/**
 * It replaces URL-encoded forms of `:`, `$`, `,`, and spaces with
 * their plain counterparts (`:`, `$`, `,`, `+`).
 */
export function encode(val: unknown) {
  // Leave ToString (including Symbol errors) to the native encoder.
  return encodeURIComponent(val as string)
    .replace(/%3A/gi, ':')
    .replace(/%24/g, '$')
    .replace(/%2C/gi, ',')
    .replace(/%20/g, '+');
}

/**
 * Build a URL by appending params to the end
 */
type Input<P extends object> = ConstructorParameters<typeof AxiosURLSearchParams<P>>[0];
type Options<P extends object> = NonNullable<
  ConstructorParameters<typeof AxiosURLSearchParams<P>>[1]
> & {
  encode?: Parameters<AxiosURLSearchParams['toString']>[0];
  serialize?: Serializer<P>;
};
type Serializer<P extends object> = (this: void, params: P, options: Options<P>) => string;
type Custom<P extends object> = Serializer<P> | (Options<P> & { serialize: Serializer<P> });
type Config<P extends object> = Options<P> | Serializer<P> | null | undefined;
type CheckSerializer<P extends object, O> =
  Extract<O, (...args: never[]) => unknown> extends Serializer<P> ? [] : never;

export default function buildURL<P extends object, O extends Custom<P>>(
  url: string | undefined,
  params: P,
  options: O,
  ...check: CheckSerializer<P, O>
): string;
export default function buildURL<P extends object, O extends Config<P>>(
  url: string | undefined,
  params: P & Input<P>,
  options?: O,
  ...check: CheckSerializer<P, O>
): string;
export default function buildURL<P extends object, O extends Config<P>>(
  url: string,
  params?: (P & Input<P>) | null,
  options?: O,
  ...check: CheckSerializer<P, O>
): string;
export default function buildURL<P extends object, O extends Config<P>>(
  url: string | undefined,
  params?: (P & Input<P>) | null,
  options?: O,
  ...check: CheckSerializer<P, O>
): string | undefined;
export default function buildURL<P extends object>(
  url: string | undefined,
  params?: (P & Input<P>) | null,
  options?: Config<P>
): string | undefined {
  if (!params) {
    return url;
  }
  url = url || '';

  const _options: Options<P> | null | undefined = utils.isFunction(options)
    ? {
        serialize: options,
      }
    : options;

  // Read serializer options pollution-safely: own properties and methods on a
  // class/template prototype are honored, but values injected onto a polluted
  // Object.prototype are ignored.
  // Safe lookup preserves the declared option type or returns undefined.
  const _encode = (utils.getSafeProp(_options, 'encode') as Options<P>['encode']) || encode;
  const serializeFn = utils.getSafeProp(_options, 'serialize') as Options<P>['serialize'];

  let serializedParams: string;

  if (serializeFn) {
    // A serializer was read from this very options object.
    serializedParams = serializeFn(params, _options!);
  } else {
    serializedParams = utils.isURLSearchParams(params)
      ? params.toString()
      : new AxiosURLSearchParams<P>(params, _options).toString(_encode);
  }

  if (serializedParams) {
    const hashmarkIndex = url.indexOf('#');

    if (hashmarkIndex !== -1) {
      url = url.slice(0, hashmarkIndex);
    }
    url += (url.indexOf('?') === -1 ? '?' : '&') + serializedParams;
  }

  return url;
}
