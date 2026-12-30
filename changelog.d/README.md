# Changelog fragments

A `feat`, `fix`, `docs` or breaking (`type!:`) pull request adds one file here named `<PR number>.<type>.md`, where `<type>` is `feat`, `fix`, `docs` or `breaking`. It holds one user-facing sentence of at most 90 characters, ending in a newline, without a PR link.

The workflow [release-pr.yml](../.github/workflows/release-pr.yml) keeps one release PR open that sets the version in `package.json` and folds every fragment into [CHANGELOG.md](../CHANGELOG.md). Merging it runs [publish.yml](../.github/workflows/publish.yml), which publishes to npm, creates the GitHub release and thanks the outside authors of the listed pull requests with a comment there.
