type Chunk = Uint8Array | ArrayBuffer;

type BlobInput =
  | { stream(): AsyncIterable<Chunk> }
  | { stream?: never; arrayBuffer(): Promise<ArrayBuffer> }
  | {
      stream?: never;
      arrayBuffer?: never;
      [Symbol.asyncIterator](): AsyncIterableIterator<Chunk>;
    }
  | (Chunk & {
      stream?: never;
      arrayBuffer?: never;
      [Symbol.asyncIterator]?: never;
    });

const asyncIterator: typeof Symbol.asyncIterator = Symbol.asyncIterator;

const readBlob = async function* (blob: BlobInput): AsyncGenerator<Chunk, void, unknown> {
  if (blob.stream) {
    yield* blob.stream();
  } else if (blob.arrayBuffer) {
    yield await blob.arrayBuffer();
  } else if (blob[asyncIterator]) {
    yield* blob[asyncIterator]();
  } else {
    yield blob;
  }
};

export default readBlob;
