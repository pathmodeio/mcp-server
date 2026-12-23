# Contributing to @pathmode/cli

Thanks for your interest. IntentSpec is an open standard and we welcome tooling improvements.

This package is two things built from one bundle: the `pathmode` CLI published to npm, and the IntentSpec validation GitHub Action described by `action.yml`. Changes to `src/` affect both.

## Development

1. **Clone the Pathmode repo and enter this package:**
   ```bash
   cd packages/cli
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Build:**
   ```bash
   npm run build
   ```
   This bundles `src/index.ts` into `dist/index.js` with `ncc` and copies `schema.json` alongside it. `dist/` is committed, because the GitHub Action runs it directly.

4. **Test the CLI:**
   ```bash
   node dist/index.js --help
   node dist/index.js validate test-valid.md    # exits 0
   node dist/index.js validate test-invalid.md  # exits 1
   ```

5. **Test the GitHub Action path.** The same bundle switches to action mode when `GITHUB_ACTIONS` or `INPUT_FILE` is set:
   ```bash
   INPUT_FILE=test-valid.md node dist/index.js
   ```

Run all of the above before opening a PR. `npm run build` also runs automatically on publish via `prepublishOnly`, so a broken build blocks a release.

## Releasing

Publishing to npm is restricted to maintainers and is done manually. Rebuild first, since `dist/` is committed and the action consumes it.

## Code style

- TypeScript.
- Follow the existing formatting.
