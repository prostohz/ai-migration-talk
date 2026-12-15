type ByteIterable = AsyncIterable<Uint8Array, unknown, unknown>;
type ByteStream = ByteIterable | {
  [Symbol.asyncIterator]?: undefined;
  getReader(): Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'>;
};

export const streamChunk = function* (
  chunk: Uint8Array,
  chunkSize: number
): Generator<Uint8Array, void, unknown> {
  let len = chunk.byteLength;

  if (!chunkSize || len < chunkSize) {
    yield chunk;
    return;
  }

  let pos = 0;
  let end: number;

  while (pos < len) {
    end = pos + chunkSize;
    yield chunk.slice(pos, end);
    pos = end;
  }
};

export const readBytes = async function* (
  iterable: ByteStream,
  chunkSize: number
): AsyncGenerator<Uint8Array, void, unknown> {
  for await (const chunk of readStream(iterable)) {
    yield* streamChunk(chunk, chunkSize);
  }
};

function hasAsyncIterator(stream: ByteStream): stream is ByteIterable {
  return !!stream[Symbol.asyncIterator];
}

const readStream = async function* (stream: ByteStream): AsyncGenerator<Uint8Array, void, unknown> {
  if (hasAsyncIterator(stream)) {
    yield* stream;
    return;
  }

  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      yield value;
    }
  } finally {
    await reader.cancel();
  }
};

export const trackStream = (
  stream: ByteStream,
  chunkSize: number,
  onProgress: ((this: void, loadedBytes: number) => void) | undefined,
  onFinish: ((this: void, reason: unknown) => void) | undefined
): ReadableStream<Uint8Array<ArrayBuffer>> => {
  const iterator = readBytes(stream, chunkSize);

  let bytes = 0;
  let done: boolean | undefined;
  let _onFinish = (e?: unknown) => {
    if (!done) {
      done = true;
      onFinish && onFinish(e);
    }
  };

  // DOM and node:stream/web allow a void cancel callback. The stream awaits
  // iterator.return() and discards its fulfillment value. Keep the original promise.
  const source: {
    pull: NonNullable<UnderlyingDefaultSource<Uint8Array<ArrayBuffer>>['pull']>;
    cancel: (reason: unknown) => void;
  } = {
    async pull(controller) {
      try {
        const { done, value } = await iterator.next();

        if (done) {
          _onFinish();
          controller.close();
          return;
        }

        let len = value.byteLength;
        if (onProgress) {
          let loadedBytes = (bytes += len);
          onProgress(loadedBytes);
        }
        controller.enqueue(new Uint8Array(value));
      } catch (err) {
        _onFinish(err);
        throw err;
      }
    },
    cancel(reason: unknown): ReturnType<typeof iterator.return> {
      _onFinish(reason);
      return iterator.return();
    },
  };

  return new ReadableStream<Uint8Array<ArrayBuffer>>(source, {
    highWaterMark: 2,
  });
};
