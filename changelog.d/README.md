# Changelog fragments

A `feat`, `fix`, `docs` or breaking (`type!:`) pull request adds one file here named `<PR number>.<type>.md`, where `<type>` is `feat`, `fix`, `docs` or `breaking`. It holds one user-facing sentence of at most 90 characters, ending in a newline, without a PR link.

A release PR sets the version in `package.json` and folds every fragment into [CHANGELOG.md](../CHANGELOG.md) with `uvx --from towncrier==26.9.0 towncrier build --version <x.y.z> --yes`. Merging it runs `.github/workflows/publish.yml`, which stops before the npm publish when a fragment is left or the version has no section.
