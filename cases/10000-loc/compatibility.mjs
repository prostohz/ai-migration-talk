// В JS-тестах пакета Request: null отключает обёртку Request.
// Оригинальный index.d.ts этот вариант конфигурации не описывает.
import axios from "./index.js";

const url = "data:text/plain,ok";
const headers = { "X-Test": ["a", "b"] };
const env = { Request: null };
const native = await axios.get(url, { adapter: "fetch", headers, env });
let forwarded;
await axios.get(url, {
  adapter: "fetch",
  headers,
  env: {
    ...env,
    async fetch(input, init) {
      forwarded = [typeof input, init.headers["X-Test"]];
      return new Response("ok");
    },
  },
});

async function* stream() {
  yield new Uint8Array([97]);
}
const init = { method: "POST", headers, body: stream(), duplex: "half" };
const request = new Request(url, init);
const response = await fetch(url, { ...init, body: stream() });

async function rejection(error) {
  try {
    await axios.get(url, {
      adapter: "fetch",
      env: {
        fetch: async () => {
          throw error;
        },
      },
    });
  } catch (wrapped) {
    if (!axios.isAxiosError(wrapped)) throw wrapped;
    return [wrapped.code, wrapped.status];
  }
  throw Error("Expected fetch rejection");
}

console.log(
  JSON.stringify({
    native: native.data,
    forwarded,
    request: [request.headers.get("X-Test"), await request.text()],
    fetch: [response.status, await response.text()],
    abortError: await rejection(new DOMException("aborted", "AbortError")),
    networkError: await rejection(
      Object.assign(new TypeError("fetch failed"), {
        response: { status: "503" },
      }),
    ),
  }),
);
