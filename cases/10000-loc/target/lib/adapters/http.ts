import utils from '../utils.js';
import settle from '../core/settle.js';
import buildFullPath from '../core/buildFullPath.js';
import buildURL from '../helpers/buildURL.js';
import { getProxyForUrl } from 'proxy-from-env';
import HttpsProxyAgent from 'https-proxy-agent';
import http from 'http';
import https from 'https';
import http2 from 'http2';
import util from 'util';
import { resolve as resolvePath } from 'path';
import followRedirects from 'follow-redirects';
import zlib from 'zlib';
import { VERSION } from '../env/data.js';
import transitionalDefaults from '../defaults/transitional.js';
import AxiosError from '../core/AxiosError.js';
import CanceledError from '../cancel/CanceledError.js';
import platform from '../platform/index.js';
import fromDataURI from '../helpers/fromDataURI.js';
import stream from 'stream';
import AxiosHeaders from '../core/AxiosHeaders.js';
import setFormDataHeaders from '../core/setFormDataHeaders.js';
import AxiosTransformStream from '../helpers/AxiosTransformStream.js';
import { EventEmitter } from 'events';
import formDataToStream from '../helpers/formDataToStream.js';
import readBlob from '../helpers/readBlob.js';
import ZlibHeaderTransformStream from '../helpers/ZlibHeaderTransformStream.js';
import Http2Sessions from '../helpers/Http2Sessions.js';
import callbackify from '../helpers/callbackify.js';
import shouldBypassProxy from '../helpers/shouldBypassProxy.js';
import bind from '../helpers/bind.js';
import { toByteStringHeaderObject } from '../helpers/sanitizeHeaderValue.js';
import {
  progressEventReducer,
  progressEventDecorator,
  asyncDecorator,
} from '../helpers/progressEventReducer.js';
import { estimateDataURLBufferAllocation } from '../helpers/estimateDataURLDecodedBytes.js';

import type { Agent, ClientRequest, IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import type { HttpsProxyAgent as Tunnel } from 'https-proxy-agent';
import type Form from 'form-data';
import type Params from '../helpers/AxiosURLSearchParams.js';

type Serializer<P extends object> = (this: void, params: P, options: Serialization<P>) => string;
type Serialization<P extends object> = NonNullable<ConstructorParameters<typeof Params<P>>[1]> & {
  encode?: Parameters<Params['toString']>[0];
  serialize?: Serializer<P>;
};
type Options<P extends object> = Serialization<P> | Serializer<P> | null | undefined;
type CheckSerializer<P extends object, O> =
  Extract<O, (...args: never[]) => unknown> extends Serializer<P> ? [] : never;
type Progress = Parameters<typeof progressEventReducer>[0];
type Cancel = (reason: unknown) => void;
type RequestTransport = {
  request: (
    this: RequestTransport,
    options: Routing,
    cb: (res: IncomingMessage) => void
  ) => ClientRequest;
};
type Config<P extends object, O extends Options<NoInfer<P>>> = {
  url: string;
  baseURL?: string;
  allowAbsoluteUrls?: boolean;
  // Infer P from params alone. The constructor checks P without adding another inference candidate.
  params?: (P & ConstructorParameters<typeof Params<NoInfer<P>>>[0]) | null;
  paramsSerializer?: O;
  headers?: Parameters<typeof AxiosHeaders.from>[0];
  auth?: { username?: string; password?: string };
  data?: unknown;
  formDataHeaderPolicy?: 'legacy' | 'content-only';
  method: string;
  timeout?: number;
  timeoutErrorMessage?: string;
  validateStatus?: ((this: void, status: number) => boolean) | null;
  onUploadProgress?: Progress;
  onDownloadProgress?: Progress;
  signal?: AbortSignal;
  cancelToken?: { subscribe: (fn: Cancel) => void; unsubscribe: (fn: Cancel) => void };
  transitional?: { clarifyTimeoutError?: boolean; advertiseZstdAcceptEncoding?: boolean };
  proxy?: ProxyConfig | false;
  httpAgent?: Agent | false;
  httpsAgent?: SecureAgent;
  maxRedirects?: number;
  maxContentLength?: number;
  maxBodyLength?: number;
  maxRate?: number | [number, number];
  responseType?: 'text' | 'json' | 'stream' | 'arraybuffer' | 'blob' | 'document' | 'formdata';
  responseEncoding?: BufferEncoding;
  env?: { Blob?: typeof Blob | null };
  decompress?: boolean;
  httpVersion?: 1 | 2;
  http2Options?: Parameters<Http2Sessions['getSession']>[1];
  lookup?: Parameters<typeof callbackify>[0];
  family?: 4 | 6;
  socketPath?: string | null;
  allowedSocketPaths?: string | string[] | null;
  sensitiveHeaders?: string[];
  insecureHTTPParser?: boolean;
  transport?: RequestTransport;
  beforeRedirect?: (
    this: Routing['beforeRedirects'],
    options: Routing & { href: string },
    response: { headers: IncomingMessage['headers']; statusCode: number },
    request: { url: string; method: string; headers: OutgoingHttpHeaders }
  ) => void;
};
type SecureAgent = Agent | Tunnel | false;
type ProxyConfig =
  | URL
  | (({ host: string; hostname?: string } | { hostname: string; host?: string }) & {
      port?: string | number;
      protocol?: string;
      username?: string;
      password?: string;
      auth?: string | { username?: string; password?: string };
    });
type EnvAgent = SecureAgent | { options: { proxyEnv?: object | null } };
type Routing = {
  headers: OutgoingHttpHeaders;
  beforeRedirects: { proxy?: (options: Routing & { href: string }) => void };
  agent?: SecureAgent;
  agents?: { http?: Agent | false; https?: SecureAgent };
  host?: string;
  hostname?: string;
  port?: string | number;
  protocol?: string;
  path?: string;
};
type Transport =
  | Pick<typeof import('node:http'), 'Agent' | 'globalAgent'>
  | Pick<typeof import('node:https'), 'Agent' | 'globalAgent'>;

type Response<P extends object, O extends Options<NoInfer<P>>> = {
  status: number | undefined;
  statusText: string | undefined;
  headers: AxiosHeaders | Record<string, unknown>;
  data?: string | Buffer | Blob | import('node:stream').Readable;
  config: Config<P, O>;
  request?: unknown;
};

const zlibOptions = {
  flush: zlib.constants.Z_SYNC_FLUSH,
  finishFlush: zlib.constants.Z_SYNC_FLUSH,
};

const brotliOptions = {
  flush: zlib.constants.BROTLI_OPERATION_FLUSH,
  finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
};

const zstdOptions = {
  flush: zlib.constants.ZSTD_e_flush,
  finishFlush: zlib.constants.ZSTD_e_flush,
};

const isBrotliSupported = utils.isFunction(zlib.createBrotliDecompress);
const isZstdSupported = utils.isFunction(zlib.createZstdDecompress);
const ACCEPT_ENCODING = 'gzip, compress, deflate' + (isBrotliSupported ? ', br' : '');
const ACCEPT_ENCODING_WITH_ZSTD = ACCEPT_ENCODING + (isZstdSupported ? ', zstd' : '');
const scheduleProgress =
  typeof process !== 'undefined' && process.nextTick ? process.nextTick.bind(process) : utils.asap;

const { http: httpFollow, https: httpsFollow } = followRedirects;

// RegExp.test coerces an absent routing protocol to "undefined" (no match).
const isHttps = /https:?/;

// Symbols used to bind a single 'error' listener to a pooled socket and track
// the request currently owning that socket across keep-alive reuse (issue #10780).
const kAxiosSocketListener = Symbol('axios.http.socketListener');
const kAxiosCurrentReq = Symbol('axios.http.currentReq');

// A shared listener avoids retaining an adapter context for the lifetime of a
// pooled socket. EventEmitter invokes listeners with `this` set to the emitter.
type ActiveRequest = stream.Writable & {
  close?: () => void;
  setTimeout: (ms: number, cb?: () => void) => void;
};
type PooledSocket = import('node:net').Socket & {
  [kAxiosCurrentReq]?: ActiveRequest | null;
  [kAxiosSocketListener]?: boolean;
};
function handleSocketError(this: PooledSocket, err: Error) {
  const current = this[kAxiosCurrentReq];
  if (current && !current.destroyed) {
    current.destroy(err);
  }
}

// Tags HttpsProxyAgent instances installed by setProxy() so the redirect path
// can strip them without clobbering a user-supplied agent that happens to be
// an HttpsProxyAgent.
const kAxiosInstalledTunnel = Symbol('axios.http.installedTunnel');

// Cache of CONNECT-tunneling agents keyed by proxy config so repeat requests
// through the same proxy reuse a single agent (and its socket pool). The
// keyspace is bounded by the set of distinct proxy configs the process uses,
// so unbounded growth is not a concern in practice.
type Installed = Tunnel & { [kAxiosInstalledTunnel]?: boolean };
type Cache = Map<string, Installed>;
// Node exposes the constructor options and protocol on agents at runtime.
// The optional symbol belongs only to tunnels created here.
type AgentFields = {
  options?: https.AgentOptions;
  protocol?: string;
  [kAxiosInstalledTunnel]?: boolean;
};
const tunnelingAgentCache: Cache = new Map();
const tunnelingAgentCacheUser = new WeakMap<Agent, Cache>();
const directAgents = new WeakMap<Agent, Agent>();
const directAgentHooks = ['createConnection', 'getName'] as const;
// Probe internal hooks by identity only. Some versions lack these properties.
const nativeAgentPoolHooks = [
  'addRequest',
  'createSocket',
  'removeSocket',
  'keepSocketAlive',
  'reuseSocket',
  '_getSession',
  '_cacheSession',
  '_evictSession',
] as const;
type PoolHooks = Partial<Record<(typeof nativeAgentPoolHooks)[number], unknown>>;
// Minimum minor versions where Node's HTTP Agent supports native proxyEnv
// handling. Checking the selected agent below also covers startup modes such
// as NODE_OPTIONS=--use-env-proxy and --no-use-env-proxy precedence.
const NODE_NATIVE_ENV_PROXY_SUPPORT: Partial<Record<number, number>> = {
  22: 21,
  24: 5,
};

function isNodeNativeEnvProxySupported(nodeVersion = process.versions && process.versions.node) {
  if (!nodeVersion) {
    return false;
  }

  const [major, minor] = nodeVersion.split('.').map((part) => Number(part));

  if (!Number.isInteger(major) || !Number.isInteger(minor)) {
    return false;
  }

  if (major > 24) {
    return true;
  }

  return (
    NODE_NATIVE_ENV_PROXY_SUPPORT[major] != null && minor >= NODE_NATIVE_ENV_PROXY_SUPPORT[major]
  );
}

function isNodeEnvProxyEnabled(
  agent: EnvAgent | undefined,
  nodeVersion = process.versions && process.versions.node
) {
  if (!isNodeNativeEnvProxySupported(nodeVersion)) {
    return false;
  }

  const agentOptions = agent && (agent as { options?: { proxyEnv?: object | null } }).options;

  return Boolean(
    agentOptions && utils.hasOwnProp(agentOptions, 'proxyEnv') && agentOptions.proxyEnv != null
  );
}

function getProxyEnvAgent(
  options: Routing,
  configHttpAgent?: EnvAgent,
  configHttpsAgent?: SecureAgent
) {
  return isHttps.test(options.protocol!)
    ? configHttpsAgent || https.globalAgent
    : configHttpAgent || http.globalAgent;
}

function getDirectAgent(configuredAgent: Agent, transport: Transport): Agent;
function getDirectAgent(
  configuredAgent: SecureAgent | undefined,
  transport: Transport
): SecureAgent | undefined;
function getDirectAgent(
  configuredAgent: SecureAgent | undefined,
  transport: Transport
): SecureAgent | undefined {
  if (
    !process.allowedNodeEnvironmentFlags ||
    !process.allowedNodeEnvironmentFlags.has('--use-env-proxy')
  ) {
    return configuredAgent;
  }

  const agent = configuredAgent || transport.globalAgent;
  const options = agent && (agent as AgentFields).options;
  if (
    !(agent instanceof transport.Agent) ||
    (agent as AgentFields).protocol !== (transport.globalAgent as AgentFields).protocol ||
    !options ||
    !utils.hasOwnProp(options, 'proxyEnv') ||
    typeof options.proxyEnv !== 'object' ||
    options.proxyEnv === null
  ) {
    return configuredAgent;
  }

  // These hooks own pool queues or TLS session state. Neither binding them to
  // the source agent nor copying them without subclass state preserves their
  // behavior on a separate direct pool.
  for (const hook of nativeAgentPoolHooks) {
    if (
      utils.isFunction((transport.Agent.prototype as Agent & PoolHooks)[hook]) &&
      (agent as Agent & PoolHooks)[hook] !== (transport.Agent.prototype as Agent & PoolHooks)[hook]
    ) {
      throw new AxiosError(
        'proxy: false cannot adapt an agent overriding ' +
          hook +
          '; use an agent constructed without proxyEnv',
        AxiosError.ERR_BAD_OPTION_VALUE
      );
    }
  }

  // Node snapshots proxyEnv when constructing the agent. Keep this check
  // conservative even when the caller later removes protocol-specific entries.
  let direct = directAgents.get(agent);
  if (!direct) {
    direct = new transport.Agent({ ...options, proxyEnv: undefined });

    // Agent.destroy() does not emit an event. Keep the associated pool under
    // the configured agent's lifetime, including agents reused after destroy().
    const destroy = agent.destroy;
    agent.destroy = function destroyWithDirectAgent() {
      try {
        // Node declares destroy() with zero arguments. Forward JS arguments verbatim.
        return destroy.apply(this, arguments as unknown as Parameters<Agent['destroy']>);
      } finally {
        direct!.destroy(); // assigned before the wrapper is installed
      }
    };
    directAgents.set(agent, direct);
  }

  // Connections and pool keys do not own the direct pool's queues. Preserve
  // their configured receiver and refresh hooks that change between requests.
  for (const hook of directAgentHooks) {
    // Both hooks are copied under their original key, preserving the receiver.
    (direct as Record<typeof hook, unknown>)[hook] =
      agent[hook] === transport.Agent.prototype[hook]
        ? transport.Agent.prototype[hook]
        : bind(agent[hook] as (...args: never[]) => unknown, agent);
  }
  return direct;
}

function setDirectAgent(
  options: Routing,
  configHttpAgent?: Agent | false,
  configHttpsAgent?: SecureAgent
) {
  const secure = isHttps.test(options.protocol!);
  const agent = getDirectAgent(secure ? configHttpsAgent : configHttpAgent, secure ? https : http);
  options.agent = agent;
  if (options.agents) {
    // A tunnel can only come from the secure branch.
    (options.agents as Record<'http' | 'https', SecureAgent | undefined>)[
      secure ? 'https' : 'http'
    ] = agent;
  }
}

type ProxyConstructor = typeof HttpsProxyAgent & typeof HttpsProxyAgent.HttpsProxyAgent;
type ProxyOptions = {
  protocol: string;
  hostname: string;
  port: string;
  auth?: string;
  ALPNProtocols?: string[];
};
function getTunnelingAgent(agentOptions: ProxyOptions, userHttpsAgent?: Agent | false) {
  const key =
    agentOptions.protocol +
    '//' +
    agentOptions.hostname +
    ':' +
    (agentOptions.port || '') +
    '#' +
    (agentOptions.auth || '');
  // WeakMap.set stores the map before the immediately following get.
  const cache = userHttpsAgent
    ? tunnelingAgentCacheUser.get(userHttpsAgent) ||
      tunnelingAgentCacheUser.set(userHttpsAgent, new Map<string, Installed>()).get(userHttpsAgent)!
    : tunnelingAgentCache;
  let agent = cache.get(key);
  if (agent) return agent;
  // Preserve per-request TLS options for the proxy connection, with our proxy
  // fields taking precedence. Global-agent options belong only to the origin
  // TLS upgrade in the callback below.
  const merged =
    userHttpsAgent && (userHttpsAgent as AgentFields).options
      ? { ...(userHttpsAgent as AgentFields).options, ...agentOptions }
      : agentOptions;
  // v5 dist/index.js returns a new agent even under 'new' and shares its
  // prototype. Use the constructor type exported in dist/index.d.ts.
  agent = new (HttpsProxyAgent as ProxyConstructor)(merged);
  const callback = agent.callback;
  agent.callback = function axiosTunnelingAgentCallback(req, opts) {
    // Without a proxy the origin TLS connection would be made by https.globalAgent,
    // so its options have to reach the tunneled origin too. Resolved per request
    // because the tunneling agent outlives any one of them.
    const originTLSAgent = userHttpsAgent || https.globalAgent;
    const originTLSOptions = originTLSAgent && (originTLSAgent as AgentFields).options;
    // HttpsProxyAgent v5 reads callback opts for the post-CONNECT origin TLS upgrade.
    return callback.call(this, req, { ...originTLSOptions, ...opts });
  };
  agent[kAxiosInstalledTunnel] = true;
  cache.set(key, agent);
  return agent;
}

const supportedProtocols = platform.protocols.map((protocol) => {
  return protocol + ':';
});

// Node's WHATWG URL parser returns `username` and `password` percent-encoded.
// Decode before composing the `auth` option so credentials such as
// `my%40email.com:pass` are sent as `my@email.com:pass`. Falls back to the
// original value for malformed input so a bad encoding never throws.
const decodeURIComponentSafe = (value: string) => {
  if (!utils.isString(value)) {
    return value;
  }

  try {
    return decodeURIComponent(value);
  } catch (error) {
    return value;
  }
};

const flushOnFinish = (
  stream: stream.Readable,
  [throttled, flush]: ReturnType<typeof progressEventDecorator>
) => {
  stream.on('end', flush).on('error', flush);

  return throttled;
};

const http2Sessions = new Http2Sessions();

type TransportOptions = RequestOptions &
  https.RequestOptions &
  followRedirects.FollowOptions<https.RequestOptions>;
type BaseConfig = Config<object, undefined>;
type Redirect = NonNullable<BaseConfig['beforeRedirect']>;
type RedirectOptions = Routing & { href: string; auth?: string };
type RequestOptions = Routing & {
  protocol: string;
  method: string;
  path: string;
  auth?: string;
  family?: 4 | 6;
  createConnection: undefined;
  beforeRedirect: typeof dispatchBeforeRedirect;
  socketPath?: string;
  maxBodyLength?: number;
  maxRedirects?: number;
  sensitiveHeaders?: string[];
  insecureHTTPParser?: boolean;
  lookup?: NormalizedLookup;
  http2Options?: BaseConfig['http2Options'];
  beforeRedirects: {
    auth?: (options: RedirectOptions) => void;
    direct?: (options: Routing) => void;
    sensitiveHeaders?: (options: RedirectOptions, request: Parameters<Redirect>[2]) => void;
    config?: Redirect;
  };
};
// follow-redirects/index.js passes all three arguments, including requestDetails.
function dispatchBeforeRedirect(
  options: RequestOptions & { href: string },
  responseDetails: Parameters<Redirect>[1],
  requestDetails: Parameters<Redirect>[2]
) {
  if (!isSameOriginRedirect(options, requestDetails)) {
    stripMatchingHeaders(options.headers, new Set(['authorization', 'cookie']));
    delete options.auth;
  }
  if (options.beforeRedirects.proxy) {
    options.beforeRedirects.proxy(options);
  }
  if (options.beforeRedirects.auth) {
    options.beforeRedirects.auth(options);
  }
  if (options.beforeRedirects.sensitiveHeaders) {
    options.beforeRedirects.sensitiveHeaders(options, requestDetails);
  }
  if (options.beforeRedirects.direct) {
    options.beforeRedirects.direct(options);
  }
  if (options.beforeRedirects.config) {
    options.beforeRedirects.config(options, responseDetails, requestDetails);
  }
}

function stripMatchingHeaders(headers: OutgoingHttpHeaders, sensitiveSet: Set<string>) {
  if (!headers) {
    return;
  }

  Object.keys(headers).forEach((header) => {
    if (sensitiveSet.has(header.toLowerCase())) {
      delete headers[header];
    }
  });
}

function isSameOriginRedirect(redirectOptions: { href: string }, requestDetails?: { url: string }) {
  if (!requestDetails) {
    return false;
  }

  try {
    return new URL(requestDetails.url).origin === new URL(redirectOptions.href).origin;
  } catch (e) {
    // If origin comparison fails, treat the redirect as unsafe.
    return false;
  }
}

/**
 * If the proxy or config afterRedirects functions are defined, call them with the options
 *
 * @param {http.ClientRequestArgs} options
 * @param {AxiosProxyConfig} configProxy configuration from Axios options object
 * @param {string} location
 * @param {boolean} [allowEnvProxy=true] whether environment proxy configuration can be used
 *
 * @returns {boolean} whether a proxy applies to the selected transport
 */
function setProxy(
  options: Routing,
  configProxy: ProxyConfig | false | undefined,
  location: string,
  isRedirect?: boolean,
  configHttpsAgent?: SecureAgent,
  configHttpAgent?: EnvAgent,
  allowEnvProxy = true
) {
  let proxy = configProxy;
  const proxyEnvAgent = getProxyEnvAgent(options, configHttpAgent, configHttpsAgent);
  if (!proxy && proxy !== false && allowEnvProxy && !isNodeEnvProxyEnabled(proxyEnvAgent)) {
    const proxyUrl = getProxyForUrl(location);
    if (proxyUrl) {
      if (!shouldBypassProxy(location)) {
        proxy = new URL(proxyUrl);
      }
    }
  }
  // On redirect re-invocation, strip any stale Proxy-Authorization header carried
  // over from the prior request (e.g. new target no longer uses a proxy, or uses
  // a different proxy). Skip on the initial request so user-supplied headers are
  // preserved. Header names are case-insensitive, so remove every case variant.
  if (isRedirect && options.headers) {
    for (const name of Object.keys(options.headers)) {
      if (name.toLowerCase() === 'proxy-authorization') {
        delete options.headers[name];
      }
    }
  }
  // Strip any tunneling agent we installed for the previous hop so a redirect
  // that drops the proxy or crosses an HTTPS↔HTTP boundary doesn't reuse a
  // stale one. Match on our Symbol marker so a user-supplied HttpsProxyAgent
  // (which won't carry the marker) is left alone.
  if (isRedirect && options.agent && (options.agent as AgentFields)[kAxiosInstalledTunnel]) {
    options.agent = undefined;
  }
  if (
    isRedirect &&
    options.agents &&
    options.agents.https &&
    (options.agents.https as AgentFields)[kAxiosInstalledTunnel]
  ) {
    options.agents.https = configHttpsAgent;
  }
  if (proxy) {
    // Read proxy fields without traversing the prototype chain. URL instances expose
    // username/password/hostname/host/port/protocol via getters on URL.prototype (so
    // direct reads are shielded), but plain object proxies — and the `auth` field
    // (which URL does not expose) — must be guarded so a polluted Object.prototype
    // (e.g. Object.prototype.auth = { username, password }) cannot inject
    // attacker-controlled credentials into the Proxy-Authorization header or
    // redirect proxying to an attacker-controlled host.
    const isProxyURL = proxy instanceof URL;
    const readProxyField = <K extends keyof ProxyConfig>(key: K) =>
      isProxyURL || utils.hasOwnProp(proxy, key) ? proxy[key] : undefined;

    const proxyUsername = readProxyField('username');
    const proxyPassword = readProxyField('password');
    let proxyAuth = utils.hasOwnProp(proxy, 'auth')
      ? (proxy as { auth?: Exclude<ProxyConfig, URL>['auth'] }).auth
      : undefined;

    // Basic proxy authorization
    if (proxyUsername) {
      proxyAuth = (proxyUsername || '') + ':' + (proxyPassword || '');
    }

    if (proxyAuth) {
      // Support proxy auth object form. Read sub-fields via own-prop checks so a
      // plain object inheriting from polluted Object.prototype cannot leak creds.
      const credentials = proxyAuth;
      const authIsObject = typeof credentials === 'object';
      const authUsername =
        authIsObject && utils.hasOwnProp(credentials, 'username')
          ? credentials.username
          : undefined;
      const authPassword =
        authIsObject && utils.hasOwnProp(credentials, 'password')
          ? credentials.password
          : undefined;
      const validProxyAuth = Boolean(authUsername || authPassword);

      if (validProxyAuth) {
        proxyAuth = (authUsername || '') + ':' + (authPassword || '');
      } else if (authIsObject) {
        throw new AxiosError('Invalid proxy authorization', AxiosError.ERR_BAD_OPTION, { proxy });
      }
    }

    const targetIsHttps = isHttps.test(options.protocol!);

    if (targetIsHttps) {
      // CONNECT-tunneling path for HTTPS targets. Preserves end-to-end TLS to
      // the origin so the proxy cannot inspect the URL, headers, or body — the
      // behavior already promised by THREATMODEL.md (T-R9). HttpsProxyAgent
      // sends Proxy-Authorization on the CONNECT request only, never on the
      // wrapped TLS request, which is why we don't stamp it onto
      // options.headers here. If the user already supplied an HttpsProxyAgent,
      // they own tunneling end-to-end and we leave them alone; otherwise we
      // install our own tunneling agent and forward their TLS options (if any)
      // so a custom httpsAgent for cert pinning / rejectUnauthorized still
      // applies to the origin TLS upgrade.
      if (!(configHttpsAgent instanceof (HttpsProxyAgent as ProxyConstructor))) {
        const proxyHost = readProxyField('hostname') || readProxyField('host');
        const proxyPort = readProxyField('port');
        const rawProxyProtocol = readProxyField('protocol');
        const normalizedProtocol = rawProxyProtocol
          ? rawProxyProtocol.includes(':')
            ? rawProxyProtocol
            : `${rawProxyProtocol}:`
          : 'http:';
        // Bracket IPv6 literals for URL parsing; URL.hostname strips the
        // brackets again on read so the agent receives the raw form.
        const proxyHostForURL =
          proxyHost && proxyHost.includes(':') && !proxyHost.startsWith('[')
            ? `[${proxyHost}]`
            : proxyHost;
        const proxyURL = new URL(
          `${normalizedProtocol}//${proxyHostForURL}${proxyPort ? ':' + proxyPort : ''}`
        );
        const agentOptions: ProxyOptions = {
          protocol: proxyURL.protocol,
          hostname: proxyURL.hostname.replace(/^\[|\]$/g, ''),
          port: proxyURL.port,
          auth: proxyAuth && typeof proxyAuth === 'string' ? proxyAuth : undefined,
        };
        if (proxyURL.protocol === 'https:') {
          agentOptions.ALPNProtocols = ['http/1.1'];
        }
        const tunnelingAgent = getTunnelingAgent(agentOptions, configHttpsAgent);
        // Set both: `options.agent` is consumed by the native https.request path
        // (maxRedirects === 0); `options.agents.https` is consumed by
        // follow-redirects, which ignores `options.agent` when `options.agents`
        // is present.
        options.agent = tunnelingAgent;
        if (options.agents) {
          options.agents.https = tunnelingAgent;
        }
      }
    } else {
      // Forward-proxy mode for plaintext HTTP targets. The request line carries
      // the absolute URL and the proxy sees everything — acceptable for plain
      // HTTP since the wire was already plaintext.
      if (proxyAuth) {
        // An auth object was converted to a string or rejected above.
        const base64 = Buffer.from(proxyAuth as string, 'utf8').toString('base64');
        options.headers['Proxy-Authorization'] = 'Basic ' + base64;
      }

      // Preserve a user-supplied Host header (case-insensitive) so callers can override
      // the value forwarded to the proxy; otherwise default to the request URL's host.
      let hasUserHostHeader = false;
      for (const name of Object.keys(options.headers)) {
        if (name.toLowerCase() === 'host') {
          hasUserHostHeader = true;
          break;
        }
      }
      if (!hasUserHostHeader) {
        options.headers.host = options.hostname + (options.port ? ':' + options.port : '');
      }
      const proxyHost = readProxyField('hostname') || readProxyField('host');
      options.hostname = proxyHost;
      // Replace 'host' since options is not a URL object
      options.host = proxyHost;
      options.port = readProxyField('port');
      options.path = location;
      const proxyProtocol = readProxyField('protocol');
      if (proxyProtocol) {
        options.protocol = proxyProtocol.includes(':') ? proxyProtocol : `${proxyProtocol}:`;
      }
    }
  }

  options.beforeRedirects.proxy = function beforeRedirect(redirectOptions) {
    // Configure proxy for redirected request, passing the original config proxy to apply
    // the exact same logic as if the redirected request was performed by axios directly.
    setProxy(
      redirectOptions,
      configProxy,
      redirectOptions.href,
      true,
      configHttpsAgent,
      configHttpAgent,
      allowEnvProxy
    );
  };

  return Boolean(
    proxy || (configProxy !== false && allowEnvProxy && isNodeEnvProxyEnabled(proxyEnvAgent))
  );
}

const isHttpAdapterSupported =
  typeof process !== 'undefined' && utils.kindOf(process) === 'process';

// JS forwards even non-Errors (e.g. a serializer throwing a string). Keep
// the other arguments checked. Conversion can itself throw, and its result
// is only thrown or rejected, so no AxiosError fields are assumed.
type FromArgs = Parameters<typeof AxiosError.from>;
type FromThrown = (
  reason: unknown,
  code: FromArgs[1],
  config: FromArgs[2],
  request?: FromArgs[3],
  response?: FromArgs[4],
  props?: FromArgs[5]
) => unknown;

// The success tuple carries a response, while a rejection can carry an arbitrary thrown value.
type Completion<T> = [value: T, rejected: undefined] | [reason: unknown, rejected: true];
type Done<T> = (...args: Completion<T>) => void;
const wrapAsync = <T>(
  asyncExecutor: (
    resolve: (value: T) => void,
    reject: (reason: unknown) => void,
    onDone: (handler: Done<T>) => void
  ) => Promise<void>
) => {
  return new Promise<T>((resolve, reject) => {
    let onDone: Done<T> | undefined;
    let isDone: boolean | undefined;

    const done: Done<T> = (value, isRejected) => {
      if (isDone) return;
      isDone = true;
      // Narrow the tuple for TypeScript. Both branches forward the same two values.
      onDone && (isRejected ? onDone(value, isRejected) : onDone(value, isRejected));
    };

    const _resolve = (value: T) => {
      done(value, undefined);
      resolve(value);
    };

    const _reject = (reason: unknown) => {
      done(reason, true);
      reject(reason);
    };

    asyncExecutor(_resolve, _reject, (onDoneHandler) => (onDone = onDoneHandler)).catch(_reject);
  });
};

const resolveFamily = ({ address, family }: { address: unknown; family?: number }) => {
  if (!utils.isString(address)) {
    throw new AxiosError('address must be a string', AxiosError.ERR_BAD_OPTION_VALUE);
  }
  return {
    address,
    family: family || (address.indexOf('.') < 0 ? 6 : 4),
  };
};

type LookupCallback = Parameters<ReturnType<typeof callbackify>>[2];
type Address = Exclude<Parameters<LookupCallback>[1], unknown[]>;
const buildAddressEntry = (address: Address, family?: number) =>
  resolveFamily(
    (utils.isObject as (v: unknown) => v is object)(address) ? address : { address, family }
  );

type Lookup = Parameters<typeof callbackify>[0];
type NormalizedLookup = (
  host: string,
  options: import('node:dns').LookupOptions,
  cb: (err: unknown, address?: string | import('node:dns').LookupAddress[], family?: number) => void
) => void;
const normalizedLookupCache = new WeakMap<Lookup, NormalizedLookup>();

const normalizeLookup = (lookup: Lookup) => {
  let normalized = normalizedLookupCache.get(lookup);

  if (normalized) {
    return normalized;
  }

  const callbackLookup = callbackify(lookup, (value) => (utils.isArray(value) ? value : [value]));

  // Support opt.all, which is required by current Node.js releases.
  normalized = (hostname, opt, cb) => {
    callbackLookup(hostname, opt, (err, arg0, arg1) => {
      if (err) {
        return cb(err);
      }

      let addresses: import('node:dns').LookupAddress[];

      try {
        addresses = utils.isArray(arg0)
          ? arg0.map((addr) => buildAddressEntry(addr))
          : [buildAddressEntry(arg0, arg1)];
      } catch (error) {
        return cb(error);
      }

      opt.all ? cb(err, addresses) : cb(err, addresses[0].address, addresses[0].family);
    });
  };

  normalizedLookupCache.set(lookup, normalized);

  return normalized;
};

// After transforms, the non-spec form with getHeaders uses the form-data API.
// Keep its open header dictionary confined to setFormDataHeaders.
type NodeForm = Pick<Form, 'getLength'> & {
  getHeaders: () => Parameters<typeof setFormDataHeaders>[1];
};
type BodyChecks = {
  isSpecCompliantForm(v: unknown): v is Parameters<typeof formDataToStream>[0];
  isFormData(v: unknown): v is NodeForm;
  isBlob(v: unknown): v is Blob;
  isFile(v: unknown): v is File;
  isArrayBuffer(v: unknown): v is ArrayBuffer;
  isStream(v: unknown): v is stream.Readable;
};
type Incoming = stream.Readable & {
  headers: http.IncomingHttpHeaders;
  statusCode?: number;
  statusMessage?: string;
  req?: ClientRequest;
};
const http2Transport = {
  request(options: RequestOptions, cb: (res: Incoming) => void) {
    const authority =
      options.protocol +
      '//' +
      options.hostname +
      ':' +
      (options.port || (options.protocol === 'https:' ? 443 : 80));

    const { http2Options, headers } = options;

    const session = http2Sessions.getSession(authority, http2Options);

    const { HTTP2_HEADER_SCHEME, HTTP2_HEADER_METHOD, HTTP2_HEADER_PATH, HTTP2_HEADER_STATUS } =
      http2.constants;

    const http2Headers: http2.OutgoingHttpHeaders = {
      [HTTP2_HEADER_SCHEME]: options.protocol.replace(':', ''),
      [HTTP2_HEADER_METHOD]: options.method,
      [HTTP2_HEADER_PATH]: options.path,
    };

    utils.forEach(headers, (header, name) => {
      name.charAt(0) !== ':' && (http2Headers[name] = header);
    });

    const req = session.request(http2Headers);

    req.once('response', (responseHeaders) => {
      const response: http2.ClientHttp2Stream & Partial<Pick<Incoming, 'headers' | 'statusCode'>> =
        req; //duplex

      responseHeaders = Object.assign({}, responseHeaders);

      const status = responseHeaders[HTTP2_HEADER_STATUS];

      delete responseHeaders[HTTP2_HEADER_STATUS];

      response.headers = responseHeaders;

      // HTTP/2 response events carry :status. Preserve unary + even for malformed input.
      response.statusCode = +status!;

      // The duplex now has both response fields.
      cb(response as Incoming);
    });

    return req;
  },
};

/*eslint consistent-return:0*/
export default isHttpAdapterSupported &&
  function httpAdapter<P extends object, O extends Options<NoInfer<P>>>(
    config: Config<P, O>,
    ...check: CheckSerializer<P, O>
  ): Promise<Response<P, O>> {
    return wrapAsync<Response<P, O>>(async function dispatchHttpRequest(resolve, reject, onDone) {
      // Read config pollution-safely: own properties and members inherited from
      // a non-Object.prototype source (e.g. an Object.create(defaults) template)
      // are honored, but values injected onto a polluted Object.prototype are
      // ignored. All behavior-affecting reads in this adapter go through own()
      // so the protection boundary stays consistent.
      // Safe lookup only filters inherited Object.prototype values. Required fields come from dispatch.
      const own = <K extends keyof Config<P, O>>(key: K) =>
        utils.getSafeProp(config, key) as Config<P, O>[K];
      const transitional = own('transitional') || transitionalDefaults;
      let data = own('data');
      let lookup: Lookup | NormalizedLookup | undefined = own('lookup');
      let family = own('family');
      let httpVersion: number | undefined = own('httpVersion');
      if (httpVersion === undefined) httpVersion = 1;
      const rawHttpVersion = httpVersion;
      let http2Options = own('http2Options');
      const configProxy = own('proxy');
      const httpAgent = own('httpAgent');
      const httpsAgent = own('httpsAgent');
      const responseType = own('responseType');
      const responseEncoding = own('responseEncoding');
      const socketPath = own('socketPath');
      const method = own('method').toUpperCase();
      const maxRedirects = own('maxRedirects');
      // For omitted limits the original numeric comparison is false (undefined > -1).
      // Keep the coercion and only consume the limit after that test.
      const maxBodyLength = own('maxBodyLength');
      const maxContentLength = own('maxContentLength');
      const decompress = own('decompress');
      let isDone: boolean | undefined;
      let rejected = false;
      let req: ActiveRequest;
      let connectPhaseTimer: NodeJS.Timeout | null | undefined;

      try {
        httpVersion = +httpVersion;
      } catch (err) {
        throw new AxiosError(
          'Invalid protocol version: value is not a number',
          AxiosError.ERR_BAD_OPTION_VALUE,
          config
        );
      }

      if (Number.isNaN(httpVersion)) {
        throw new AxiosError(
          `Invalid protocol version: '${rawHttpVersion}' is not a number`,
          AxiosError.ERR_BAD_OPTION_VALUE,
          config
        );
      }

      if (httpVersion !== 1 && httpVersion !== 2) {
        throw new AxiosError(
          `Unsupported protocol version '${httpVersion}'`,
          AxiosError.ERR_BAD_OPTION_VALUE,
          config
        );
      }

      const isHttp2 = httpVersion === 2;

      if (lookup) {
        // Up to this point lookup still contains the original config callback.
        lookup = normalizeLookup(lookup as Lookup);
      }

      const abortEmitter = new EventEmitter();

      function abort(reason?: unknown) {
        try {
          abortEmitter.emit(
            'abort',
            !reason || (reason as { type?: unknown }).type
              ? new CanceledError(null, config, req)
              : reason
          );
        } catch (err) {
          // ignore emit errors
        }
      }

      function clearConnectPhaseTimer() {
        if (connectPhaseTimer) {
          clearTimeout(connectPhaseTimer);
          connectPhaseTimer = null;
        }
      }

      function createTimeoutError() {
        const configTimeout = own('timeout');
        let timeoutErrorMessage = configTimeout
          ? 'timeout of ' + configTimeout + 'ms exceeded'
          : 'timeout exceeded';
        const configTimeoutErrorMessage = own('timeoutErrorMessage');
        if (configTimeoutErrorMessage) {
          timeoutErrorMessage = configTimeoutErrorMessage;
        }
        return new AxiosError(
          timeoutErrorMessage,
          transitional.clarifyTimeoutError ? AxiosError.ETIMEDOUT : AxiosError.ECONNABORTED,
          config,
          req
        );
      }

      abortEmitter.once('abort', reject);

      const onFinished = () => {
        clearConnectPhaseTimer();

        if (config.cancelToken) {
          config.cancelToken.unsubscribe(abort);
        }

        if (config.signal) {
          config.signal.removeEventListener('abort', abort);
        }

        abortEmitter.removeAllListeners();
      };

      if (config.cancelToken || config.signal) {
        config.cancelToken && config.cancelToken.subscribe(abort);
        if (config.signal) {
          config.signal.aborted ? abort() : config.signal.addEventListener('abort', abort);
        }
      }

      onDone((response, isRejected) => {
        isDone = true;
        clearConnectPhaseTimer();

        if (isRejected) {
          rejected = true;
          onFinished();
          return;
        }

        const { data } = response;

        if (data instanceof stream.Readable || data instanceof stream.Duplex) {
          const offListeners = stream.finished(data, () => {
            offListeners();
            onFinished();
          });
        } else {
          onFinished();
        }
      });

      // Parse url
      const fullPath = buildFullPath(own('baseURL'), own('url'), own('allowAbsoluteUrls'), config);
      // Unix-socket requests (own socketPath) commonly pass a path-only url
      // like '/foo'; supply a synthetic base so new URL() can still parse it.
      // Use the own-property value (not config.socketPath) so a polluted
      // prototype cannot influence URL base selection.
      const urlBase = socketPath
        ? 'http://localhost'
        : platform.hasBrowserEnv
          ? platform.origin
          : undefined;
      const parsed = new URL(fullPath, urlBase);
      const protocol = parsed.protocol || supportedProtocols[0];

      if (protocol === 'data:') {
        // Apply the same semantics as HTTP: only enforce if a finite, non-negative cap is set.
        if (maxContentLength! > -1) {
          // Use the exact string passed to fromDataURI (the configured url); fall back to fullPath if needed.
          const dataUrl = String(own('url') || fullPath || '');
          const estimated = estimateDataURLBufferAllocation(dataUrl);

          if (estimated > maxContentLength!) {
            return reject(
              new AxiosError(
                'maxContentLength size of ' + maxContentLength + ' exceeded',
                AxiosError.ERR_BAD_RESPONSE,
                config
              )
            );
          }
        }

        // fromDataURI returns a Blob exactly when its second argument is true.
        let convertedData: Buffer | Blob | string | stream.Readable;

        if (method !== 'GET') {
          return settle(resolve, reject, {
            status: 405,
            statusText: 'method not allowed',
            headers: {},
            config,
          });
        }

        try {
          convertedData = fromDataURI(own('url'), responseType === 'blob', {
            Blob: config.env && config.env.Blob,
          });
        } catch (err) {
          throw (AxiosError.from as FromThrown)(err, AxiosError.ERR_BAD_REQUEST, config);
        }

        // Check bytes before converting the result to text or a stream.
        if (
          maxContentLength! > -1 &&
          (responseType === 'blob'
            ? (convertedData as Blob).size
            : (convertedData as Buffer).length) > maxContentLength!
        ) {
          return reject(
            new AxiosError(
              'maxContentLength size of ' + maxContentLength + ' exceeded',
              AxiosError.ERR_BAD_RESPONSE,
              config
            )
          );
        }

        if (responseType === 'text') {
          convertedData = (convertedData as Buffer).toString(responseEncoding);

          if (!responseEncoding || responseEncoding === 'utf8') {
            convertedData = utils.stripBOM(convertedData);
          }
        } else if (responseType === 'stream') {
          convertedData = stream.Readable.from(convertedData as Buffer);
        }

        return settle(resolve, reject, {
          data: convertedData,
          status: 200,
          statusText: 'OK',
          headers: new AxiosHeaders(),
          config,
        });
      }

      if (supportedProtocols.indexOf(protocol) === -1) {
        return reject(
          new AxiosError('Unsupported protocol ' + protocol, AxiosError.ERR_BAD_REQUEST, config)
        );
      }

      const headers = AxiosHeaders.from(config.headers).normalize();

      // Set User-Agent (required by some servers)
      // See https://github.com/axios/axios/issues/69
      // User-Agent is specified; handle case where no UA header is desired
      // Only set header if it hasn't been set in config
      headers.set('User-Agent', 'axios/' + VERSION, false);

      const { onUploadProgress, onDownloadProgress } = config;
      const maxRate = config.maxRate;
      let maxUploadRate: number | undefined = undefined;
      let maxDownloadRate: number | undefined = undefined;

      // support for spec compliant FormData objects
      // utils declares boolean tests. Only narrow the types used in these branches.
      const bodies: BodyChecks = utils as typeof utils & BodyChecks;
      if (bodies.isSpecCompliantForm(data)) {
        const userBoundary = headers.getContentType(/boundary=([-_\w\d]{10,70})/i);

        data = formDataToStream(
          data,
          (formHeaders) => {
            headers.set(formHeaders);
          },
          {
            tag: `axios-${VERSION}-boundary`,
            boundary: (userBoundary && userBoundary[1]) || undefined,
          }
        );
        // support for https://www.npmjs.com/package/form-data api
      } else if (
        bodies.isFormData(data) &&
        utils.isFunction(data.getHeaders) &&
        data.getHeaders !== (Object.prototype as { getHeaders?: unknown }).getHeaders
      ) {
        setFormDataHeaders(headers, data.getHeaders(), own('formDataHeaderPolicy'));

        if (!headers.hasContentLength()) {
          try {
            const knownLength = await util.promisify(data.getLength).call(data);
            Number.isFinite(knownLength) &&
              knownLength >= 0 &&
              headers.setContentLength(knownLength);
            /*eslint no-empty:0*/
          } catch (e) {}
        }
      } else if (bodies.isBlob(data) || bodies.isFile(data)) {
        data.size && headers.setContentType(data.type || 'application/octet-stream');
        headers.setContentLength(data.size || 0);
        data = stream.Readable.from(readBlob(data));
      } else if (data && !bodies.isStream(data)) {
        if (Buffer.isBuffer(data)) {
          // Nothing to do...
        } else if (bodies.isArrayBuffer(data)) {
          data = Buffer.from(new Uint8Array(data));
        } else if (utils.isString(data)) {
          data = Buffer.from(data, 'utf-8');
        } else {
          return reject(
            new AxiosError(
              'Data after transformation must be a string, an ArrayBuffer, a Buffer, or a Stream',
              AxiosError.ERR_BAD_REQUEST,
              config
            )
          );
        }

        // Add Content-Length header if data exists
        // Each surviving non-stream branch above produced a Buffer.
        headers.setContentLength((data as Buffer).length, false);

        if (maxBodyLength! > -1 && (data as Buffer).length > maxBodyLength!) {
          return reject(
            new AxiosError(
              'Request body larger than maxBodyLength limit',
              AxiosError.ERR_BAD_REQUEST,
              config
            )
          );
        }
      }

      const contentLength = utils.toFiniteNumber(headers.getContentLength());

      if (utils.isArray(maxRate)) {
        maxUploadRate = maxRate[0];
        maxDownloadRate = maxRate[1];
      } else {
        maxUploadRate = maxDownloadRate = maxRate;
      }

      // A truthy transformed body is now a Buffer or a readable stream.
      // Node's array pipeline returns the last transform (typed only as WritableStream).
      if (data && (onUploadProgress || maxUploadRate)) {
        if (!bodies.isStream(data)) {
          data = stream.Readable.from(data as Buffer, { objectMode: false });
        }

        const transformed = (data = stream.pipeline(
          [
            data as stream.Readable,
            new AxiosTransformStream({
              maxRate: utils.toFiniteNumber(maxUploadRate),
            }),
          ],
          utils.noop
        ) as AxiosTransformStream);

        onUploadProgress &&
          transformed.on(
            'progress',
            flushOnFinish(
              transformed,
              progressEventDecorator(
                contentLength,
                progressEventReducer(asyncDecorator(onUploadProgress, scheduleProgress), false, 3)
              )
            )
          );
      }

      // HTTP basic authentication
      let auth: string | undefined = undefined;
      const configAuth = own('auth');
      if (configAuth) {
        const username = utils.getSafeProp(configAuth, 'username') || '';
        const password = utils.getSafeProp(configAuth, 'password') || '';
        auth = username + ':' + password;
      }

      if (!auth && (parsed.username || parsed.password)) {
        const urlUsername = decodeURIComponentSafe(parsed.username);
        const urlPassword = decodeURIComponentSafe(parsed.password);
        auth = urlUsername + ':' + urlPassword;
      }

      auth && headers.delete('authorization');

      let path: string;

      try {
        path = buildURL<P, Options<P>>(
          parsed.pathname + parsed.search,
          own('params'),
          own('paramsSerializer')
        ).replace(/^\?/, '');
      } catch (err) {
        return reject(
          (AxiosError.from as FromThrown)(err, AxiosError.ERR_BAD_REQUEST, config, null, null, {
            url: own('url'),
            exists: true,
          })
        );
      }

      headers.set(
        'Accept-Encoding',
        utils.hasOwnProp(transitional, 'advertiseZstdAcceptEncoding') &&
          transitional.advertiseZstdAcceptEncoding === true
          ? ACCEPT_ENCODING_WITH_ZSTD
          : ACCEPT_ENCODING,
        false
      );

      if (isHttp2 && lookup) {
        http2Options = Object.assign(Object.create(null) as object, http2Options, { lookup });
      }

      // Null-prototype to block prototype pollution gadgets on properties read
      // directly by Node's http.request (e.g. insecureHTTPParser, lookup).
      const options: RequestOptions = Object.assign(Object.create(null) as object, {
        path,
        method: method,
        headers: toByteStringHeaderObject(headers),
        agents: { http: httpAgent, https: httpsAgent },
        auth,
        protocol,
        family,
        beforeRedirect: dispatchBeforeRedirect,
        beforeRedirects: Object.create(null) as RequestOptions['beforeRedirects'],
        http2Options,
        createConnection: undefined,
      });

      // cacheable-lookup integration hotfix
      !utils.isUndefined(lookup) && (options.lookup = lookup);

      let proxyApplied = false;

      if (socketPath) {
        if (typeof socketPath !== 'string') {
          return reject(
            new AxiosError('socketPath must be a string', AxiosError.ERR_BAD_OPTION_VALUE, config)
          );
        }

        const allowedSocketPaths = own('allowedSocketPaths');
        if (allowedSocketPaths != null) {
          const allowed = Array.isArray(allowedSocketPaths)
            ? allowedSocketPaths
            : [allowedSocketPaths];

          const resolvedSocket = resolvePath(socketPath);
          const isAllowed = allowed.some(
            (entry) => typeof entry === 'string' && resolvePath(entry) === resolvedSocket
          );

          if (!isAllowed) {
            return reject(
              new AxiosError(
                `socketPath "${socketPath}" is not permitted by allowedSocketPaths`,
                AxiosError.ERR_BAD_OPTION_VALUE,
                config
              )
            );
          }
        }

        options.socketPath = socketPath;
      } else {
        options.hostname = parsed.hostname.startsWith('[')
          ? parsed.hostname.slice(1, -1)
          : parsed.hostname;
        options.port = parsed.port;
        proxyApplied = setProxy(
          options,
          configProxy,
          protocol + '//' + parsed.hostname + (parsed.port ? ':' + parsed.port : '') + options.path,
          false,
          httpsAgent,
          httpAgent,
          // The HTTP/2 transport connects independently of HTTP/1 agents, so it
          // cannot apply either axios-resolved or agent-local environment proxies.
          // Explicit proxy config is still processed and rejected below.
          !isHttp2
        );
      }
      let transport: {
        request: (opts: TransportOptions, cb: (res: Incoming) => void) => ActiveRequest;
      };
      let isNativeTransport = false;
      const isHttpsRequest = isHttps.test(options.protocol);
      // Don't clobber a CONNECT-tunneling agent installed by setProxy() for an
      // HTTPS target.
      if (!isHttp2 && configProxy === false) {
        setDirectAgent(options, httpAgent, httpsAgent);
        options.beforeRedirects.direct = (redirectOptions) => {
          setDirectAgent(redirectOptions, httpAgent, httpsAgent);
        };
      } else if (options.agent == null) {
        options.agent = isHttpsRequest ? httpsAgent : httpAgent;
      }

      if (isHttp2) {
        if (proxyApplied) {
          return reject(
            new AxiosError(
              'HTTP/2 requests with a proxy are not supported',
              AxiosError.ERR_NOT_SUPPORT,
              config
            )
          );
        }

        transport = http2Transport;
      } else {
        const configTransport = own('transport');
        if (configTransport) {
          transport = configTransport;
        } else if (maxRedirects === 0) {
          transport = isHttpsRequest ? https : http;
          isNativeTransport = true;
        } else {
          options.sensitiveHeaders = [];
          if (maxRedirects) {
            options.maxRedirects = maxRedirects;
          }
          const configBeforeRedirect = own('beforeRedirect');
          if (configBeforeRedirect) {
            options.beforeRedirects.config = configBeforeRedirect;
          }
          if (auth) {
            // Restore HTTP Basic credentials on same-origin redirects only.
            // follow-redirects >= 1.15.8 strips Authorization on every redirect (see #6929);
            // cross-origin stripping is the documented mitigation for T-R2 in THREATMODEL.md
            // and is preserved by deliberately not restoring on origin change.
            const requestOrigin = parsed.origin;
            const authToRestore = auth;
            options.beforeRedirects.auth = function beforeRedirectAuth(redirectOptions) {
              try {
                if (new URL(redirectOptions.href).origin === requestOrigin) {
                  redirectOptions.auth = authToRestore;
                }
              } catch (e) {
                // ignore malformed URL: leaving auth stripped is fail-safe
              }
            };
          }
          const sensitiveHeaders = own('sensitiveHeaders');
          if (sensitiveHeaders != null) {
            if (!utils.isArray(sensitiveHeaders)) {
              return reject(
                new AxiosError(
                  'sensitiveHeaders must be an array of strings',
                  AxiosError.ERR_BAD_OPTION_VALUE,
                  config
                )
              );
            }

            const sensitiveSet = new Set<string>();
            for (const header of sensitiveHeaders) {
              if (!utils.isString(header)) {
                return reject(
                  new AxiosError(
                    'sensitiveHeaders must be an array of strings',
                    AxiosError.ERR_BAD_OPTION_VALUE,
                    config
                  )
                );
              }

              sensitiveSet.add(header.toLowerCase());
            }

            if (sensitiveSet.size) {
              options.sensitiveHeaders = Array.from(sensitiveSet);
              options.beforeRedirects.sensitiveHeaders = function beforeRedirectSensitiveHeaders(
                redirectOptions,
                requestDetails
              ) {
                if (!isSameOriginRedirect(redirectOptions, requestDetails)) {
                  stripMatchingHeaders(redirectOptions.headers, sensitiveSet);
                }
              };
            }
          }
          transport = isHttpsRequest ? httpsFollow : httpFollow;
        }
      }

      // Set an explicit maxBodyLength option for transports that inspect it.
      // When maxBodyLength is -1 (default/unlimited), use Infinity so
      // follow-redirects does not fall back to its own 10MB default.
      if (maxBodyLength! > -1) {
        options.maxBodyLength = maxBodyLength!;
      } else {
        options.maxBodyLength = Infinity;
      }

      // Always set an explicit own value so a polluted
      // Object.prototype.insecureHTTPParser cannot enable the lenient parser
      // through Node's internal options copy
      options.insecureHTTPParser = Boolean(own('insecureHTTPParser'));

      // Use the shared input of @types/node https.request and @types/follow-redirects.
      // Both accept agent-base's addRequest at runtime, including a v5 tunnel.
      // follow-redirects selects agents by protocol and passes three redirect arguments.
      req = transport.request(options as TransportOptions, function handleResponse(res) {
        clearConnectPhaseTimer();

        if (req.destroyed) return;

        const streams: stream.Readable[] = [res];

        const responseLength = utils.toFiniteNumber(res.headers['content-length']);

        if (onDownloadProgress || maxDownloadRate) {
          const transformStream = new AxiosTransformStream({
            maxRate: utils.toFiniteNumber(maxDownloadRate),
          });

          onDownloadProgress &&
            transformStream.on(
              'progress',
              flushOnFinish(
                transformStream,
                progressEventDecorator(
                  responseLength,
                  progressEventReducer(
                    asyncDecorator(onDownloadProgress, scheduleProgress),
                    true,
                    3
                  )
                )
              )
            );

          streams.push(transformStream);
        }

        // decompress the response body transparently if required
        let responseStream: stream.Readable = res;

        // return the last request in case of redirects
        const lastRequest = res.req || req;

        // if decompress disabled we should not decompress
        if (decompress !== false && res.headers['content-encoding']) {
          // if no content, but headers still say that it is encoded,
          // remove the header not confuse downstream operations
          if (method === 'HEAD' || res.statusCode === 204) {
            delete res.headers['content-encoding'];
          }

          switch ((res.headers['content-encoding'] || '').toLowerCase()) {
            /*eslint default-case:0*/
            case 'gzip':
            case 'x-gzip':
            case 'compress':
            case 'x-compress':
              // add the unzipper to the body stream processing pipeline
              streams.push(zlib.createUnzip(zlibOptions));

              // remove the content-encoding in order to not confuse downstream operations
              delete res.headers['content-encoding'];
              break;
            case 'deflate':
              streams.push(new ZlibHeaderTransformStream());

              // add the unzipper to the body stream processing pipeline
              streams.push(zlib.createUnzip(zlibOptions));

              // remove the content-encoding in order to not confuse downstream operations
              delete res.headers['content-encoding'];
              break;
            case 'br':
              if (isBrotliSupported) {
                streams.push(zlib.createBrotliDecompress(brotliOptions));
                delete res.headers['content-encoding'];
              }
              break;
            case 'zstd':
              if (isZstdSupported) {
                streams.push(zlib.createZstdDecompress(zstdOptions));
                delete res.headers['content-encoding'];
              }
              break;
          }
        }

        // Every stage appended after res is a Transform. pipeline returns its last stage.
        responseStream =
          streams.length > 1
            ? (stream.pipeline(streams, utils.noop) as stream.Transform)
            : streams[0];

        const response: Response<P, O> = {
          status: res.statusCode,
          statusText: res.statusMessage,
          headers: new AxiosHeaders(res.headers),
          config,
          request: lastRequest,
        };

        if (responseType === 'stream') {
          // Enforce maxContentLength on streamed responses; previously this
          // was applied only to buffered responses.
          if (maxContentLength! > -1) {
            const limit = maxContentLength!;
            const source: AsyncIterable<Buffer> = responseStream;
            async function* enforceMaxContentLength() {
              let totalResponseBytes = 0;
              for await (const chunk of source) {
                totalResponseBytes += chunk.length;
                if (totalResponseBytes > limit) {
                  throw new AxiosError(
                    'maxContentLength size of ' + limit + ' exceeded',
                    AxiosError.ERR_BAD_RESPONSE,
                    config,
                    lastRequest
                  );
                }
                yield chunk;
              }
            }
            responseStream = stream.Readable.from(enforceMaxContentLength(), {
              objectMode: false,
            });
          }
          response.data = responseStream;
          settle(resolve, reject, response);
        } else {
          const responseBuffer: Buffer[] = [];
          let totalResponseBytes = 0;

          responseStream.on('data', function handleStreamData(chunk: Buffer) {
            responseBuffer.push(chunk);
            totalResponseBytes += chunk.length;

            // make sure the content length is not over the maxContentLength if specified
            if (maxContentLength! > -1 && totalResponseBytes > maxContentLength!) {
              // stream.destroy() emit aborted event before calling reject() on Node.js v16
              rejected = true;
              responseStream.destroy();
              abort(
                new AxiosError(
                  'maxContentLength size of ' + maxContentLength + ' exceeded',
                  AxiosError.ERR_BAD_RESPONSE,
                  config,
                  lastRequest
                )
              );
            }
          });

          responseStream.on('aborted', function handlerStreamAborted() {
            if (rejected) {
              return;
            }

            const err = new AxiosError(
              'stream has been aborted',
              AxiosError.ERR_BAD_RESPONSE,
              config,
              lastRequest,
              response
            );
            // This AxiosError was constructed with a string message.
            responseStream.destroy(err as Error);
            reject(err);
          });

          responseStream.on('error', function handleStreamError(err: unknown) {
            if (rejected) return;
            reject((AxiosError.from as FromThrown)(err, null, config, lastRequest, response));
          });

          responseStream.on('end', function handleStreamEnd() {
            try {
              let responseData: string | Buffer =
                responseBuffer.length === 1 ? responseBuffer[0] : Buffer.concat(responseBuffer);
              if (responseType !== 'arraybuffer') {
                responseData = responseData.toString(responseEncoding);
                if (!responseEncoding || responseEncoding === 'utf8') {
                  responseData = utils.stripBOM(responseData);
                }
              }
              response.data = responseData;
            } catch (err) {
              return reject(
                (AxiosError.from as FromThrown)(err, null, config, response.request, response)
              );
            }
            settle(resolve, reject, response);
          });
        }

        abortEmitter.once('abort', (err: unknown) => {
          if (!responseStream.destroyed) {
            responseStream.emit('error', err);
            responseStream.destroy();
          }
        });
      });

      abortEmitter.once('abort', (err: unknown) => {
        if (req.close) {
          req.close();
        } else {
          // Node 22 Writable.destroy forwards even a non-Error reason to
          // 'error' by identity. Both error listeners accept unknown.
          type Destroy = (...args: Parameters<Cancel>) => ReturnType<ActiveRequest['destroy']>;
          (req.destroy as Destroy)(err);
        }
      });

      // Handle errors
      req.on('error', function handleRequestError(err: unknown) {
        reject((AxiosError.from as FromThrown)(err, null, config, req));
      });

      // set tcp keep alive to prevent drop connection by peer
      // Track every socket bound to this outer RedirectableRequest so a single
      // 'close' listener can release ownership on all of them. follow-redirects
      // re-emits the 'socket' event for each hop's native request onto the same
      // outer request, so attaching per-request listeners inside this handler
      // would accumulate across hops and trigger MaxListenersExceededWarning at
      // >= 11 redirects. Clearing only the last-bound socket would leave stale
      // kAxiosCurrentReq refs on earlier hop sockets returned to the keep-alive
      // pool, causing an idle-pool 'error' to be attributed to a closed req.
      const boundSockets = new Set<PooledSocket>();

      req.on('socket', function handleRequestSocket(socket: PooledSocket) {
        // default interval of sending ack packet is 1 minute
        // proxy agents (e.g. agent-base) may return a generic Duplex stream
        // that doesn't have setKeepAlive, so guard before calling
        if (typeof socket.setKeepAlive === 'function') {
          socket.setKeepAlive(true, 1000 * 60);
        }

        // Install one shared 'error' listener per socket. The symbol follows the
        // currently-active request as pooled sockets are reassigned (issue #10780).
        if (!socket[kAxiosSocketListener]) {
          socket.on('error', handleSocketError);
          socket[kAxiosSocketListener] = true;
        }

        socket[kAxiosCurrentReq] = req;
        boundSockets.add(socket);
      });

      req.once('close', function clearCurrentReq() {
        clearConnectPhaseTimer();

        for (const socket of boundSockets) {
          if (socket[kAxiosCurrentReq] === req) {
            socket[kAxiosCurrentReq] = null;
          }
        }
        boundSockets.clear();
      });

      // Handle request timeout
      if (own('timeout')) {
        // This is forcing a int timeout to avoid problems if the `req` interface doesn't handle other types.
        // parseInt performs ToString itself, including for exponential notation.
        const timeout = parseInt(own('timeout') as unknown as string, 10);

        if (Number.isNaN(timeout)) {
          abort(
            new AxiosError(
              'error trying to parse `config.timeout` to int',
              AxiosError.ERR_BAD_OPTION_VALUE,
              config,
              req
            )
          );

          return;
        }

        const handleTimeout = function handleTimeout() {
          if (isDone) return;
          abort(createTimeoutError());
        };

        if (isNativeTransport && timeout > 0) {
          // Native ClientRequest#setTimeout starts from the socket lifecycle and
          // may not fire while TCP connect is still pending. Mirror the
          // follow-redirects wall-clock timer for the maxRedirects === 0 path.
          connectPhaseTimer = setTimeout(handleTimeout, timeout);
        }

        // Sometime, the response will be very slow, and does not respond, the connect event will be block by event loop system.
        // And timer callback will be fired, and abort() will be invoked before connection, then get "socket hang up" and code ECONNRESET.
        // At this time, if we have a large number of request, nodejs will hang up some socket on background. and the number will up and up.
        // And then these socket which be hang up will devouring CPU little by little.
        // ClientRequest.setTimeout will be fired on the specify milliseconds, and can make sure that abort() will be fired after connect.
        req.setTimeout(timeout, handleTimeout);
      } else {
        // explicitly reset the socket timeout value for a possible `keep-alive` request
        req.setTimeout(0);
      }

      // Send the request
      if (bodies.isStream(data)) {
        let ended = false;
        let errored = false;

        data.on('end', () => {
          ended = true;
        });

        data.once('error', (err) => {
          errored = true;
          req.destroy(err);
        });

        data.on('close', () => {
          if (!ended && !errored) {
            abort(new CanceledError('Request stream has been aborted', config, req));
          }
        });

        // Transform decodes string chunks to Buffers before counting, so every
        // transport receives at most maxBodyLength encoded bytes.
        let uploadStream = data;
        if (maxBodyLength! > -1) {
          const limit = maxBodyLength!;
          let bytesSent = 0;
          uploadStream = stream.pipeline(
            [
              data,
              new stream.Transform({
                transform(chunk: Buffer, _enc, cb) {
                  bytesSent += chunk.length;
                  if (bytesSent > limit) {
                    // The error passed to the transform has a string message.
                    return cb(
                      new AxiosError(
                        'Request body larger than maxBodyLength limit',
                        AxiosError.ERR_BAD_REQUEST,
                        config,
                        req
                      ) as Error
                    );
                  }
                  cb(null, chunk);
                },
              }),
            ],
            utils.noop
          ) as stream.Transform;
          uploadStream.on('error', (err) => {
            if (!req.destroyed) req.destroy(err);
          });
        }

        uploadStream.pipe(req);
      } else {
        data && req.write(data as Buffer);
        req.end();
      }
    });
  };

export const __setProxy = setProxy;
export const __getDirectAgent = getDirectAgent;
export const __isNodeNativeEnvProxySupported = isNodeNativeEnvProxySupported;
export const __isNodeEnvProxyEnabled = isNodeEnvProxyEnabled;
export const __isSameOriginRedirect = isSameOriginRedirect;
