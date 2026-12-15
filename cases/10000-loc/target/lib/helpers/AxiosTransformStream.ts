'use strict';

import stream from 'stream';
import utils from '../utils.js';

type Options = {
  maxRate?: number;
  chunkSize?: number;
  minChunkSize?: number | false;
  timeWindow?: number;
};

type Events = Omit<stream.DuplexEventMap, 'data'> & {
  progress: [loaded: number];
  data: [chunk: Buffer | string];
};

type State = Required<Options> & {
  bytesSeen: number;
  isCaptured: boolean;
  notifiedBytesLoaded: number;
  ts: number;
  bytes: number;
  onReadCallback: (() => void) | null;
};

type NextChunk = (error?: Error | null, remainder?: Buffer) => void;

const kInternals = Symbol('internals');

class AxiosTransformStream extends stream.Transform {
  // Keep the symbol out of the required stream shape. The constructor initializes
  // it before Node can call either _read or _transform on the stream.
  declare private readonly [kInternals]?: State;
  declare on: <E extends string | symbol>(
    event: E,
    listener: (...args: E extends keyof Events ? Events[E] : unknown[]) => void
  ) => this;

  constructor(options?: Options) {
    // The defaults supply every option and the filter skips undefined overrides.
    const settings = utils.toFlatObject(
      options,
      {
        maxRate: 0,
        chunkSize: 64 * 1024,
        minChunkSize: 100,
        timeWindow: 500,
        ticksRate: 2,
        samplesCount: 15,
      },
      null,
      (prop, source) => {
        return !utils.isUndefined(source[prop]);
      }
    ) as Required<Options>;

    super({
      readableHighWaterMark: settings.chunkSize,
    });

    const internals: State = (this[kInternals] = {
      timeWindow: settings.timeWindow,
      chunkSize: settings.chunkSize,
      maxRate: settings.maxRate,
      minChunkSize: settings.minChunkSize,
      bytesSeen: 0,
      isCaptured: false,
      notifiedBytesLoaded: 0,
      ts: Date.now(),
      bytes: 0,
      onReadCallback: null,
    });

    this.on('newListener', (event) => {
      if (event === 'progress') {
        if (!internals.isCaptured) {
          internals.isCaptured = true;
        }
      }
    });
  }

  _read(size: number) {
    const internals = this[kInternals]!;

    if (internals.onReadCallback) {
      internals.onReadCallback();
    }

    return super._read(size);
  }

  // Node passes 'buffer' for binary chunks, outside @types/node's BufferEncoding.
  _transform(chunk: Buffer, encoding: BufferEncoding | 'buffer', callback: stream.TransformCallback) {
    const internals = this[kInternals]!;
    const maxRate = internals.maxRate;

    const readableHighWaterMark = this.readableHighWaterMark;

    const timeWindow = internals.timeWindow;

    const divider = 1000 / timeWindow;
    const bytesThreshold = maxRate / divider;
    let minChunkSize =
      internals.minChunkSize !== false
        ? Math.max(internals.minChunkSize, bytesThreshold * 0.01)
        : 0;

    if (maxRate) {
      minChunkSize = Math.min(bytesThreshold, minChunkSize);
    }

    const pushChunk = (_chunk: Buffer, _callback: () => void) => {
      const bytes = Buffer.byteLength(_chunk);
      internals.bytesSeen += bytes;
      internals.bytes += bytes;

      internals.isCaptured && this.emit('progress', internals.bytesSeen);

      if (this.push(_chunk)) {
        process.nextTick(_callback);
      } else {
        internals.onReadCallback = () => {
          internals.onReadCallback = null;
          process.nextTick(_callback);
        };
      }
    };

    const transformChunk = (_chunk: Buffer, _callback: NextChunk) => {
      if (this.destroyed) {
        return _callback();
      }
      const chunkSize = Buffer.byteLength(_chunk);
      let chunkRemainder: Buffer | null = null;
      let maxChunkSize = readableHighWaterMark;
      let bytesLeft: number;
      let passed = 0;

      if (maxRate) {
        const now = Date.now();

        if (!internals.ts || (passed = now - internals.ts) >= timeWindow) {
          internals.ts = now;
          bytesLeft = bytesThreshold - internals.bytes;
          internals.bytes = bytesLeft < 0 ? -bytesLeft : 0;
          passed = 0;
        }

        bytesLeft = bytesThreshold - internals.bytes;

        if (bytesLeft <= 0) {
          // next time window
          return setTimeout(() => {
            _callback(null, _chunk);
          }, timeWindow - passed);
        }

        if (bytesLeft < maxChunkSize) {
          // A buffer boundary must consume at least one byte. Carry any
          // fractional allowance forward in the next accounting window.
          maxChunkSize = Math.max(1, Math.floor(bytesLeft));
        }
      }

      if (maxChunkSize && chunkSize > maxChunkSize && chunkSize - maxChunkSize > minChunkSize) {
        chunkRemainder = _chunk.subarray(maxChunkSize);
        _chunk = _chunk.subarray(0, maxChunkSize);
      }

      pushChunk(
        _chunk,
        chunkRemainder
          ? () => {
              process.nextTick(_callback, null, chunkRemainder);
            }
          : _callback
      );
    };

    transformChunk(chunk, function transformNextChunk(err, _chunk) {
      if (err) {
        return callback(err);
      }

      if (_chunk) {
        transformChunk(_chunk, transformNextChunk);
      } else {
        callback(null);
      }
    });
  }
}

export default AxiosTransformStream;
