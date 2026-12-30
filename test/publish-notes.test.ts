import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

interface Step {
	id?: string;
	if?: string;
	name?: string;
	run?: string;
	uses?: string;
	with?: Record<string, unknown>;
}

interface Job {
	if?: string;
	needs?: string | string[];
	uses?: string;
	with?: Record<string, unknown>;
	outputs?: Record<string, string>;
	permissions?: Record<string, string>;
	steps?: Step[];
}

const workflow = parseYaml(
	readFileSync(path.resolve(import.meta.dirname, '../.github/workflows/publish.yml'), 'utf8')
) as { permissions?: Record<string, string>; jobs: Record<string, Job> };

function script(job: string, find: (step: Step) => boolean): string {
	const run = workflow.jobs[job]?.steps?.find(find)?.run;
	if (run === undefined) throw new Error(`${job} lacks the step`);
	return run;
}

const VERSION_CHECK = script('pack', (step) => step.id === 'version');
const PACK = script('pack', (step) => step.id === 'pack');
const PUBLISH = script('publish', (step) => step.name === 'Publish the packed tarball');

const NPM_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$NPM_LOG"
[ "$1" != view ] || { printf '%s' "$NPM_VIEW_OUTPUT"; exit "$NPM_VIEW_STATUS"; }
`;

let root: string;

beforeEach(({ skip }) => {
	if (process.platform === 'win32') skip('The publish steps are bash with sha256sum.');
	root = mkdtempSync(path.join(tmpdir(), 'convex-vite-notes-'));
	mkdirSync(path.join(root, 'npm-bin'));
	writeFileSync(path.join(root, 'npm-bin/npm'), NPM_STUB);
	chmodSync(path.join(root, 'npm-bin/npm'), 0o755);
});

afterEach(() => {
	if (root) rmSync(root, { recursive: true, force: true });
});

function bash(source: string, environment: Record<string, string>, cwd = root) {
	const file = path.join(root, 'step.sh');
	writeFileSync(file, source);
	return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', file], {
		cwd,
		encoding: 'utf8',
		env: { PATH: process.env.PATH ?? '', ...environment }
	});
}

const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const npmPath = () => `${path.join(root, 'npm-bin')}${path.delimiter}${process.env.PATH ?? ''}`;
const npmCalls = () => {
	const file = path.join(root, 'npm.log');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
};
const outputs = (file: string) =>
	existsSync(file)
		? Object.fromEntries(
				readFileSync(file, 'utf8')
					.trim()
					.split('\n')
					.map((line) => line.split('=', 2) as [string, string])
			)
		: {};

describe('npm version check', () => {
	function check(view: { status: number; output: string }) {
		writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '0.2.0' }));
		const output = path.join(root, 'version-output');
		const result = bash(VERSION_CHECK, {
			PATH: npmPath(),
			NPM_LOG: path.join(root, 'npm.log'),
			NPM_VIEW_STATUS: String(view.status),
			NPM_VIEW_OUTPUT: view.output,
			GITHUB_OUTPUT: output,
			GITHUB_STEP_SUMMARY: path.join(root, 'version-summary')
		});
		return { result, outputs: outputs(output) };
	}

	it('publishes a version npm answers with E404', () => {
		const { result, outputs } = check({
			status: 1,
			output: JSON.stringify({ error: { code: 'E404', summary: 'No match found' } })
		});

		expect(result.status, result.stderr).toBe(0);
		expect(outputs).toEqual({ publish: 'true', version: '0.2.0' });
	});

	it('skips a version npm already has', () => {
		const { result, outputs } = check({ status: 0, output: '"0.2.0"' });

		expect(result.status, result.stderr).toBe(0);
		expect(outputs).toEqual({ publish: 'false', version: '0.2.0' });
	});

	it.each([
		['a network error', { status: 1, output: JSON.stringify({ error: { code: 'ECONNREFUSED' } }) }],
		['an auth error', { status: 1, output: JSON.stringify({ error: { code: 'E401' } }) }],
		['a failure without JSON', { status: 1, output: 'npm crashed' }],
		['an unexpected version', { status: 0, output: '"0.1.0"' }],
		['an empty answer', { status: 0, output: '' }]
	])('fails on %s and decides nothing', (_, view) => {
		const { result, outputs } = check(view);

		expect(result.status).not.toBe(0);
		expect(result.stdout).toContain('::error::');
		expect(outputs).toEqual({});
	});
});

describe('tarball check', () => {
	const POLICY = { access: 'public', provenance: true };

	function pack(publishConfig: unknown) {
		const project = path.join(root, 'project');
		mkdirSync(path.join(project, 'dist'), { recursive: true });
		writeFileSync(
			path.join(project, 'package.json'),
			JSON.stringify({ name: 'convex-vite', version: '0.2.0', files: ['dist'], publishConfig })
		);
		for (const file of ['LICENSE', 'README.md', 'dist/index.js', 'dist/index.d.ts'])
			writeFileSync(path.join(project, file), `${file}\n`);
		const temp = path.join(root, 'pack-temp');
		mkdirSync(temp);
		const output = path.join(temp, 'output');
		const result = bash(
			PACK,
			{
				RUNNER_TEMP: temp,
				RELEASE_DIR: path.join(temp, 'release'),
				VERSION: '0.2.0',
				GITHUB_OUTPUT: output
			},
			project
		);
		return {
			result,
			outputs: outputs(output),
			tarball: path.join(temp, 'release/convex-vite-0.2.0.tgz')
		};
	}

	it('records the sha256 of a tarball with the expected publishConfig', () => {
		const { result, outputs, tarball } = pack(POLICY);

		expect(result.status, result.stderr).toBe(0);
		expect(outputs).toEqual({ sha256: sha256(readFileSync(tarball)) });
	});

	it.each([
		['no publishConfig', undefined],
		['no provenance', { access: 'public' }],
		['an extra registry', { ...POLICY, registry: 'https://evil.example/' }]
	])('rejects a tarball with %s', (_, publishConfig) => {
		const { result, outputs } = pack(publishConfig);

		expect(result.status).not.toBe(0);
		expect(result.stdout).toContain('::error::The tarball manifest is');
		expect(outputs).toEqual({});
	});
});

describe('tarball publish', () => {
	function publish(expected: string) {
		const release = path.join(root, 'release');
		mkdirSync(release);
		writeFileSync(path.join(release, 'convex-vite-0.2.0.tgz'), 'packed bytes');
		return bash(PUBLISH, {
			PATH: npmPath(),
			NPM_LOG: path.join(root, 'npm.log'),
			RELEASE_DIR: release,
			VERSION: '0.2.0',
			SHA256: expected,
			GITHUB_STEP_SUMMARY: path.join(root, 'publish-summary')
		});
	}

	it('publishes the tarball whose sha256 the pack job recorded', () => {
		const result = publish(sha256('packed bytes'));

		expect(result.status, result.stderr).toBe(0);
		expect(npmCalls()).toEqual([
			`publish ${path.join(root, 'release/convex-vite-0.2.0.tgz')} --access public --ignore-scripts --registry https://registry.npmjs.org/`
		]);
	});

	it('publishes nothing on a sha256 mismatch', () => {
		const result = publish(sha256('other bytes'));

		expect(result.status).not.toBe(0);
		expect(result.stdout).toContain('is not the tarball the pack job checked');
		expect(npmCalls()).toEqual([]);
	});
});

describe('GitHub release', () => {
	const { pack, 'github-release': release } = workflow.jobs;
	const PIN = /^stickerdaniel\/release-captain@([0-9a-f]{40})$/u;

	it('calls the shared release workflow at the action pin', () => {
		const actionPin = (pack?.steps ?? []).flatMap((step) => PIN.exec(step.uses ?? '')?.[1] ?? []);
		expect(actionPin).toHaveLength(1);
		expect(release?.uses).toBe(
			`stickerdaniel/release-captain/.github/workflows/github-release.yml@${actionPin[0]}`
		);
	});

	it('gives only the release job contents: write, after a successful publish', () => {
		expect(workflow.permissions).toEqual({ contents: 'read' });
		expect(release?.permissions).toEqual({ contents: 'write' });
		expect(release?.needs).toEqual(['pack', 'publish']);
		expect(release?.if).toBeUndefined();
		const writers = Object.entries(workflow.jobs).filter(
			([, job]) => (job.permissions ?? workflow.permissions)?.contents === 'write'
		);
		expect(writers.map(([id]) => id)).toEqual(['github-release']);
	});

	it('releases the notes witness of the pack job at the published commit', () => {
		const notes = pack?.steps?.find((step) => step.id === 'notes');
		expect(notes?.if).toBe("steps.version.outputs.publish == 'true'");
		expect(notes?.with).toMatchObject({
			check: 'release-notes',
			'release-tag': 'v${{ steps.version.outputs.version }}',
			'notes-artifact': 'release-notes'
		});
		expect(pack?.outputs).toMatchObject({
			'notes-artifact-id': '${{ steps.notes.outputs.notes-artifact-id }}',
			'notes-sha256': '${{ steps.notes.outputs.notes-sha256 }}'
		});
		expect(release?.with).toEqual({
			tag: 'v${{ needs.pack.outputs.version }}',
			commit: '${{ github.sha }}',
			mode: 'create',
			'notes-artifact-id': '${{ needs.pack.outputs.notes-artifact-id }}',
			'notes-sha256': '${{ needs.pack.outputs.notes-sha256 }}'
		});
	});
});
