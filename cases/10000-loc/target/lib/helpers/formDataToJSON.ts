'use strict';

import utils from '../utils.js';
import AxiosError from '../core/AxiosError.js';
import { DEFAULT_FORM_DATA_MAX_DEPTH } from './toFormData.js';

type Fields = Record<string, unknown> & Partial<Record<keyof Object, unknown>>;

const MAX_DEPTH = DEFAULT_FORM_DATA_MAX_DEPTH;

function throwIfDepthExceeded(index: number) {
  if (index > MAX_DEPTH) {
    throw new AxiosError(
      'FormData field is too deeply nested (' + index + ' levels). Max depth: ' + MAX_DEPTH,
      AxiosError.ERR_FORM_DATA_DEPTH_EXCEEDED
    );
  }
}

/**
 * It takes a string like `foo[x][y][z]` and returns an array like `['foo', 'x', 'y', 'z']
 */
function parsePropPath(name: string) {
  // foo[x][y][z] -> ['foo', 'x', 'y', 'z']
  // foo.x.y.z    -> ['foo', 'x', 'y', 'z']
  // A path is split on `.` and on `[...]` groups. A segment — whether written
  // in dot notation or captured inside brackets — may contain any character
  // except `.`, `[` and `]`, so a key like `user-name` or `user name` is kept
  // literal instead of being split (#5402). `.`, `[` and `]` keep their existing
  // meaning, e.g. `foo[bar.baz]` -> ['foo', 'bar', 'baz'] and `[]` is an array push.
  // Excluding `[` from the bracket group also makes the match fail fast at the
  // next `[`, so a malformed name cannot rescan to the end of the string from
  // every unmatched `[` — parsing stays linear in the length of the name.
  const path: string[] = [];
  const pattern = /[^.[\]]+|\[([^.[\]]*)]/g;
  let match;

  while ((match = pattern.exec(name)) !== null) {
    throwIfDepthExceeded(path.length);
    path.push(match[0] === '[]' ? '' : match[1] || match[0]);
  }

  return path;
}

/**
 * Convert an array to an object.
 */
function arrayToObject(arr: unknown[]) {
  const obj: Fields = {};
  const keys = Object.keys(arr);
  let i;
  const len = keys.length;
  let key;
  for (i = 0; i < len; i++) {
    key = keys[i];
    // Object.keys also includes non-index properties on sparse arrays.
    obj[key] = (arr as unknown as Fields)[key];
  }
  return obj;
}

function normalizeArray(value: unknown): unknown {
  if (!utils.isArray(value)) return value;

  const keys = Object.keys(value);
  return keys.length !== value.length || keys.some((key, index) => key !== String(index))
    ? arrayToObject(value)
    : value;
}

function normalizeArrays(obj: Fields) {
  const pending = [obj];
  while (pending.length) {
    // The loop condition guarantees an item.
    const target = pending.pop()!;
    Object.keys(target).forEach((key) => {
      const value = (target[key] = normalizeArray(target[key]));
      if (utils.isArray(value) || utils.isPlainObject(value)) {
        // Arrays and plain objects are traversed by own string key.
        pending.push(value as Fields);
      }
    });
  }
  return obj;
}

/**
 * It takes a FormData object and returns a JavaScript object
 */
function formDataToJSON(formData: unknown): Fields | null {
  function buildPath(
    path: string[],
    value: FormDataEntryValue,
    target: Fields,
    index: number
  ): boolean {
    throwIfDepthExceeded(index);

    const token = path[index++];

    if (token === '__proto__') return true;

    const isNumericKey = Number.isFinite(+token);
    const isLast = index >= path.length;
    const name = !token && utils.isArray(target) ? target.length : token;

    if (isLast) {
      if (utils.hasOwnProp(target, name)) {
        target[name] = normalizeArray(target[name]);
        target[name] = utils.isArray(target[name])
          ? target[name].concat(value)
          : [target[name], value];
      } else {
        target[name] = value;
      }

      return !isNumericKey;
    }

    if (!utils.hasOwnProp(target, name) || !utils.isObject(target[name])) {
      target[name] = [];
    }

    // The preceding branch creates an array unless the field already holds an object.
    const result = buildPath(path, value, target[name] as Fields, index);

    if (result && utils.isArray(target[name])) {
      target[name] = arrayToObject(target[name]);
    }

    return !isNumericKey;
  }

  // isFormData also accepts Node form-data. Only standard forms expose entries.
  const form = formData as FormData;
  if (utils.isFormData(formData) && utils.isFunction(form.entries)) {
    const obj: Fields = {};

    utils.forEachEntry(form, (name, value) => {
      buildPath(parsePropPath(name), value, obj, 0);
    });

    return normalizeArrays(obj);
  }

  return null;
}

export default formDataToJSON;
