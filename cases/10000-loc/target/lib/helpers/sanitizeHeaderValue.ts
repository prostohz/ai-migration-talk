'use strict';

import utils from '../utils.js';

type HeaderValue = string | string[];
type HeaderObject = Record<string, HeaderValue | undefined> & {
  [K in keyof Object]?: HeaderValue;
};
type Sanitize = {
  (value: string): string;
  (value: string[]): string[];
  (value: HeaderValue): HeaderValue;
};

function trimSPorHTAB(str: string) {
  let start = 0;
  let end = str.length;

  while (start < end) {
    const code = str.charCodeAt(start);

    if (code !== 0x09 && code !== 0x20) {
      break;
    }

    start += 1;
  }

  while (end > start) {
    const code = str.charCodeAt(end - 1);

    if (code !== 0x09 && code !== 0x20) {
      break;
    }

    end -= 1;
  }

  return start === 0 && end === str.length ? str : str.slice(start, end);
}

// The control-code ranges are intentional: header sanitization strips C0/DEL bytes.
// eslint-disable-next-line no-control-regex
const INVALID_UNICODE_HEADER_VALUE_CHARS = new RegExp('[\\u0000-\\u0008\\u000a-\\u001f\\u007f]+', 'g');
// eslint-disable-next-line no-control-regex
const INVALID_BYTE_STRING_HEADER_VALUE_CHARS = new RegExp('[^\\u0009\\u0020-\\u007e\\u0080-\\u00ff]+', 'g');

function sanitizeValue(value: string, invalidChars: RegExp): string;
function sanitizeValue(value: HeaderValue | undefined, invalidChars: RegExp): HeaderValue;
function sanitizeValue(value: HeaderValue | undefined, invalidChars: RegExp): HeaderValue {
  if (utils.isArray(value)) {
    return value.map((item) => sanitizeValue(item, invalidChars));
  }

  return trimSPorHTAB(String(value).replace(invalidChars, ''));
}

// map preserves the array shape and the scalar branch always returns a string.
export const sanitizeHeaderValue = ((value: HeaderValue) =>
  sanitizeValue(value, INVALID_UNICODE_HEADER_VALUE_CHARS)) as Sanitize;

export const sanitizeByteStringHeaderValue = ((value: HeaderValue | undefined) =>
  sanitizeValue(value, INVALID_BYTE_STRING_HEADER_VALUE_CHARS)) as Sanitize &
  ((value: HeaderValue | undefined) => HeaderValue);

export function toByteStringHeaderObject(headers: {
  toJSON(): Record<string, HeaderValue | undefined>;
}): HeaderObject {
  const byteStringHeaders: HeaderObject = Object.create(null);

  utils.forEach(headers.toJSON(), (value, header) => {
    byteStringHeaders[header] = sanitizeByteStringHeaderValue(value);
  });

  return byteStringHeaders;
}
