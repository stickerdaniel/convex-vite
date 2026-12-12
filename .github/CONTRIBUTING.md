# Contributing

## Development

```sh
bun install
bun run lint
bun run typecheck
bun run test
```

`node smoke/smoke.ts react-ts` packs the plugin, scaffolds a `create-vite` app from that template and runs it against a real Convex backend.
