import platform from '../platform/index.js';

export default platform.hasStandardBrowserEnv
  ? ((origin: URL) => (input: string) => {
      const url = new URL(input, document.baseURI || platform.origin);

      return (
        origin.protocol === url.protocol && origin.host === url.host && origin.port === url.port
      );
    })(new URL(platform.origin))
  : () => true;
