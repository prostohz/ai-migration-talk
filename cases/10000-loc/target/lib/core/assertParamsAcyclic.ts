'use strict';

import utils from '../utils.js';
import AxiosError from './AxiosError.js';

// Plain objects and arrays support own-key reads with unknown values.
function isPlainObject(value: unknown): value is object {
  return utils.isPlainObject(value);
}

export default function assertParamsAcyclic(params: unknown): void {
  const pending: { value: unknown; done?: boolean }[] = [{ value: params }];
  const active = new WeakSet<object>();
  const visited = new WeakSet<object>();

  while (pending.length) {
    // The loop condition guarantees a pending entry.
    const { value, done } = pending.pop()!;
    if (!isPlainObject(value) && !utils.isArray(value)) continue;
    if (done) {
      active.delete(value);
      continue;
    }
    if (active.has(value)) {
      throw new AxiosError(
        'Circular reference detected in params',
        AxiosError.ERR_BAD_OPTION_VALUE
      );
    }
    if (visited.has(value)) continue;
    visited.add(value);
    active.add(value);
    pending.push({ value, done: true });

    const keys: (string | symbol)[] = Object.keys(value);
    if (Object.getOwnPropertySymbols && Object.getOwnPropertyDescriptor) {
      Object.getOwnPropertySymbols(value).forEach((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor && descriptor.enumerable) keys.push(key);
      });
    }
    // Shallow array elements retain fields filtered during plain-object merges.
    // Inspect reserved data properties without evaluating their accessors.
    keys.forEach((key) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor && utils.hasOwnProp(descriptor, 'value')) {
          pending.push({ value: descriptor.value });
        }
      } else {
        pending.push({ value: (value as Record<PropertyKey, unknown>)[key] });
      }
    });
  }
}
