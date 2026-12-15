'use strict';

// Node-only: relies on the built-in `http2` module. Browser/react-native
// builds replace `lib/adapters/http.js` (the sole importer) with `lib/helpers/null.js`
// via the `browser` package.json field, so this module is never reached in
// those environments. Do not import it from any browser-reachable code path.

import http2 from 'http2';
import util from 'util';

type SessionOptions = Omit<http2.SecureClientSessionOptions, 'sessionTimeout'> & {
  sessionTimeout?: number | null;
};
type Entry = [http2.ClientHttp2Session, SessionOptions];

interface Http2Sessions {
  getSession(authority: string, options?: SessionOptions): http2.ClientHttp2Session;
}

const Http2Sessions: {
  new (): Http2Sessions;
  readonly prototype: Http2Sessions;
} = class Http2Sessions {
  declare private sessions: Record<string, Entry[] | undefined>;

  constructor() {
    this.sessions = Object.create(null);
  }

  getSession(authority: string, options?: SessionOptions): http2.ClientHttp2Session {
    const merged: SessionOptions = Object.assign(
      Object.create(null),
      {
        sessionTimeout: 1000,
      },
      options
    );

    let authoritySessions = this.sessions[authority];

    if (authoritySessions) {
      let len = authoritySessions.length;

      for (let i = 0; i < len; i++) {
        const [sessionHandle, sessionOptions] = authoritySessions[i];
        if (
          !sessionHandle.destroyed &&
          !sessionHandle.closed &&
          util.isDeepStrictEqual(sessionOptions, merged)
        ) {
          return sessionHandle;
        }
      }
    }

    const session = http2.connect(authority, merged);

    let removed: boolean | undefined;
    let timer: ReturnType<typeof setTimeout> | null | undefined;

    const removeSession = () => {
      if (removed) {
        return;
      }

      removed = true;

      if (timer) {
        clearTimeout(timer);
        timer = null;
      }

      // Event callbacks run after the new session has been inserted.
      let entries = authoritySessions!,
        len = entries.length,
        i = len;

      while (i--) {
        if (entries[i][0] === session) {
          if (len === 1) {
            delete this.sessions[authority];
          } else {
            entries.splice(i, 1);
          }
          if (!session.closed) {
            session.close();
          }
          return;
        }
      }
    };

    const originalRequestFn = session.request;

    const { sessionTimeout } = merged;

    if (sessionTimeout != null) {
      let streamsCount = 0;

      session.request = function (this: http2.ClientHttp2Session) {
        // The replacement has the same request signature and forwards all arguments.
        const stream = originalRequestFn.apply(
          this,
          arguments as IArguments & Parameters<typeof originalRequestFn>
        );

        streamsCount++;

        if (timer) {
          clearTimeout(timer);
          timer = null;
        }

        stream.once('close', () => {
          if (!--streamsCount && !removed) {
            timer = setTimeout(() => {
              timer = null;
              removeSession();
            }, sessionTimeout);
          }
        });

        return stream;
      };
    }

    session.once('close', removeSession);
    session.once('error', removeSession);
    session.once('goaway', removeSession);

    const entry: Entry = [session, merged];

    authoritySessions
      ? authoritySessions.push(entry)
      : (authoritySessions = this.sessions[authority] = [entry]);

    return session;
  }
};

export default Http2Sessions;
