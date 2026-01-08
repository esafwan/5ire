/**
 * Jest setup file: ensure the app can run tests from source.
 *
 * The upstream Electron React Boilerplate template expects a compiled build
 * output to exist. 5ire’s tests run against TypeScript sources, so the build
 * artifact is not required in CI/dev by default.
 *
 * Keeping this file (referenced by `package.json#jest.setupFiles`) prevents
 * Jest from failing on startup when the boilerplate check is missing.
 */

export {};

