/**
 * Jest-only stub for modules importing `env.js`.
 *
 * Some dependencies ship ESM-only `env.js` modules which Jest (CJS) will fail to parse
 * in this repository’s current setup. We map `env.js` → this file via Jest's
 * `moduleNameMapper` (see `package.json`).
 *
 * This stub provides the minimal surface area expected by Transformers.js:
 * `export const env = { ... }`.
 */

module.exports = {
  env: {
    backends: { onnx: {}, tfjs: {} },
    allowRemoteModels: true,
    allowLocalModels: true,
    useFS: false,
    useBrowserCache: false,
    useFSCache: false,
    useCustomCache: false,
    customCache: null,
    remoteHost: "https://huggingface.co/",
    remotePathTemplate: "{model}/resolve/{revision}/",
    localModelPath: "/models/",
    cacheDir: null,
    __dirname: "./",
    version: "jest",
  },
};

