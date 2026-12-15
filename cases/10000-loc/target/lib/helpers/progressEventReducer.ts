import speedometer from './speedometer.js';
import throttle from './throttle.js';
import utils from '../utils.js';

type Raw = { loaded: number; lengthComputable?: boolean; total?: number };
type Input = { loaded?: unknown; lengthComputable?: boolean; total?: number } | null | undefined;
type Progress = {
  loaded: number;
  total: number | undefined;
  progress: number | undefined;
  bytes: number;
  rate: number | undefined;
  estimated: number | undefined;
  event: Raw;
  lengthComputable: boolean;
} & ({ download: true; upload?: never } | { upload: true; download?: never });
type Flush = (this: void, ignored?: unknown) => void | null;
type Handler = (event: Input) => void;

export const progressEventReducer = (
  listener: (this: void, data: Progress) => void,
  isDownloadStream?: boolean,
  freq = 3
): [Handler, Flush, Handler] => {
  let bytesNotified = 0;
  const _speedometer = speedometer(50, 250);

  return throttle((e: Input) => {
    if (!e || !utils.isNumber(e.loaded)) {
      return;
    }
    const rawLoaded = e.loaded;
    const total = e.lengthComputable ? e.total : undefined;
    const loaded = Math.max(0, total != null ? Math.min(rawLoaded, total) : rawLoaded);
    const progressBytes = Math.max(0, loaded - bytesNotified);
    const rate = _speedometer(progressBytes);

    bytesNotified = Math.max(bytesNotified, loaded);

    const data = {
      loaded,
      total,
      progress: total ? loaded / total : undefined,
      bytes: progressBytes,
      rate: rate ? rate : undefined,
      estimated: rate && total ? (total - loaded) / rate : undefined,
      event: e as Raw, // The guard above checked loaded.
      lengthComputable: total != null,
      [isDownloadStream ? 'download' : 'upload']: true,
    } as Progress; // The computed key sets exactly one direction to true.

    listener(data);
  }, freq);
};

export const progressEventDecorator = (
  total: number | undefined,
  throttled: [(this: void, event: Raw) => void, Flush, ...unknown[]]
): [(loaded: number) => void, Flush] => {
  const lengthComputable = total != null;

  return [
    (loaded) =>
      throttled[0]({
        lengthComputable,
        total,
        loaded,
      }),
    throttled[1],
  ];
};

export const asyncDecorator =
  <A extends unknown[]>(
    fn: (this: void, ...args: A) => void,
    scheduler: (this: void, task: () => void) => void = utils.asap
  ) =>
  (...args: A) =>
    scheduler(() => fn(...args));
