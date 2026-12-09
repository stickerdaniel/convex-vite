# convex-vite

`convex-vite` is a Vite plugin that runs a local Convex backend while `vite dev` runs.

On each dev server start, the plugin:

1. downloads the pinned Convex backend release once and checks its SHA-256 digest,
2. starts the backend with its own state directory and log file,
3. sets the environment values you return from `env`,
4. runs `convex deploy` against the local backend,
5. runs the functions listed in `onReady`, for example a seed,
6. redeploys after each change in the Convex functions directory until Vite stops.

Client and SSR code read the backend URL as `import.meta.env.VITE_CONVEX_URL`.

The backend stops when Vite stops or restarts, through Ctrl+C, SIGTERM or `server.close()`, in middleware mode too. On Linux and macOS, a Vite process killed with SIGKILL leaves its backend running, and the next start of the same state directory stops that backend first. On Windows, Node places child processes in a job object that ends them with Vite.

## Install

```sh
bun add -d convex-vite
bun add convex
```

Version 0.1.0 is not on npm yet. `bun run build && bun pm pack` in this repository builds a tarball you can install instead.

## Minimal config

```ts
import { defineConfig } from 'vite';
import { convexVite } from 'convex-vite';

export default defineConfig({
	plugins: [convexVite({ backend: { version: 'precompiled-2026-11-14-d63233b' } })]
});
```

The functions live in `convex/` next to `package.json`, or in the directory that `functions` in `convex.json` names. The plugin logs `[convex] Backend ready at <url>` after the deploy and the `onReady` functions finish.

```ts
import { ConvexReactClient } from 'convex/react';

const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL);
```

### Client URL

After Vite resolves its config, the plugin adds `VITE_CONVEX_URL=http://127.0.0.1:<port>` to the resolved env, so client and SSR code read it as `import.meta.env.VITE_CONVEX_URL`. A value from a `.env` file in the final `envDir`, the process environment or your own `define` takes precedence, and the plugin then leaves it unchanged.

### Redeploy on change

The plugin adds the functions directory to the Vite watcher. A change, a new file or a deleted file there starts `convex deploy` 300 ms after the last event. Files in the `_generated` directory of the app or of a component, a directory with `convex.config.ts`, start nothing, because `convex deploy` writes them. The same holds for the files the backend writes in `stateDir`, for its pid record, and for all of `stateDir` when it sits inside the functions directory. One deploy runs at a time; changes during a deploy start one more deploy, 300 ms after the last change. When Vite closes, restarts or receives SIGINT or SIGTERM, the plugin kills a running deploy, so old code never reaches the next backend. A failed deploy logs `[convex] Redeploy failed:` with the CLI output, and the dev server and backend keep running. The next change deploys again. After a failed startup deploy, the first successful redeploy removes the `null` values and runs every `onReady` function. After a failed `onReady` function, each successful redeploy resumes at that function. `[convex] Backend ready at <url>` follows once every startup step has finished. `watch: false` turns this off for projects that push with their own process.

## Options

| Option             | Default                                | Meaning                                                                                                                                                                                                                   |
| ------------------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend.version`  | required                               | Tag of a `get-convex/convex-backend` release, for example `precompiled-2026-11-14-d63233b`.                                                                                                                               |
| `backend.assets`   | read from the GitHub release           | Pinned asset ids and SHA-256 digests, keyed `<version>/<asset name>`. Without it, the plugin reads both from the release API.                                                                                             |
| `backend.cacheDir` | `~/.convex-vite/backends`              | Holds each binary next to a `.sha256` file with the archive digest it passed. A binary without that file, or with a digest other than the pinned one, is downloaded again. A relative path resolves against `projectDir`. |
| `stateDir`         | `.convex-vite`                         | Database, file storage, `keys.json` and `backend.log`. A relative path resolves against `projectDir`. The pid record sits beside it.                                                                                      |
| `port`             | `3210`                                 | Backend HTTP port.                                                                                                                                                                                                        |
| `siteProxyPort`    | `port + 1`                             | Port for HTTP actions.                                                                                                                                                                                                    |
| `projectDir`       | `process.cwd()`                        | Directory with `package.json`, `convex/` and the installed `convex` package.                                                                                                                                              |
| `instanceName`     | `convex-vite`                          | Instance name for a new state directory. An existing `keys.json` keeps its name.                                                                                                                                          |
| `env`              | none                                   | `({ vitePort, resolvedUrls }) => Record<string, string \| null>`. Strings are set before the deploy; `null` values are removed after it.                                                                                  |
| `onReady`          | none                                   | `[{ name: 'seed:run', args: {} }]`. Each function runs through `convex run` after the deploy, in order.                                                                                                                   |
| `deployTimeoutMs`  | `60000`                                | Limit for `convex deploy`.                                                                                                                                                                                                |
| `readyTimeoutMs`   | `60000`                                | Limit for the backend to answer after its start.                                                                                                                                                                          |
| `onStartup`        | none                                   | Called once per dev server with `'success'` or `'failure'`.                                                                                                                                                               |
| `onBackendExit`    | none                                   | Called with an `Error` that names the exit code or signal and holds the last 8 KB of backend output.                                                                                                                      |
| `watch`            | `true`                                 | Redeploy after changes in the functions directory.                                                                                                                                                                        |
| `log`              | `console.log` with a `[convex]` prefix | Receives each status line. The plugin's own lines name environment variables without their values. Output of `convex deploy` and of a failed `convex run` passes through unchanged.                                       |

`GITHUB_TOKEN` in the environment authenticates the release API calls. Without it, GitHub allows 60 API calls per hour. Once they are spent, a pinned asset still downloads from the `github.com` release link, while reading digests from the release API fails until the limit resets.

### Pinned digests

`releaseAssets(version)` returns the assets of one release with their digests. Print them once and commit the result to stop reading digests from the API:

```ts
import { releaseAssets } from 'convex-vite';

console.log(JSON.stringify(await releaseAssets('precompiled-2026-11-14-d63233b'), null, 2));
```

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

A digest read from the API protects against a corrupted or truncated download. A pinned digest also protects against a release asset that changed after you pinned it.

### Dev and test backends in one checkout

Two Vite processes run side by side when each has its own state directory and ports:

```ts
export default defineConfig(({ mode }) => ({
	plugins: [
		convexVite({
			backend: { version: 'precompiled-2026-11-14-d63233b' },
			stateDir: mode === 'test' ? '.convex-vite/test' : '.convex-vite/dev',
			port: mode === 'test' ? 3220 : 3210
		})
	]
}));
```

## Differences from `convex-vite-plugin` 0.4.0

| Area             | `convex-vite-plugin` 0.4.0                                           | `convex-vite`                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Vite             | peer `vite ^7`                                                       | peer `vite ^8.3.0`, the first release with the `closeServer` hook                                                                               |
| State and ports  | `.convex/<hash of git branch, cwd, stateIdSuffix>`, random ports     | `stateDir` and `port` from the config; dev and test run in parallel in one checkout with two state directories                                  |
| Backend exit     | no exit listener; the backend writes to the terminal                 | exit code or signal plus the last 8 KB of `backend.log` within 0.5 s, then `onBackendExit`                                                      |
| Stale backend    | on Linux and macOS, a killed Vite process leaves its backend running | the next start with the same `stateDir` stops it                                                                                                |
| Download         | no digest check                                                      | SHA-256 check against a pinned or release digest, 3 attempts on network and server errors; a cached binary counts only with its recorded digest |
| Runtime packages | `@noble/ciphers`                                                     | none; Node built-ins, the `vite` peer and the `convex` CLI                                                                                      |

## Security

- The backend listens on `127.0.0.1` only.
- The instance secret reaches the backend as a command-line argument, and the admin key reaches the `convex` CLI the same way. Other processes on the machine can read both through `ps`. `convex dev` with a local deployment passes the instance secret the same way; the backend reads it from no other source.
- `keys.json` in `stateDir` holds both values. On Linux and macOS its mode is `0600`; on Windows, the file's ACL controls access.

## Requirements

- Node `^20.19.0 || >=22.12.0`.
- `unzip` on Linux and macOS. On Windows, `%SystemRoot%\System32\tar.exe`, part of Windows 10 1803 and later.
- A backend release with `convex-local-backend keygen admin-key`.

## Tested versions

CI runs on `ubuntu-latest`, `macos-latest` and `windows-latest` with Node 24. Each run scaffolds the `create-vite` 9.4.0 templates `react-ts`, `vue-ts`, `svelte-ts`, `solid-ts`, `preact-ts`, `lit-ts` and `vanilla-ts`, adds the plugin and one query, and checks:

- `vite dev` reports a ready backend, and a client module that Vite serves queries through `import.meta.env.VITE_CONVEX_URL`,
- an edit of the query on disk changes the client's result within 90 s,
- on Linux and macOS, a Vite process killed with SIGKILL leaves the backend, and the next start stops it; on Windows, the backend ends with the killed Vite process,
- Ctrl+C stops Vite and the backend.

| Package        | Version                          |
| -------------- | -------------------------------- |
| Vite           | 8.4.2 (peer range from 8.3.0)    |
| Convex         | 1.51.1                           |
| Convex backend | `precompiled-2026-11-14-d63233b` |

Inspired by [`convex-vite-plugin`](https://www.npmjs.com/package/convex-vite-plugin) by Julius Marminge.

## License

MIT
