import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { loadViewerCases } from "./cases.js";

const directory = fileURLToPath(new URL(".", import.meta.url));
const repository = fileURLToPath(new URL("../../", import.meta.url));
const dataModule = "virtual:migration-cases";

export default defineConfig({
  root: directory,
  server: { host: "127.0.0.1", port: 4173 },
  plugins: [
    tailwindcss(),
    {
      name: "migration-cases",
      resolveId(id) {
        if (id === dataModule) return `\0${id}`;
      },
      load(id) {
        if (id === `\0${dataModule}`)
          return `export default ${JSON.stringify(loadViewerCases(repository))};`;
      },
    },
  ],
});
