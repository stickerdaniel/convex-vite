import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestProject } from 'vitest/node';

export const VERSION = 'precompiled-2099-01-01-test';

declare module 'vitest' {
	export interface ProvidedContext {
		fakeCacheDir: string;
	}
}

export default function setup(project: TestProject) {
	const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'convex-vite-fake-'));
	const binary = path.join(
		cacheDir,
		`convex-local-backend-${VERSION}${process.platform === 'win32' ? '.exe' : ''}`
	);
	const build = spawnSync(
		'bun',
		['build', '--compile', path.join(import.meta.dirname, 'fake-backend.ts'), '--outfile', binary],
		{ encoding: 'utf8' }
	);
	if (build.status !== 0) throw new Error(`bun build failed:\n${build.stderr}${build.error ?? ''}`);
	writeFileSync(`${binary}.sha256`, `sha256:${'0'.repeat(64)}`);
	project.provide('fakeCacheDir', cacheDir);
	return () => rmSync(cacheDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
