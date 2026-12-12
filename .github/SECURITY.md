# Security policy

## Reporting a vulnerability

Use [private vulnerability reporting](https://github.com/stickerdaniel/convex-vite/security/advisories/new). Please include the convex-vite version, the backend version and the steps that reproduce the problem.

## Scope

In scope:

- A backend that listens on an interface other than `127.0.0.1`
- A downloaded backend that runs although its SHA-256 digest does not match
- `keys.json` readable by other users on Linux or macOS
- An instance secret or admin key in a log line the plugin writes

Out of scope:

- Vulnerabilities in the Convex backend, the `convex` CLI or Vite (report to their maintainers)
- Local users reading the instance secret or admin key from the process list, as the README describes

## Supported versions

Only the latest release receives security fixes.
