import util from 'util';
import { Readable } from 'stream';
import utils from '../utils.js';
import readBlob from './readBlob.js';
import platform from '../platform/index.js';

interface MultipartStream extends Readable {
  [Symbol.asyncIterator](): NodeJS.AsyncIterator<Uint8Array | ArrayBuffer>;
}

type Part =
  string | (Parameters<typeof readBlob>[0] & { size: number; name?: string; type?: string });
type Form =
  | FormData
  | {
      readonly [Symbol.toStringTag]: 'FormData';
      append(name: string, value: string): void;
      entries(): Iterable<readonly [string, Part]>;
    };
type Headers = { 'Content-Type': string; 'Content-Length'?: number };
type Options = { tag?: string; size?: number; boundary?: string };

type BinaryPart = Exclude<Part, string>;

const BOUNDARY_ALPHABET = platform.ALPHABET.ALPHA_DIGIT + '-_';

const textEncoder = typeof TextEncoder === 'function' ? new TextEncoder() : new util.TextEncoder();

const CRLF = '\r\n';
const CRLF_BYTES = textEncoder.encode(CRLF);
const CRLF_BYTES_COUNT = 2;

class FormDataPart {
  declare headers: Uint8Array;
  declare contentLength: number;
  declare size: number;
  declare name: string;
  declare value: Uint8Array | BinaryPart;

  constructor(name: string, value: Part) {
    const { escapeName } = this.constructor as typeof FormDataPart; // Instances are created below.
    const isStringValue = utils.isString(value);

    let headers = `Content-Disposition: form-data; name="${escapeName(name)}"${
      !isStringValue && value.name ? `; filename="${escapeName(value.name)}"` : ''
    }${CRLF}`;

    let content: Uint8Array | BinaryPart;
    if (isStringValue) {
      content = textEncoder.encode(String(value).replace(/\r?\n|\r\n?/g, CRLF));
    } else {
      content = value;
      const safeType = String(value.type || 'application/octet-stream').replace(/[\r\n]/g, '');
      headers += `Content-Type: ${safeType}${CRLF}`;
    }

    this.headers = textEncoder.encode(headers + CRLF);

    // Only strings were encoded above. Binary parts keep their supplied size.
    this.contentLength = isStringValue ? (content as Uint8Array).byteLength : value.size;

    this.size = this.headers.byteLength + this.contentLength + CRLF_BYTES_COUNT;

    this.name = name;
    this.value = content;
  }

  async *encode(): AsyncGenerator<Uint8Array | ArrayBuffer, void, unknown> {
    yield this.headers;

    const { value } = this;

    if (utils.isTypedArray(value)) {
      // Encoded text and typed binary parts are Uint8Arrays.
      yield value as Uint8Array;
    } else {
      // All other values are the original binary parts.
      yield* readBlob(value as BinaryPart);
    }

    yield CRLF_BYTES;
  }

  static escapeName(name: string) {
    return String(name).replace(
      /[\r\n"]/g,
      (match) =>
        ({
          '\r': '%0D',
          '\n': '%0A',
          '"': '%22',
        })[match]! // The regexp matches only the three keys above.
    );
  }
}

const formDataToStream = (
  form: Form,
  headersHandler?: (this: void, headers: Headers) => void,
  options?: Options
): MultipartStream => {
  const {
    tag = 'form-data-boundary',
    size = 25,
    boundary = tag + '-' + platform.generateString(size, BOUNDARY_ALPHABET),
  } = options || {};

  if (!utils.isFormData(form)) {
    throw new TypeError('FormData instance required');
  }

  if (boundary.length < 1 || boundary.length > 70) {
    throw new Error('boundary must be 1-70 characters long');
  }

  const boundaryBytes = textEncoder.encode('--' + boundary + CRLF);
  const footerBytes = textEncoder.encode('--' + boundary + '--' + CRLF);
  let contentLength = footerBytes.byteLength;

  const parts = Array.from(form.entries()).map(([name, value]) => {
    const part = new FormDataPart(name, value);
    contentLength += part.size;
    return part;
  });

  contentLength += boundaryBytes.byteLength * parts.length;

  const finiteLength = utils.toFiniteNumber(contentLength);

  const computedHeaders: Headers = {
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
  };

  if (Number.isFinite(finiteLength)) {
    computedHeaders['Content-Length'] = finiteLength;
  }

  headersHandler && headersHandler(computedHeaders);

  return Readable.from(
    (async function* () {
      for (const part of parts) {
        yield boundaryBytes;
        yield* part.encode();
      }

      yield footerBytes;
    })()
  );
};

export default formDataToStream;
