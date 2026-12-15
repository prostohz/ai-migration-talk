'use strict';

export default function isCancel(value: unknown): boolean {
  // The marker is optional on every truthy value, including boxed primitives.
  return !!(value && (value as { __CANCEL__?: unknown }).__CANCEL__);
}
