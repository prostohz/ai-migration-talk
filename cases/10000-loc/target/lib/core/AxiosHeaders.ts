'use strict';

import utils from '../utils.js';
import parseHeaders from '../helpers/parseHeaders.js';
import { sanitizeHeaderValue } from '../helpers/sanitizeHeaderValue.js';

type Input =
  string | number | boolean | null | undefined | readonly (string | number)[] | AxiosHeaders;
type Value = string | string[] | false | null | undefined;
type HeaderRecord = Record<string, Input> & { [Symbol.iterator]?: never };
type Source =
  | AxiosHeaders
  | HeaderRecord
  | ReadonlyMap<string, string | string[]>
  | Iterable<readonly [string, string | number], unknown, unknown>
  | string
  | null
  | undefined;
type Parser<T> = (this: AxiosHeaders, value: Value, name: string) => T;
type Matcher = string | RegExp | Parser<boolean>;
type Dictionary<T> = Record<string, T | undefined> & Partial<Record<keyof Object | '__proto__', T>>;
type Getter = {
  (parser?: false): Value;
  (parser: true): Dictionary<string> | undefined;
  (parser: RegExp): RegExpExecArray | null | undefined;
  <T>(parser: Parser<T>): T | undefined;
};
type Field =
  'ContentType' | 'ContentLength' | 'Accept' | 'AcceptEncoding' | 'UserAgent' | 'Authorization';
type Accessors = Record<`get${Field}`, Getter> &
  Record<`has${Field}`, (matcher?: Matcher) => boolean> &
  Record<`set${Field}`, (value: Input, rewrite?: boolean) => AxiosHeaders>;
type Shadowable = Readonly<Record<Exclude<keyof Object, 'constructor' | 'toString'>, unknown>>;

// Only own enumerable keys are storage slots. Methods live on the prototype.
// The public index stays readonly because set and normalize maintain Value.
type Slots = Record<string, Value>;
type Pairs = Extract<Source, Iterable<unknown>>;
type ExecInput = Parameters<RegExp['exec']>[0];
type Forwarder = (name: string, first: unknown, second: unknown, third: unknown) => unknown;

const $internals = Symbol('internals');

function normalizeHeader(header: string) {
  return header && String(header).trim().toLowerCase();
}

function normalizeValue(value: string | number): string;
function normalizeValue(value: Input): Value;
function normalizeValue(value: Input): Value {
  if (value === false || value == null) {
    return value;
  }

  // Input arrays contain only strings and numbers, both normalized to strings.
  return utils.isArray(value)
    ? (value as readonly (string | number)[]).map<string>(normalizeValue)
    : sanitizeHeaderValue(String(value));
}

function parseTokens(str: Value) {
  const tokens: Dictionary<string> = Object.create(null);
  const tokensRE = /([^\s,;=]+)\s*(?:=\s*([^,;]+))?/g;
  let match: RegExpExecArray | null;

  // RegExp.exec performs ToString internally, including for absent and array values.
  while ((match = tokensRE.exec(str as ExecInput))) {
    tokens[match[1]] = match[2];
  }

  return tokens;
}

const parameterNameRE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function trimOWS(value: string) {
  let start = 0;
  let end = value.length;

  while (start < end) {
    const code = value.charCodeAt(start);

    if (code !== 0x09 && code !== 0x20) {
      break;
    }

    start += 1;
  }

  while (end > start) {
    const code = value.charCodeAt(end - 1);

    if (code !== 0x09 && code !== 0x20) {
      break;
    }

    end -= 1;
  }

  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function decodeQuotedString(value: string) {
  const last = value.length - 1;

  if (last < 1 || value.charCodeAt(0) !== 0x22 || value.charCodeAt(last) !== 0x22) {
    return value;
  }

  let decoded = '';

  for (let i = 1; i < last; i++) {
    const code = value.charCodeAt(i);

    if (code === 0x22) {
      return value;
    }

    if (code === 0x5c) {
      i += 1;

      if (i >= last) {
        return value;
      }
    }

    decoded += value[i];
  }

  return decoded;
}

function parseParameters(value: Value) {
  const parameters: Dictionary<string> = Object.create(null);
  const str = String(value);
  let start = 0;
  let quoted = false;
  let escaped = false;

  function parseParameter(end: number) {
    const part = trimOWS(str.slice(start, end));
    const equals = part.indexOf('=');

    if (equals < 1) {
      return;
    }

    const name = trimOWS(part.slice(0, equals));

    if (!parameterNameRE.test(name)) {
      return;
    }

    const normalizedName = name.toLowerCase();

    if (
      normalizedName === '__proto__' ||
      normalizedName === 'constructor' ||
      normalizedName === 'prototype'
    ) {
      return;
    }

    const parameterValue = trimOWS(part.slice(equals + 1));
    parameters[normalizedName] = decodeQuotedString(parameterValue);
  }

  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);

    if (quoted) {
      if (escaped) {
        escaped = false;
      } else if (code === 0x5c) {
        escaped = true;
      } else if (code === 0x22) {
        quoted = false;
      }
    } else if (code === 0x22) {
      quoted = true;
    } else if (code === 0x2c || code === 0x3b) {
      parseParameter(i);
      start = i + 1;
    }
  }

  parseParameter(str.length);

  return parameters;
}

const isValidHeaderName = (str: string) => /^[-_a-zA-Z0-9^`|~,!#$%&'*+.]+$/.test(str.trim());

// `__proto__` is a valid field name, and the one name the uppercase mapping at
// the bottom of this file cannot reach: it is inherited from Object.prototype
// instead of being declared on AxiosHeaders.prototype, so `self.__proto__ = v`
// runs the inherited setter. That silently discards the header, and an array
// value replaces the instance prototype, taking every method with it.
// Store it under the same kind of case variant that mapping uses for `set` and
// `constructor`. Header lookup is caseless, so it reads back under either
// spelling, and no own `__proto__` slot is ever created for a later
// `Object.assign` to copy onto a plain object through the same setter.
const PROTO_HEADER_SLOT = '__Proto__';

const headerSlot = (name: string) => (name === '__proto__' ? PROTO_HEADER_SLOT : name);

function matchHeaderValue(
  context: AxiosHeaders,
  value: Value,
  header: string,
  filter: Matcher,
  isHeaderNameFilter?: boolean
) {
  if (utils.isFunction(filter)) {
    return filter.call(context, value, header);
  }

  if (isHeaderNameFilter) {
    value = header;
  }

  if (!utils.isString(value)) return;

  if (utils.isString(filter)) {
    return value.indexOf(filter) !== -1;
  }

  if (utils.isRegExp(filter)) {
    return filter.test(value);
  }
}

function formatHeader(header: string) {
  return header
    .trim()
    .toLowerCase()
    .replace(/([a-z\d])(\w*)/g, (w, char: string, str: string) => {
      return char.toUpperCase() + str;
    });
}

function buildAccessors(obj: AxiosHeaders, header: string) {
  const accessorName = utils.toCamelCase(' ' + header);

  (['get', 'set', 'has'] as const).forEach((methodName) => {
    const descriptor: PropertyDescriptor & { __proto__: null } = {
      // Null-proto descriptor so a polluted Object.prototype.get cannot turn
      // this data descriptor into an accessor descriptor on the way in.
      __proto__: null,
      // Each generated method forwards its own arguments to the matching operation.
      value: function (
        this: Record<typeof methodName, Forwarder>,
        arg1: unknown,
        arg2: unknown,
        arg3: unknown
      ) {
        return this[methodName].call(this, header, arg1, arg2, arg3);
      },
      configurable: true,
    };
    Object.defineProperty(obj, methodName + accessorName, descriptor);
  });
}

interface AxiosHeaders extends Accessors, Shadowable {}
class AxiosHeaders {
  readonly [key: string]: unknown;
  declare readonly ['constructor']: typeof AxiosHeaders;

  constructor(headers?: Source) {
    headers && this.set(headers);
  }

  set(name: string, value?: Input, rewrite?: boolean): this;
  set(headers: Source, rewrite?: boolean): this;
  set(header: Source, valueOrRewrite?: Input, rewrite?: boolean) {
    const self = this as Slots;

    function setHeader(_value: Input, _header: string, _rewrite?: Input) {
      const lHeader = normalizeHeader(_header);

      if (!lHeader) {
        return;
      }

      const key = utils.findKey(self, lHeader);

      if (
        !key ||
        self[key] === undefined ||
        _rewrite === true ||
        (_rewrite === undefined && self[key] !== false)
      ) {
        self[headerSlot(key || _header)] = normalizeValue(_value);
      }
    }

    const setHeaders = (headers: Record<string, Input>, _rewrite?: Input) =>
      utils.forEach(headers, (_value, _header) => setHeader(_value, _header, _rewrite));

    if (utils.isPlainObject(header) || header instanceof this.constructor) {
      // Plain header records and AxiosHeaders enumerate only header inputs.
      setHeaders(header as Record<string, Input>, valueOrRewrite);
    } else if (utils.isString(header) && (header = header.trim()) && !isValidHeaderName(header)) {
      setHeaders(parseHeaders(header), valueOrRewrite);
    } else if (utils.isObject(header) && utils.isSafeIterable(header)) {
      const obj: Record<string, string | number | (string | number)[]> = Object.create(null);
      let dest: (typeof obj)[string], key: string;
      // isSafeIterable selects the pair sources. Map keys are unique, so
      // only scalar-valued pair iterables can enter the duplicate branch.
      for (const entry of header as Pairs) {
        if (!utils.isArray(entry)) {
          throw new TypeError('Object iterator must return a key-value pair');
        }

        key = entry[0];

        if (utils.hasOwnProp(obj, key)) {
          dest = obj[key];
          obj[key] = utils.isArray(dest)
            ? [...dest, entry[1] as string | number]
            : [dest, entry[1] as string | number];
        } else {
          obj[key] = entry[1];
        }
      }

      setHeaders(obj, valueOrRewrite);
    } else {
      // After records and iterables the only non-null source is a name.
      header != null && setHeader(valueOrRewrite, header as string, rewrite);
    }

    return this;
  }

  get(name: string, parser?: false): Value;
  get(name: string, parser: true): Dictionary<string> | undefined;
  get(name: string, parser: RegExp): RegExpExecArray | null | undefined;
  get<T>(name: string, parser: Parser<T>): T | undefined;
  get(header: string, parser?: boolean | Parser<unknown> | RegExp): unknown {
    header = normalizeHeader(header);

    if (header) {
      const key = utils.findKey(this, header);

      if (key) {
        const value = (this as Slots)[key];

        if (!parser) {
          return value;
        }

        if (parser === true) {
          return parseTokens(value);
        }

        if (utils.isFunction(parser)) {
          return parser.call(this, value, key);
        }

        if (utils.isRegExp(parser)) {
          // Forward unchanged for the native ToString operation.
          return parser.exec(value as ExecInput);
        }

        throw new TypeError('parser must be boolean|regexp|function');
      }
    }
  }

  has(header: string, matcher?: Matcher) {
    header = normalizeHeader(header);

    if (header) {
      const key = utils.findKey(this, header);

      return !!(
        key &&
        this[key] !== undefined &&
        (!matcher || matchHeaderValue(this, (this as Slots)[key], key, matcher))
      );
    }

    return false;
  }

  delete(header: string | string[], matcher?: Matcher) {
    const self = this;
    const slots = this as Slots;
    let deleted = false;

    function deleteHeader(_header: string) {
      _header = normalizeHeader(_header);

      if (_header) {
        const key = utils.findKey(self, _header);

        if (key && (!matcher || matchHeaderValue(self, slots[key], key, matcher))) {
          delete slots[key];

          deleted = true;
        }
      }
    }

    if (utils.isArray(header)) {
      header.forEach(deleteHeader);
    } else {
      deleteHeader(header);
    }

    return deleted;
  }

  clear(matcher?: Matcher) {
    const slots = this as Slots;
    const keys = Object.keys(this);
    let i = keys.length;
    let deleted = false;

    while (i--) {
      const key = keys[i];
      if (!matcher || matchHeaderValue(this, slots[key], key, matcher, true)) {
        delete slots[key];
        deleted = true;
      }
    }

    return deleted;
  }

  normalize(format?: boolean) {
    const self = this as Slots;
    const headers: Record<string, boolean> = Object.create(null);

    utils.forEach(self, (value, header) => {
      const key = utils.findKey(headers, header);

      if (key) {
        self[key] = normalizeValue(value);
        delete self[header];
        return;
      }

      const normalized = headerSlot(format ? formatHeader(header) : String(header).trim());

      if (normalized !== header) {
        delete self[header];
      }

      self[normalized] = normalizeValue(value);

      headers[normalized] = true;
    });

    return this;
  }

  concat(...targets: Source[]): AxiosHeaders {
    return this.constructor.concat(this, ...targets);
  }

  toJSON(asStrings: true): Dictionary<string>;
  toJSON(asStrings?: boolean): Dictionary<string | string[]>;
  toJSON(asStrings?: boolean) {
    const obj: Dictionary<string | string[]> = Object.create(null);

    utils.forEach(this as Slots, (value, header) => {
      value != null &&
        value !== false &&
        (obj[header] = asStrings && utils.isArray(value) ? value.join(', ') : value);
    });

    return obj;
  }

  [Symbol.iterator](): IterableIterator<[string, string | string[]], unknown, unknown> {
    // toJSON omits undefined slots, so every enumerated value is present.
    return Object.entries(this.toJSON() as Record<string, string | string[]>)[Symbol.iterator]();
  }

  toString() {
    return Object.entries(this.toJSON())
      .map(([header, value]) => header + ': ' + value)
      .join('\n');
  }

  getSetCookie() {
    const value = this.get('set-cookie');
    // Input arrays contain only strings and numbers, both normalized to strings.
    return utils.isArray(value) ? value : value == null || value === false ? [] : [value];
  }

  get [Symbol.toStringTag](): 'AxiosHeaders' {
    return 'AxiosHeaders';
  }

  static from(thing?: Source | false): AxiosHeaders {
    // The constructor skips all falsy sources, including the XHR false sentinel.
    return thing instanceof this ? thing : new this(thing as Source);
  }

  static parseParameters(value: Value) {
    return parseParameters(value);
  }

  static concat(first?: Source, ...targets: Source[]): AxiosHeaders {
    const computed = new this(first);

    targets.forEach((target) => computed.set(target));

    return computed;
  }

  static accessor(header: string | string[]) {
    // Both assignments initialize the same constructor-local symbol in the original JS.
    type Internals = { accessors: Record<string, boolean> };
    const target = this as typeof AxiosHeaders & { [$internals]?: Internals };
    const internals: Internals = (target[$internals] = target[$internals] = {
      accessors: {},
    });

    const accessors = internals.accessors;
    const prototype = this.prototype;

    function defineAccessor(_header: string) {
      const lHeader = normalizeHeader(_header);

      if (!accessors[lHeader]) {
        buildAccessors(prototype, _header);
        accessors[lHeader] = true;
      }
    }

    utils.isArray(header) ? header.forEach(defineAccessor) : defineAccessor(header);

    return this;
  }
}

AxiosHeaders.accessor([
  'Content-Type',
  'Content-Length',
  'Accept',
  'Accept-Encoding',
  'User-Agent',
  'Authorization',
]);

// reserved names hotfix
utils.reduceDescriptors(AxiosHeaders.prototype, ({ value }, key) => {
  let mapped = key[0].toUpperCase() + key.slice(1); // map `set` => `Set`
  return {
    get: () => value,
    set(headerValue) {
      this[mapped] = headerValue;
    },
  };
});

utils.freezeMethods(AxiosHeaders);

export default AxiosHeaders;
