'use strict';

/**
 * Create a bound version of a function with a specified `this` context
 *
 * @param {Function} fn - The function to bind
 * @param {*} thisArg - The value to be passed as the `this` parameter
 * @returns {Function} A new function that will call the original function with the specified `this` context
 */
export default function bind<T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T
): (...args: A) => R {
  return function wrap() {
    // The wrapper forwards its exact argument tuple, preserving the arguments object.
    return fn.apply(thisArg, arguments as IArguments & A);
  };
}
