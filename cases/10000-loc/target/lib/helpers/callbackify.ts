import utils from '../utils.js';

type Family = 4 | 6;
type Entry = { address: string; family?: Family };
type Address = string | Entry;
type Tuple = [Entry | Entry[], Family?];
type Result = Address | Tuple;
type AsyncLookup = (this: void, hostname: string, options: object) => Promise<Result>;
type Lookup =
  | AsyncLookup
  | ((
      this: void,
      hostname: string,
      options: object,
      cb: (this: void, error: Error | null, address: Address | Address[], family?: Family) => void
    ) => void | undefined);
type Callback = (
  this: void,
  error: unknown,
  address?: Address | Address[],
  family?: Family
) => void;

type Run = (this: void, hostname: string, options: object, cb: Callback) => void;
type Dispatch = (this: void, error: unknown, ...args: [] | Tuple | [Address]) => void;

const callbackify = (
  fn: Lookup,
  reducer: (this: void, value: Result) => Tuple | [Address]
): Run => {
  return utils.isAsyncFn(fn)
    ? function (this: void, ...input: Parameters<Run>) {
        // The last argument is always the callback, leaving exactly the lookup arguments.
        const args: [string, object, Callback?] = input;
        const cb: Dispatch = args.pop() as Callback;
        // isAsyncFn selects the promise-based lookup.
        (fn as AsyncLookup).apply(this, args as Parameters<AsyncLookup>).then((value) => {
          try {
            // The fallback is unreachable for typed calls: the required reducer
            // always unpacks tuples before they reach the callback. Keep the
            // original raw value for JS callers that omit the reducer.
            reducer ? cb(null, ...reducer(value)) : cb(null, value as Address);
          } catch (err) {
            cb(err);
          }
        }, cb);
      }
    : fn;
};

export default callbackify;
