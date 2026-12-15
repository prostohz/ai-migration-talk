'use strict';

type BigIntView = BigInt64Array | BigUint64Array;
type BufferInput =
  | ArrayBuffer
  | Exclude<NodeJS.TypedArray, BigIntView>
  | (BigIntView & { readonly length: 0 });

export default {
  isBufferAvailable() {
    return typeof Buffer !== 'undefined';
  },

  from(value: BufferInput): Buffer<ArrayBuffer> {
    // @types/node splits ArrayBuffer and ArrayLike<number> into separate overloads.
    // Node also copies empty BigInt views without converting any elements.
    // Both overloads return an ArrayBuffer-backed Buffer for these inputs.
    return (Buffer.from as (input: BufferInput) => ReturnType<typeof Buffer.from>)(value);
  }
};
