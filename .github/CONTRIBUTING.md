# Contributing

## Development

```sh
bun install
bun run lint
bun run typecheck
bun run test
```

CI runs these on Linux, macOS and Windows with Node 24 and Bun 1.4.5.

`node smoke/smoke.ts react-ts` packs the plugin, scaffolds a `create-vite` app from that template and runs it against a real Convex backend. CI runs it for `react-ts`, `vue-ts`, `svelte-ts`, `solid-ts`, `preact-ts`, `lit-ts` and `vanilla-ts`.

## Pull requests

Keep a pull request small and single-purpose. Use a conventional title, such as `fix: Stop the backend on restart`. A `feat`, `fix` or breaking pull request adds a fragment to [changelog.d](../changelog.d/README.md).

## Releasing

A release pull request sets the version in `package.json` and folds the fragments into `CHANGELOG.md`, as [changelog.d](../changelog.d/README.md) describes. Merging it publishes the version to npm and creates the GitHub release `vX.Y.Z`.
