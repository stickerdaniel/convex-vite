# convex-vite

Run a local Convex backend with `vite dev`.

[![npm](https://img.shields.io/npm/v/convex-vite)](https://www.npmjs.com/package/convex-vite)
[![ci](https://github.com/stickerdaniel/convex-vite/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/stickerdaniel/convex-vite/actions/workflows/ci.yml?query=branch%3Amain)
[![license MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

One command starts Vite and a Convex backend on your machine. Your functions deploy on start and again whenever you save one. The backend stops with Vite. Each worktree gets its own backend and ports without config. Works with React, Vue, Svelte, Solid, Preact, Lit and plain TypeScript.

## Install

```sh
npm install -D convex-vite
npm install convex
```

## Quick start

Add the plugin to `vite.config.ts`:

```ts
import { defineConfig } from 'vite';
import { convexVite } from 'convex-vite';

export default defineConfig({
	plugins: [convexVite({ backend: { version: 'precompiled-2026-11-14-d63233b' } })]
});
```

`version` is a tag from the [Convex backend releases](https://github.com/get-convex/convex-backend/releases).

Put your functions in `convex/`, or the `functions` directory from `convex.json`. Add `.convex-vite*` to `.gitignore` and start the dev server:

```sh
npm run dev
```

```text
[convex] Backend ready at http://127.0.0.1:3274
```

Connect the client through `VITE_CONVEX_URL`:

```ts
import { ConvexReactClient } from 'convex/react';

const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL);
```

`VITE_CONVEX_SITE_URL` points at HTTP actions. A value from `.env`, the shell or `define` takes precedence for either variable.

## Options

| Option             | Default                   | Description                                                                           |
| ------------------ | ------------------------- | ------------------------------------------------------------------------------------- |
| `backend.version`  | required                  | Convex backend release tag.                                                           |
| `backend.assets`   | from GitHub               | Pinned SHA-256 digests, see [Pin the backend](#pin-the-backend).                      |
| `backend.cacheDir` | `~/.convex-vite/backends` | Where downloaded backends live.                                                       |
| `stateDir`         | `.convex-vite`            | Database, files, keys and `backend.log`.                                              |
| `port`             | a free pair from `3210`   | Backend port, stable per `stateDir` while free.                                       |
| `siteProxyPort`    | `port + 1`                | Port for HTTP actions.                                                                |
| `projectDir`       | `process.cwd()`           | Directory with `package.json` and `convex/`.                                          |
| `instanceName`     | `convex-vite`             | Name for a new state directory.                                                       |
| `env`              | none                      | Backend environment variables, see [Seed data](#seed-data-and-environment-variables). |
| `onReady`          | none                      | Functions to run once the startup deploy finishes.                                    |
| `watch`            | `true`                    | Redeploy when a function file changes.                                                |
| `deployTimeoutMs`  | `180000`                  | Time limit for one deploy.                                                            |
| `readyTimeoutMs`   | `60000`                   | Time limit for the backend to start.                                                  |
| `onStartup`        | none                      | Called with `'success'` or `'failure'`.                                               |
| `onBackendExit`    | none                      | Called with an `Error` when the backend exits on its own.                             |
| `log`              | `console.log`             | Receives each status line.                                                            |

## Guides

### Seed data and environment variables

```ts
convexVite({
	backend: { version: 'precompiled-2026-11-14-d63233b' },
	env: ({ vitePort }) => ({
		SITE_URL: `http://localhost:${vitePort}`,
		OLD_SECRET: null
	}),
	onReady: [{ name: 'seed:run', args: {} }]
});
```

Strings are set before the deploy. `null` removes a variable once the deploy succeeds. `onReady` runs each function in order after the deploy.

### Dev and test backends side by side

Give each mode its own state directory. Each one gets its own ports:

```ts
export default defineConfig(({ mode }) => ({
	plugins: [
		convexVite({
			backend: { version: 'precompiled-2026-11-14-d63233b' },
			stateDir: mode === 'test' ? '.convex-vite/test' : '.convex-vite/dev'
		})
	]
}));
```

### Pin the backend

Print the digests of a release once:

```ts
import { releaseAssets } from 'convex-vite';

console.log(JSON.stringify(await releaseAssets('precompiled-2026-11-14-d63233b'), null, 2));
```

Commit the entries for your platforms as `backend.assets`:

```ts
convexVite({
	backend: {
		version: 'precompiled-2026-11-14-d63233b',
		assets: {
			'precompiled-2026-11-14-d63233b/convex-local-backend-x86_64-unknown-linux-gnu.zip': {
				id: 745916938,
				digest: 'sha256:a7d2ce90600ea364c9e9f8398f55c4615def226637ea355b142113bb6b66cd20'
			}
		}
	}
});
```

Without pinned digests, each backend download reads them from the GitHub API. Set `GITHUB_TOKEN` if you hit its limit of 60 requests per hour.

## Requirements

- Vite `^8.3.0` and `convex` `^1.51.0`
- Node `^20.19.0 || >=22.12.0`
- macOS or Linux with `unzip`, or Windows 10 1803 and later on x64

## Security

The backend listens on `127.0.0.1` only. `.convex-vite/keys.json` holds its instance secret and admin key. Other local users can read the instance secret from the process list while the backend runs, and the admin key while a deploy runs.

## Credits

Inspired by [`convex-vite-plugin`](https://www.npmjs.com/package/convex-vite-plugin) by Julius Marminge.

## License

[MIT](LICENSE)
