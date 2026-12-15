'use strict';

import stream from 'stream';

type ZlibHeaderTransformStream = stream.Transform;
type TransformEncoding = Parameters<stream.Transform['_transform']>[1] | 'buffer';
type PushHeader = (
  header: ReturnType<typeof Buffer.alloc>,
  encoding: TransformEncoding
) => ReturnType<stream.Readable['push']>;

const ZlibHeaderTransformStream: typeof stream.Transform = class ZlibHeaderTransformStream extends stream.Transform {
  __transform(chunk: Buffer, encoding: TransformEncoding, callback: stream.TransformCallback) {
    this.push(chunk);
    callback();
  }

  _transform(chunk: Buffer, encoding: TransformEncoding, callback: stream.TransformCallback) {
    if (chunk.length !== 0) {
      this._transform = this.__transform;

      // Add Default Compression headers if no zlib headers are present
      if (chunk[0] !== 120) {
        // Hex: 78
        const header = Buffer.alloc(2);
        header[0] = 120; // Hex: 78
        header[1] = 156; // Hex: 9C
        // Node passes 'buffer' for binary writes. @types/node's Readable.push
        // only lists text encodings, but Node ignores encoding for a Buffer.
        (this.push as PushHeader)(header, encoding);
      }
    }

    this.__transform(chunk, encoding, callback);
  }
};

export default ZlibHeaderTransformStream;
