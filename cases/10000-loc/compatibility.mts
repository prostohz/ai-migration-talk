import axios, { Axios, type AxiosAdapter } from "./index.js";

// Оба варианта допустимы по опубликованным декларациям Axios.
// Сетевые запросы не выполняются.
async function interceptors(synchronous: boolean) {
  const client = axios.create({
    transitional: { legacyInterceptorReqResOrdering: false },
  });
  const events: string[] = [];
  client.interceptors.request.use(
    (config) => {
      events.push("first");
      return Promise.resolve(config);
    },
    undefined,
    { synchronous },
  );
  client.interceptors.request.use(
    (config) => {
      events.push(config instanceof Promise ? "promise" : "config");
      config.headers.set("X-Test", "1");
      return config;
    },
    undefined,
    { synchronous },
  );
  const adapter: AxiosAdapter = async (config) => {
    events.push("adapter " + config.headers.get("X-Test"));
    return { config, status: 200, statusText: "OK", headers: {}, data: "ok" };
  };
  try {
    await client.get("/test", { adapter });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    events.push(error.name);
  }
  return events;
}

let timeout = "not called";
await new Axios().get("/test", {
  adapter: async (config) => {
    timeout = String(config.timeout);
    return { config, status: 200, statusText: "OK", headers: {}, data: "ok" };
  },
});

function form(size: number) {
  try {
    const data = axios.toFormData({ file: new BigInt64Array(size) });
    return Boolean(data);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return error.name;
  }
}

async function abort() {
  const controller = new AbortController();
  const reason = { code: 42 };
  const events: string[] = [];
  try {
    await axios.get("https://example.invalid/", {
      signal: controller.signal,
      adapter: "fetch",
      env: {
        fetch: async (request, options) => {
          const signal =
            request instanceof Request ? request.signal : options?.signal;
          controller.abort(reason);
          const error: unknown = signal?.reason;
          if (error instanceof Error) {
            const message: unknown = error.message;
            events.push(
              error.name,
              message === reason ? "same reason" : String(message),
            );
          }
          throw error;
        },
      },
    });
  } catch (error) {
    if (!axios.isCancel(error)) throw error;
    events.push("cancelled");
  }
  return events;
}

console.log(
  JSON.stringify({
    synchronous: await interceptors(true),
    asynchronous: await interceptors(false),
    timeout,
    emptyView: form(0),
    nonEmptyView: form(1),
    abort: await abort(),
  }),
);
