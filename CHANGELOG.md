# Changelog

Entries start after 0.1.1. Earlier versions are on [npm](https://www.npmjs.com/package/convex-vite?activeTab=versions).

<!-- towncrier release notes start -->

## 0.2.1 (2026-12-27)

### Bug Fixes

- Ctrl+C or SIGTERM to Vite leaves no Node process or temporary folder on macOS and Linux. ([#13](https://github.com/stickerdaniel/convex-vite/pull/13))


## 0.2.0 (2026-12-16)

### Features

- Each state directory has its own free port pair, and Vite has `VITE_CONVEX_SITE_URL`. ([#9](https://github.com/stickerdaniel/convex-vite/pull/9))

### Bug Fixes

- The first deploy of many new indexes takes less time, and its timeout is 3 minutes. ([#12](https://github.com/stickerdaniel/convex-vite/pull/12))

### Documentation

- The README shows installation, every option and guides for common setups. ([#5](https://github.com/stickerdaniel/convex-vite/pull/5))
