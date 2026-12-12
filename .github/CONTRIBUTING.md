# Contributing

## Development

```sh
bun install
bun run lint
bun run typecheck
bun run test
```

`node smoke/smoke.ts react-ts` packs the plugin, scaffolds a `create-vite` app from that template and runs it against a real Convex backend.

## Pull requests

Keep a pull request small and single-purpose. Use a conventional title, such as `fix: Stop the backend on restart`. A `feat`, `fix` or breaking pull request adds a fragment to [changelog.d](../changelog.d/README.md).
