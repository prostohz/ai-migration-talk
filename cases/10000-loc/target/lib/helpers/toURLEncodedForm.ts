'use strict';

import utils from '../utils.js';
import toFormData from './toFormData.js';
import platform from '../platform/index.js';

type Target = InstanceType<typeof platform.classes.URLSearchParams>;
type Args<S extends object> = Parameters<typeof toFormData<S, never>>;
type Options<S extends object> = NonNullable<Args<S>[2]>;
type Visitor<S extends object> = NonNullable<Options<S>['visitor']>;

type Settings<S extends object> = Pick<
  Options<S>,
  'dots' | 'indexes' | 'metaTokens' | 'maxDepth' | 'Blob'
> & {
  visitor?: (this: Target, ...args: Parameters<Visitor<S>>) => boolean;
};

export default function toURLEncodedForm<S extends object>(
  // S supplies all required keys. Check their values without recursively
  // checking an already checked generic input a second time.
  data: S & Partial<Args<S>[0]>,
  options?: Settings<S> | null
): Target;
export default function toURLEncodedForm<S extends object>(
  data: S & Args<S>[0],
  options?: NoInfer<Settings<S>> | null
): Target {
  return toFormData<S, Target>(data, new platform.classes.URLSearchParams(), {
    visitor: function (value, key, path, helpers) {
      if (platform.isNode && utils.isBuffer(value)) {
        // @types/node/url and lib.dom declare a string name. Node 22.17 converts
        // array indices itself: new URLSearchParams().append(0, 'x') stores '0'.
        // Pass the visitor key unchanged so conversion still happens in append.
        // utils.isBuffer is the platform's Buffer test, typed as unknown.
        this.append(key as Parameters<Target['append']>[0], (value as Buffer).toString('base64'));
        return false;
      }

      // Forward the visitor's four arguments unchanged, including the root path.
      return helpers.defaultVisitor.apply(this, arguments as IArguments & Parameters<Visitor<S>>);
    },
    ...options,
  });
}
