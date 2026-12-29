# Contributing to whim

Thanks for helping out.

## Set up

You need:

- Node.js 22.12 or later (CI uses 24)
- A GitHub account with Copilot access. Copilot and its CLI are installed with the other packages.

```bash
git clone https://github.com/patniko/whim.git
cd whim
npm install
npm run dev
```

whim starts in your menu bar or system tray. Press `Cmd+Shift+Space` on macOS or `Ctrl+Shift+Space` on Windows to
open it. `npm run dev` rebuilds and reloads as you edit; `npm start` builds once and runs.

A development build uses the same settings and workspace as an installed copy of whim, and only one can run at a time.
Try risky changes on a throwaway workspace.

## Before you open a pull request

CI runs these on Ubuntu and Windows, so run them first:

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

When you change dependencies, packaging or a workflow, also run:

```bash
npm run test:reliability-scripts
npm run audit:dependencies
CSC_IDENTITY_AUTO_DISCOVERY=false npm run build:mac && npm run smoke:package -- --platform mac
```

The audit fails when a package that whim ships has a known vulnerability. Problems in build tools are only printed.

### Tests

- Test behaviour through real code: the real editor for merges, a real storage worker for data, real files in a temporary
  folder. Never use an existing workspace.
- Add the case that would have caught the bug, in the test file next to the code.
- Tests must pass on Windows. Build paths with `path`, and expect files to stay locked for a moment after closing.

`src/main/integration.test.ts` doesn't run on Windows CI, because SQLite keeps its test database locked during cleanup.

## Reporting a problem

Open a [GitHub issue](https://github.com/patniko/whim/issues) with:

- your operating system and the whim version from **Settings → General**
- the steps to reproduce it, what you expected, and what happened

## Finding your way around

- [Architecture](./docs/architecture.md): how the code is organised and why
- [User guide](./docs/user-guide.md): what whim does
- [Releasing](./RELEASING.md): how versions are published

## License

Your contributions are licensed under the [MIT License](./LICENSE).
