// @vitest-environment node
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createServer, type Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import {
	createServer as createViteServer,
	createServerModuleRunner,
	resolveConfig,
	type Plugin,
	type ViteDevServer
} from 'vite';
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { loadKeys, startBackend, stopStale, waitUntilReady } from '../src/backend.js';
import { ensureBinary, platformTarget, type BackendVersion } from '../src/binary.js';
import { convexVite, type ConvexViteOptions, type StartupOutcome } from '../src/index.js';
import { bindable, startPair } from '../src/ports.js';
import { VERSION as FAKE_VERSION } from './global-setup.js';

const VERSION = FAKE_VERSION as BackendVersion;
const ASSET = `${VERSION}/${platformTarget()}.zip`;
const EXE = process.platform === 'win32' ? '.exe' : '';
const FAKE_CLI = `
const fs = require('node:fs');
const args = process.argv.slice(2, process.argv.indexOf('--url'));
fs.appendFileSync(process.env.FAKE_EVENTS, JSON.stringify({ cli: args }) + '\\n');
const mark = (at) => process.env.FAKE_TIMELINE && fs.appendFileSync(process.env.FAKE_TIMELINE, at + '\\n');
if (args[0] === 'deploy') mark('start');
const delay = Number(args[0] === 'deploy' ? (process.env.FAKE_DEPLOY_DELAY_MS ?? 0) : 0);
if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
if (args[0] === 'deploy') mark('end');
console.log('cli ran ' + args[0]);
const failed = args[0] === 'deploy' ? process.env.FAKE_DEPLOY_EXIT : args[1] === process.env.FAKE_FAIL_RUN ? '7' : process.env.FAKE_SEED_EXIT;
process.exit(Number(failed ?? 0));
`;
const ownSignalListeners = new Set(process.listeners('SIGTERM'));
const ownExitListeners = new Set(process.listeners('exit'));
const fakeCacheDir = inject('fakeCacheDir');
const fakeBinary = path.join(fakeCacheDir, `convex-local-backend-${VERSION}${EXE}`);

let root: string;
const touched = [
	'FAKE_BACKEND_EXIT_AFTER_MS',
	'FAKE_EVENTS',
	'FAKE_DEPLOY_EXIT',
	'FAKE_SEED_EXIT',
	'FAKE_KEYGEN_DELAY_MS',
	'FAKE_DEPLOY_DELAY_MS',
	'FAKE_TIMELINE',
	'FAKE_FAIL_RUN',
	'FAKE_LISTEN_DELAY_MS',
	'FAKE_BACKEND_ENV',
	'FAKE_BACKEND_INTERRUPTS',
	'FAKE_BACKEND_TEMPORARY',
	'INDEX_WORKERS_MAX_BACKOFF',
	'VITE_CONVEX_URL',
	'VITE_CONVEX_SITE_URL'
] as const;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'convex-local-'));
});

afterEach(() => {
	for (const name of touched) delete process.env[name];
	fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function zipOf(name: string, content: string): Uint8Array<ArrayBuffer> {
	const data = Buffer.from(content);
	const file = Buffer.from(name);
	const crc = crc32(data);
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(10, 4);
	local.writeUInt32LE(crc, 14);
	local.writeUInt32LE(data.length, 18);
	local.writeUInt32LE(data.length, 22);
	local.writeUInt16LE(file.length, 26);
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(10, 4);
	central.writeUInt16LE(10, 6);
	central.writeUInt32LE(crc, 16);
	central.writeUInt32LE(data.length, 20);
	central.writeUInt32LE(data.length, 24);
	central.writeUInt16LE(file.length, 28);
	const centralOffset = local.length + file.length + data.length;
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(central.length + file.length, 12);
	end.writeUInt32LE(centralOffset, 16);
	return new Uint8Array(Buffer.concat([local, file, data, central, file, end]));
}

const digestOf = (bytes: Uint8Array) =>
	`sha256:${createHash('sha256').update(bytes).digest('hex')}` as const;

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as { port: number };
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function occupy(port: number): Promise<Server> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, '127.0.0.1', resolve);
	});
	return server;
}

const release = (servers: Server[]) =>
	Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));

const LAST_START = 3408;

async function stateDirWhere(
	accept: (start: number) => boolean | Promise<boolean>,
	name = 'state'
): Promise<{ stateDir: string; start: number }> {
	for (let index = 0; index < 1_000; index++) {
		const stateDir = path.join(root, `${name}-${index}`);
		const start = startPair(stateDir);
		if (await accept(start)) return { stateDir, start };
	}
	throw new Error('No state directory has a matching start pair');
}

const freeFrom = async (start: number, pairs: number) =>
	start + 2 * pairs - 2 <= LAST_START &&
	(
		await Promise.all(Array.from({ length: 2 * pairs }, (_, index) => bindable(start + index)))
	).every(Boolean);

const temporaryFile = () => (process.env.FAKE_BACKEND_TEMPORARY = path.join(root, 'temporary'));

const readyUrl = (logs: string[]) =>
	logs.find((line) => line.startsWith('Backend ready at '))?.slice('Backend ready at '.length);

function fakeFetch(responses: Array<() => Response>) {
	const calls: Array<{ url: string; auth: string | undefined }> = [];
	const fetcher = (async (url: string, init?: RequestInit) => {
		calls.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization });
		const next = responses.shift();
		if (next === undefined) throw new Error(`unexpected fetch ${url}`);
		return next();
	}) as typeof fetch;
	return { fetcher, calls };
}

describe('ensureBinary', () => {
	const archive = (content = '#!/bin/sh\nexit 0\n') => zipOf(`convex-local-backend${EXE}`, content);

	it('publishes the archive from the release API when its digest matches', async () => {
		const bytes = archive();
		const { fetcher, calls } = fakeFetch([() => new Response(bytes)]);
		const binary = await ensureBinary({
			version: VERSION,
			assets: { [ASSET]: { id: 42, digest: digestOf(bytes) } },
			cacheDir: path.join(root, 'cache'),
			fetch: fetcher
		});
		expect(calls.map((call) => call.url)).toEqual([
			'https://api.github.com/repos/get-convex/convex-backend/releases/assets/42'
		]);
		expect(fs.readFileSync(binary, 'utf8')).toBe('#!/bin/sh\nexit 0\n');
		expect(fs.readdirSync(path.join(root, 'cache')).sort()).toEqual([
			path.basename(binary),
			`${path.basename(binary)}.sha256`
		]);
	});

	it('downloads again when the pin differs from the recorded digest', async () => {
		const cacheDir = path.join(root, 'cache');
		const [first, second] = [archive('first'), archive('second')];
		const { fetcher, calls } = fakeFetch([() => new Response(first), () => new Response(second)]);
		for (const bytes of [first, second]) {
			await ensureBinary({
				version: VERSION,
				assets: { [ASSET]: { id: 42, digest: digestOf(bytes) } },
				cacheDir,
				fetch: fetcher
			});
		}
		expect(calls).toHaveLength(2);
		const binary = path.join(cacheDir, `convex-local-backend-${VERSION}${EXE}`);
		expect(fs.readFileSync(binary, 'utf8')).toBe('second');
	});

	it('replaces a cached binary that has no recorded digest', async () => {
		const cacheDir = path.join(root, 'cache');
		const binary = path.join(cacheDir, `convex-local-backend-${VERSION}${EXE}`);
		fs.mkdirSync(cacheDir, { recursive: true });
		fs.writeFileSync(binary, 'unverified');
		const bytes = archive();
		const release = {
			assets: [{ id: 42, name: `${platformTarget()}.zip`, digest: digestOf(bytes) }]
		};
		const { fetcher, calls } = fakeFetch([() => Response.json(release), () => new Response(bytes)]);
		await ensureBinary({ version: VERSION, cacheDir, fetch: fetcher });
		expect(calls).toHaveLength(2);
		expect(fs.readFileSync(binary, 'utf8')).toBe('#!/bin/sh\nexit 0\n');
	});

	it('falls back to the release download link once the API rate limit is spent', async () => {
		const bytes = archive();
		const spent = () =>
			new Response('limit', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
		const { fetcher, calls } = fakeFetch([spent, () => new Response(bytes)]);
		await ensureBinary({
			version: VERSION,
			assets: { [ASSET]: { id: 42, digest: digestOf(bytes) } },
			cacheDir: path.join(root, 'cache'),
			fetch: fetcher
		});
		expect(calls[1]).toEqual({
			url: `https://github.com/get-convex/convex-backend/releases/download/${VERSION}/${platformTarget()}.zip`,
			auth: undefined
		});
	});

	it('retries a digest mismatch, then fails and publishes nothing', async () => {
		const bytes = archive();
		const { fetcher, calls } = fakeFetch([1, 2, 3].map(() => () => new Response(bytes)));
		await expect(
			ensureBinary({
				version: VERSION,
				assets: { [ASSET]: { id: 42, digest: `sha256:${'0'.repeat(64)}` } },
				cacheDir: path.join(root, 'cache'),
				fetch: fetcher,
				retryDelayMs: () => 0
			})
		).rejects.toThrow(/has digest sha256:[0-9a-f]{64}, expected sha256:0{64}/);
		expect(calls).toHaveLength(3);
		expect(fs.readdirSync(path.join(root, 'cache'))).toEqual([]);
	});

	it('retries a server error and succeeds', async () => {
		const bytes = archive();
		const { fetcher, calls } = fakeFetch([
			() => new Response('down', { status: 503 }),
			() => new Response(bytes)
		]);
		await ensureBinary({
			version: VERSION,
			assets: { [ASSET]: { id: 42, digest: digestOf(bytes) } },
			cacheDir: path.join(root, 'cache'),
			fetch: fetcher,
			retryDelayMs: () => 0
		});
		expect(calls).toHaveLength(2);
	});

	it('reads the digest from the release when no assets are pinned', async () => {
		const bytes = archive();
		const release = {
			assets: [
				{ id: 42, name: `${platformTarget()}.zip`, digest: digestOf(bytes) },
				{ id: 43, name: 'LICENSE.md', digest: null }
			]
		};
		const { fetcher, calls } = fakeFetch([() => Response.json(release), () => new Response(bytes)]);
		const binary = await ensureBinary({
			version: VERSION,
			cacheDir: path.join(root, 'cache'),
			fetch: fetcher
		});
		expect(calls.map((call) => call.url)).toEqual([
			`https://api.github.com/repos/get-convex/convex-backend/releases/tags/${VERSION}`,
			'https://api.github.com/repos/get-convex/convex-backend/releases/assets/42'
		]);
		expect(fs.readFileSync(binary, 'utf8')).toBe('#!/bin/sh\nexit 0\n');
	});

	it('refuses an asset the release lists without a digest', async () => {
		const release = { assets: [{ id: 42, name: `${platformTarget()}.zip`, digest: null }] };
		const { fetcher } = fakeFetch([() => Response.json(release)]);
		await expect(
			ensureBinary({ version: VERSION, cacheDir: path.join(root, 'cache'), fetch: fetcher })
		).rejects.toThrow(`No SHA-256 digest for ${ASSET}`);
	});

	it('fails at once on a client error', async () => {
		const { fetcher, calls } = fakeFetch([() => new Response('gone', { status: 404 })]);
		await expect(
			ensureBinary({
				version: VERSION,
				assets: { [ASSET]: { id: 42, digest: `sha256:${'0'.repeat(64)}` } },
				cacheDir: path.join(root, 'cache'),
				fetch: fetcher,
				retryDelayMs: () => 0
			})
		).rejects.toThrow(/answered 404/);
		expect(calls).toHaveLength(1);
	});
});

describe('backend process', () => {
	async function boot(stateDir: string) {
		const keys = await loadKeys(stateDir, fakeBinary, 'convex-vite');
		const port = await freePort();
		return startBackend({
			binary: fakeBinary,
			stateDir,
			keys,
			port,
			siteProxyPort: await freePort()
		});
	}

	it('reports an exit with its code and the last backend output', async () => {
		process.env.FAKE_BACKEND_EXIT_AFTER_MS = '300';
		const backend = await boot(path.join(root, 'state'));
		const exit = await backend.exited;
		expect(exit.code).toBe(7);
		expect(exit.output).toContain('fatal: database disk image is malformed');
	});

	it('caps the index worker backoff unless the environment sets it', async () => {
		delete process.env.INDEX_WORKERS_MAX_BACKOFF;
		const seen = (process.env.FAKE_BACKEND_ENV = path.join(root, 'backend-env'));
		const read = () => fs.readFileSync(seen, 'utf8').trim().split('\n');
		const first = await boot(path.join(root, 'capped'));
		await vi.waitFor(() => expect(read()).toEqual(['1000']));
		first.stop();
		process.env.INDEX_WORKERS_MAX_BACKOFF = '5000';
		const second = await boot(path.join(root, 'chosen'));
		await vi.waitFor(() => expect(read()).toEqual(['1000', '5000']));
		second.stop();
	});

	it('stays silent when stop() ends the backend', async () => {
		const backend = await boot(path.join(root, 'state'));
		backend.stop();
		const outcome = await Promise.race([
			backend.exited.then(() => 'reported'),
			new Promise((resolve) => setTimeout(() => resolve('silent'), 500))
		]);
		expect(outcome).toBe('silent');
	});

	it.skipIf(process.platform === 'win32').each([1, 2])(
		'lets a backend that exits on interrupt %i remove its temporary files',
		async (interrupts) => {
			const temporary = temporaryFile();
			process.env.FAKE_BACKEND_INTERRUPTS = String(interrupts);
			const backend = await boot(path.join(root, 'state'));
			await waitUntilReady(backend.url, backend.keys, backend.exited, 5_000);
			expect(fs.existsSync(temporary)).toBe(true);
			await backend.stop();
			expect(fs.existsSync(temporary)).toBe(false);
		}
	);

	it('ends a backend that ignores every interrupt', { timeout: 15_000 }, async () => {
		process.env.FAKE_BACKEND_INTERRUPTS = 'Infinity';
		const stateDir = path.join(root, 'state');
		const backend = await boot(stateDir);
		await waitUntilReady(backend.url, backend.keys, backend.exited, 5_000);
		const { pid } = JSON.parse(fs.readFileSync(`${stateDir}.pid`, 'utf8'));
		await backend.stop();
		expect(() => process.kill(pid, 0)).toThrow();
	});

	it('stops a stale backend that still answers on its recorded port', async () => {
		const temporary = temporaryFile();
		const stateDir = path.join(root, 'state');
		const stale = await boot(stateDir);
		await waitUntilReady(stale.url, stale.keys, stale.exited, 5_000);
		const record = fs.readFileSync(`${stateDir}.pid`, 'utf8');
		const { pid } = JSON.parse(record);
		expect(await stopStale(stateDir, 'other-name')).toBe(false);
		expect(() => process.kill(pid, 0)).not.toThrow();
		fs.writeFileSync(`${stateDir}.pid`, record);
		expect(await stopStale(stateDir, 'convex-vite')).toBe(true);
		expect(() => process.kill(pid, 0)).toThrow();
		if (process.platform !== 'win32') expect(fs.existsSync(temporary)).toBe(false);
	});

	it('waits only for a backend that accepts its own admin key', async () => {
		const foreign = await boot(path.join(root, 'foreign'));
		const own = await loadKeys(path.join(root, 'own'), fakeBinary, 'convex-vite');
		await expect(waitUntilReady(foreign.url, own, foreign.exited, 1_000)).rejects.toThrow(
			'did not answer within 1000 ms'
		);
		await waitUntilReady(foreign.url, foreign.keys, foreign.exited, 5_000);
		foreign.stop();
	});

	it.skipIf(process.platform === 'win32')(
		'stops the previous backend after a reset removed its state',
		async () => {
			const stateDir = path.join(root, 'state');
			const stale = await boot(stateDir);
			await waitUntilReady(stale.url, stale.keys, stale.exited, 5_000);
			fs.rmSync(stateDir, { recursive: true, force: true });
			expect(await stopStale(stateDir, 'convex-vite')).toBe(true);
			expect(
				await fetch(`${stale.url}/instance_name`).then(
					() => true,
					() => false
				)
			).toBe(false);
		}
	);
});

describe('convexVite plugin', () => {
	function project() {
		const projectDir = path.join(root, 'project');
		const convex = path.join(projectDir, 'node_modules', 'convex');
		fs.mkdirSync(path.join(convex, 'bin'), { recursive: true });
		fs.writeFileSync(path.join(projectDir, 'package.json'), '{}');
		fs.writeFileSync(
			path.join(convex, 'package.json'),
			JSON.stringify({ name: 'convex', bin: { convex: 'bin/main.js' } })
		);
		fs.writeFileSync(path.join(convex, 'bin', 'main.js'), FAKE_CLI);
		process.env.FAKE_EVENTS = path.join(root, 'events.jsonl');
		return { projectDir, cacheDir: fakeCacheDir };
	}

	const events = (): Array<{
		cli?: string[];
		env?: Array<{ name: string; value: string | null }>;
	}> =>
		fs.existsSync(process.env.FAKE_EVENTS!)
			? fs
					.readFileSync(process.env.FAKE_EVENTS!, 'utf8')
					.trim()
					.split('\n')
					.map((line) => JSON.parse(line))
			: [];

	function fakeServer(
		mode: 'listening' | 'pending' | 'middleware' = 'listening',
		watch: { cwd?: string } | null = null
	) {
		const httpServer =
			mode === 'middleware'
				? null
				: Object.assign(new EventEmitter(), {
						listening: mode === 'listening',
						address: () => ({ port: 5173 })
					});
		const watcher = Object.assign(new EventEmitter(), { add: () => {} });
		const server = {
			httpServer,
			watcher,
			config: { server: { watch } },
			resolvedUrls: { local: ['http://localhost:5173/'], network: [] }
		} as unknown as ViteDevServer;
		const listen = () => {
			httpServer!.listening = true;
			httpServer!.emit('listening');
		};
		return { server, listen, watcher };
	}

	const configure = (plugin: Plugin, server: ViteDevServer) =>
		(plugin.configureServer as (server: ViteDevServer) => void)(server);

	const closeServer = (plugin: Plugin) =>
		(plugin.closeServer as (context: { reason: 'close' }) => Promise<void> | undefined)({
			reason: 'close'
		});

	async function serve(
		create = convexVite,
		extra: Partial<ConvexViteOptions> = {},
		mode: 'listening' | 'middleware' = 'listening',
		watch: { cwd?: string } | null = null,
		before: (plugin: Plugin) => Promise<unknown> = async () => {}
	) {
		const { projectDir, cacheDir } = project();
		const logs: string[] = [];
		const outcomes: StartupOutcome[] = [];
		const port = 'port' in extra ? extra.port : await freePort();
		const siteProxyPort = 'siteProxyPort' in extra ? extra.siteProxyPort : await freePort();
		const plugin = create({
			projectDir,
			stateDir: path.join(root, 'state'),
			port,
			siteProxyPort,
			backend: { version: VERSION, cacheDir },
			env: ({ resolvedUrls }) => ({
				SITE_URL: resolvedUrls!.local[0]!,
				BETTER_AUTH_SECRET: 'super-secret-value',
				RESEND_API_KEY: null
			}),
			onReady: [{ name: 'localDev:seed' }],
			onStartup: (outcome) => outcomes.push(outcome),
			log: (line) => logs.push(line),
			...extra
		});
		await before(plugin);
		const { server, watcher } = fakeServer(mode, watch);
		configure(plugin, server);
		return {
			plugin,
			projectDir,
			change: (file: string) => watcher.emit('change', path.join(projectDir, file)),
			emit: (file: string) => watcher.emit('change', file),
			outcomes,
			started: () =>
				vi.waitFor(
					() => {
						expect(outcomes, logs.join('\n')).not.toEqual([]);
						return outcomes[0]!;
					},
					{ timeout: 10_000 }
				),
			logs,
			port,
			siteProxyPort,
			url: `http://127.0.0.1:${port}`,
			close: () => closeServer(plugin)
		};
	}

	async function run(extra: Partial<ConvexViteOptions> = {}) {
		const server = await serve(convexVite, extra);
		const outcome = await server.started();
		server.close();
		return { outcome, logs: server.logs };
	}

	const answers = (url: string) =>
		fetch(`${url}/instance_name`).then(
			(response) => response.ok,
			() => false
		);

	async function terminate(whileStopping: () => void = () => {}) {
		const [handler] = process
			.listeners('SIGTERM')
			.filter((listener) => !ownSignalListeners.has(listener));
		const exit = vi.spyOn(process, 'exit');
		const code = new Promise((resolve) => exit.mockImplementation(resolve as never));
		try {
			handler!('SIGTERM');
			whileStopping();
			return await code;
		} finally {
			exit.mockRestore();
			delete (globalThis as { [key: symbol]: { shutdown?: unknown } })[
				Symbol.for('convex-vite/sessions')
			]!.shutdown;
		}
	}

	it('sets values, deploys, removes nulls, then seeds', async () => {
		const { outcome, logs } = await run();
		expect(outcome).toBe('success');
		expect(events()).toEqual([
			{
				env: [
					{ name: 'SITE_URL', value: 'http://localhost:5173/' },
					{ name: 'BETTER_AUTH_SECRET', value: 'super-secret-value' }
				]
			},
			{ cli: ['deploy'] },
			{ env: [{ name: 'RESEND_API_KEY', value: null }] },
			{ cli: ['run', 'localDev:seed', '{}'] }
		]);
		expect(logs.join('\n')).not.toContain('super-secret-value');
		expect(logs.join('\n')).not.toMatch(/convex-local\|key-/);
	});

	it('keeps removed values and skips the seed when the deploy fails', async () => {
		process.env.FAKE_DEPLOY_EXIT = '1';
		const { outcome } = await run();
		expect(outcome).toBe('failure');
		expect(events().map((event) => (event.cli ? event.cli[0] : 'env'))).toEqual(['env', 'deploy']);
	});

	it('passes every value to the backend unchanged', async () => {
		const values = { A: "I'm\\nLocal!123", B: 'quote\'"`Local!123', C: 'line\nbreak\n' };
		await run({ env: () => values });
		expect(events()[0]).toEqual({
			env: Object.entries(values).map(([name, value]) => ({ name, value }))
		});
	});

	it('hands a later backend exit with its cause to onBackendExit', async () => {
		process.env.FAKE_BACKEND_EXIT_AFTER_MS = '1500';
		const exits: string[] = [];
		const server = await serve(convexVite, {
			onBackendExit: (error) => exits.push(error.message)
		});
		expect(await server.started()).toBe('success');
		await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 5_000 });
		expect(exits[0]).toMatch(
			/exit code 7; its last output:\n[\s\S]*database disk image is malformed/
		);
		server.close();
	});

	it('keeps the backend of a restarted server when the old server closes', async () => {
		const first = await serve();
		await first.started();
		const second = await serve();
		expect(await second.started()).toBe('success');
		first.close();
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await answers(second.url)).toBe(true);
		expect(await answers(first.url)).toBe(false);
		second.close();
	});

	it('closes only after the backend is gone', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		const { pid } = JSON.parse(fs.readFileSync(path.join(root, 'state.pid'), 'utf8'));
		await server.close();
		expect(() => process.kill(pid, 0)).toThrow();
	});

	it('stops the newest backend on SIGTERM after the config module reloads', async () => {
		const first = await serve();
		await first.started();
		await first.close();
		const temporary = temporaryFile();
		vi.resetModules();
		const reloaded = await import('../src/index.js');
		const second = await serve(reloaded.convexVite);
		expect(await second.started()).toBe('success');
		expect(fs.existsSync(temporary)).toBe(true);
		expect(await terminate()).toBe(0);
		if (process.platform !== 'win32') expect(fs.existsSync(temporary)).toBe(false);
		expect(await answers(second.url)).toBe(false);
	});

	it('reports no failed startup when a signal interrupts the first deploy', async () => {
		process.env.FAKE_DEPLOY_DELAY_MS = '3000';
		process.env.FAKE_TIMELINE = path.join(root, 'timeline');
		const server = await serve();
		await vi.waitFor(() => expect(fs.existsSync(process.env.FAKE_TIMELINE!)).toBe(true), {
			timeout: 5_000
		});
		await terminate();
		await sleep(300);
		expect(server.outcomes).toEqual([]);
		expect(server.logs.join('\n')).not.toContain('Startup failed');
	});

	it('starts no deploy after a signal', async () => {
		process.env.FAKE_BACKEND_INTERRUPTS = '2';
		let resolveEnv: ((env: Record<string, string>) => void) | undefined;
		await serve(convexVite, { env: () => new Promise((resolve) => (resolveEnv = resolve)) });
		await vi.waitFor(() => expect(resolveEnv).toBeDefined(), { timeout: 10_000 });
		await terminate(() => resolveEnv!({}));
		await sleep(300);
		expect(events()).toEqual([]);
	});

	it.each(['before', 'after'])(
		'leaves no backend of a middleware server that restarts just %s a signal',
		async (order) => {
			process.env.FAKE_BACKEND_INTERRUPTS = '2';
			const server = await serve(convexVite, { env: () => ({}) }, 'middleware');
			expect(await server.started()).toBe('success');
			const restart = () => configure(server.plugin, fakeServer('middleware').server);
			if (order === 'before') restart();
			await terminate(order === 'after' ? restart : undefined);
			await sleep(1_500);
			expect(await answers(server.url)).toBe(false);
		}
	);

	it.each([2, Infinity])(
		'leaves no backend that exits on interrupt %d when other code ends the process',
		async (interrupts) => {
			const temporary = temporaryFile();
			process.env.FAKE_BACKEND_INTERRUPTS = String(interrupts);
			const server = await serve();
			expect(await server.started()).toBe('success');
			const { pid } = JSON.parse(fs.readFileSync(path.join(root, 'state.pid'), 'utf8'));
			const hooks = process.listeners('exit').filter((hook) => !ownExitListeners.has(hook));
			expect(hooks).toHaveLength(1);
			hooks[0]!(0);
			await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
			if (interrupts === 2 && process.platform !== 'win32') {
				expect(fs.existsSync(temporary)).toBe(false);
			}
			await server.close();
		}
	);

	it('waits for a stale backend whose stop a signal interrupts', async () => {
		process.env.FAKE_BACKEND_INTERRUPTS = '2';
		const stateDir = path.join(root, 'state');
		const keys = await loadKeys(stateDir, fakeBinary, 'convex-vite');
		const [port, siteProxyPort] = [await freePort(), await freePort()];
		const stale = startBackend({ binary: fakeBinary, stateDir, keys, port, siteProxyPort });
		await waitUntilReady(stale.url, keys, stale.exited, 5_000);
		const { pid } = JSON.parse(fs.readFileSync(`${stateDir}.pid`, 'utf8'));
		await serve();
		await vi.waitFor(async () => expect(await answers(stale.url)).toBe(false));
		await terminate();
		expect(() => process.kill(pid, 0)).toThrow();
	});

	it('starts a backend for each server that reuses the plugin across a restart', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		const replacement = fakeServer('pending');
		configure(server.plugin, replacement.server);
		server.close();
		await vi.waitFor(async () => expect(await answers(server.url)).toBe(false));
		replacement.listen();
		await vi.waitFor(() => expect(server.outcomes).toEqual(['success', 'success']), {
			timeout: 10_000
		});
		expect(await answers(server.url)).toBe(true);
		server.close();
	});

	it('keeps the backend while a replacement server never listens', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		configure(server.plugin, fakeServer('pending').server);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await answers(server.url)).toBe(true);
		server.close();
	});

	it('stops the backend of a middleware-mode server on close', async () => {
		const server = await serve(convexVite, {}, 'middleware');
		expect(await server.started()).toBe('success');
		server.close();
		await vi.waitFor(async () => expect(await answers(server.url)).toBe(false));
	});

	it('leaves a replacement backend alone when env resolves after close', async () => {
		let resolveEnv: ((env: Record<string, string>) => void) | undefined;
		const late = await serve(convexVite, {
			env: () => new Promise((resolve) => (resolveEnv = resolve))
		});
		await vi.waitFor(() => expect(resolveEnv).toBeDefined(), { timeout: 10_000 });
		late.close();
		await vi.waitFor(async () => expect(await answers(late.url)).toBe(false));
		const replacement = await serve(convexVite, {
			port: late.port,
			siteProxyPort: late.siteProxyPort
		});
		expect(await replacement.started()).toBe('success');
		resolveEnv!({ LATE: 'value' });
		expect(await late.started()).toBe('failure');
		await new Promise((resolve) => setTimeout(resolve, 500));
		const changes = events().flatMap((event) => event.env ?? []);
		expect(changes.map((change) => change.name)).not.toContain('LATE');
		expect(events().filter((event) => event.cli?.[0] === 'deploy')).toHaveLength(1);
		expect(late.logs.join('\n')).not.toContain('Backend ready');
		replacement.close();
	});

	it('resolves a relative projectDir and cacheDir', async () => {
		const { projectDir } = project();
		const relativeProject = path.relative(process.cwd(), projectDir);
		const { outcome } = await run({
			projectDir: relativeProject,
			stateDir: 'state',
			backend: { version: VERSION, cacheDir: path.relative(projectDir, fakeCacheDir) }
		});
		expect(outcome).toBe('success');
	});

	const deploys = () => events().filter((event) => event.cli?.[0] === 'deploy').length;
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	it('redeploys once after a burst of changes in the functions directory', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		for (let i = 0; i < 3; i++) server.change('convex/messages.ts');
		await vi.waitFor(() => expect(deploys()).toBe(2), { timeout: 5_000 });
		await sleep(800);
		expect(deploys()).toBe(2);
		server.close();
	});

	it('ignores generated files and files outside the functions directory', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		const component = path.join(server.projectDir, 'convex', 'components', 'mail');
		fs.mkdirSync(component, { recursive: true });
		fs.writeFileSync(path.join(component, 'convex.config.ts'), '');
		server.change('convex/_generated/api.d.ts');
		server.change('convex/components/mail/_generated/api.ts');
		server.change('src/main.ts');
		await sleep(800);
		expect(deploys()).toBe(1);
		server.close();
	});

	it('redeploys user code in a directory named _generated', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		server.change('convex/features/_generated/message.ts');
		await vi.waitFor(() => expect(deploys()).toBe(2), { timeout: 5_000 });
		server.close();
	});

	it('ignores backend files when stateDir is the functions directory', async () => {
		const server = await serve(convexVite, { stateDir: 'convex' });
		expect(await server.started()).toBe('success');
		server.change('convex/backend.log');
		server.change('convex/keys.json');
		server.change('convex/convex_local_backend.sqlite3-wal');
		server.change('convex/convex_local_storage/modules/a.blob');
		await sleep(800);
		expect(deploys()).toBe(1);
		server.change('convex/messages.ts');
		await vi.waitFor(() => expect(deploys()).toBe(2), { timeout: 5_000 });
		server.close();
	});

	it('redeploys a file in stateDir that the backend does not own', async () => {
		const server = await serve(convexVite, { stateDir: 'convex' });
		expect(await server.started()).toBe('success');
		server.change('convex/convex_local_backend.sqlite3-fixtures.json');
		await vi.waitFor(() => expect(deploys()).toBe(2), { timeout: 5_000 });
		server.close();
	});

	it('finishes the startup with the first redeploy after a failed deploy', async () => {
		process.env.FAKE_DEPLOY_EXIT = '1';
		const server = await serve();
		expect(await server.started()).toBe('failure');
		expect(await answers(server.url)).toBe(true);
		delete process.env.FAKE_DEPLOY_EXIT;
		server.change('convex/messages.ts');
		await vi.waitFor(() => expect(server.logs.join('\n')).toContain('Backend ready at'), {
			timeout: 5_000
		});
		expect(events().slice(1)).toEqual([
			{ cli: ['deploy'] },
			{ cli: ['deploy'] },
			{ env: [{ name: 'RESEND_API_KEY', value: null }] },
			{ cli: ['run', 'localDev:seed', '{}'] }
		]);
		server.close();
	});

	it('resumes onReady at the function that failed', async () => {
		process.env.FAKE_FAIL_RUN = 'seed:second';
		const server = await serve(convexVite, {
			onReady: [{ name: 'seed:insert' }, { name: 'seed:second' }]
		});
		expect(await server.started()).toBe('failure');
		delete process.env.FAKE_FAIL_RUN;
		server.change('convex/seed.ts');
		await vi.waitFor(() => expect(server.logs.join('\n')).toContain('Backend ready at'), {
			timeout: 5_000
		});
		const runs = events().flatMap((event) => (event.cli?.[0] === 'run' ? [event.cli[1]] : []));
		expect(runs).toEqual(['seed:insert', 'seed:second', 'seed:second']);
		expect(events().filter((event) => event.env?.[0]?.value === null)).toHaveLength(1);
		server.close();
	});

	it('redeploys a _generated file beside convex.config.js', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		const component = path.join(server.projectDir, 'convex', 'components', 'legacy');
		fs.mkdirSync(component, { recursive: true });
		fs.writeFileSync(path.join(component, 'convex.config.js'), '');
		server.change('convex/components/legacy/_generated/helpers.ts');
		await vi.waitFor(() => expect(deploys()).toBe(2), { timeout: 5_000 });
		server.close();
	});

	it('redeploys when stateDir contains the functions directory', async () => {
		const server = await serve(convexVite, { stateDir: '.' });
		expect(await server.started()).toBe('success');
		server.change('convex/messages.ts');
		await vi.waitFor(() => expect(deploys()).toBe(2), { timeout: 5_000 });
		server.close();
	});

	it('ignores its own state inside a functions directory of "."', async () => {
		fs.mkdirSync(path.join(root, 'project'), { recursive: true });
		fs.writeFileSync(path.join(root, 'project', 'convex.json'), JSON.stringify({ functions: '.' }));
		const server = await serve(convexVite, { stateDir: 'state' });
		expect(await server.started()).toBe('success');
		server.change('state/backend.log');
		server.change('state.pid');
		await sleep(800);
		expect(deploys()).toBe(1);
		server.change('messages.ts');
		await vi.waitFor(() => expect(deploys()).toBe(2), { timeout: 5_000 });
		server.close();
	});

	it('resolves relative watcher paths against the watch cwd', async () => {
		const server = await serve(convexVite, {}, 'listening', { cwd: path.join(root, 'project') });
		expect(await server.started()).toBe('success');
		server.emit(path.join('convex', 'messages.ts'));
		await vi.waitFor(() => expect(deploys()).toBe(2), { timeout: 5_000 });
		server.close();
	});

	it('starts with a convex.json that holds no object', async () => {
		fs.mkdirSync(path.join(root, 'project'), { recursive: true });
		fs.writeFileSync(path.join(root, 'project', 'convex.json'), 'null');
		const server = await serve();
		expect(await server.started()).toBe('success');
		server.close();
	});

	it('kills a running deploy when the server closes', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		process.env.FAKE_DEPLOY_DELAY_MS = '3000';
		process.env.FAKE_TIMELINE = path.join(root, 'timeline');
		server.change('convex/messages.ts');
		await vi.waitFor(() => expect(fs.existsSync(process.env.FAKE_TIMELINE!)).toBe(true), {
			timeout: 5_000
		});
		server.close();
		await sleep(3_500);
		expect(fs.readFileSync(process.env.FAKE_TIMELINE!, 'utf8').trim()).toBe('start');
	});

	it('kills a running deploy on SIGTERM', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		process.env.FAKE_DEPLOY_DELAY_MS = '3000';
		process.env.FAKE_TIMELINE = path.join(root, 'timeline');
		server.change('convex/messages.ts');
		await vi.waitFor(() => expect(fs.existsSync(process.env.FAKE_TIMELINE!)).toBe(true), {
			timeout: 5_000
		});
		expect(await terminate()).toBe(0);
		await sleep(3_500);
		expect(fs.readFileSync(process.env.FAKE_TIMELINE!, 'utf8').trim()).toBe('start');
	});

	it('starts the follow-up deploy after the last change', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		process.env.FAKE_DEPLOY_DELAY_MS = '1500';
		const timeline = (process.env.FAKE_TIMELINE = path.join(root, 'timeline'));
		server.change('convex/messages.ts');
		await vi.waitFor(() => expect(fs.existsSync(timeline)).toBe(true), { timeout: 5_000 });
		await sleep(400);
		server.change('convex/messages.ts');
		await sleep(900);
		server.change('convex/messages.ts');
		await sleep(4_000);
		expect(fs.readFileSync(timeline, 'utf8').trim().split('\n')).toEqual([
			'start',
			'end',
			'start',
			'end'
		]);
		server.close();
	}, 15_000);

	it('watches nothing when watch is false', async () => {
		const server = await serve(convexVite, { watch: false });
		expect(await server.started()).toBe('success');
		server.change('convex/messages.ts');
		await sleep(800);
		expect(deploys()).toBe(1);
		server.close();
	});

	it('keeps the backend after a failed redeploy and retries on the next change', async () => {
		const server = await serve();
		expect(await server.started()).toBe('success');
		process.env.FAKE_DEPLOY_EXIT = '1';
		server.change('convex/messages.ts');
		await vi.waitFor(() => expect(server.logs.join('\n')).toContain('Redeploy failed'), {
			timeout: 5_000
		});
		expect(await answers(server.url)).toBe(true);
		delete process.env.FAKE_DEPLOY_EXIT;
		server.change('convex/messages.ts');
		await vi.waitFor(() => expect(server.logs.at(-1)).toBe('cli ran deploy'), {
			timeout: 5_000
		});
		expect(deploys()).toBe(3);
		server.close();
	});

	it('runs one redeploy at a time', async () => {
		process.env.FAKE_DEPLOY_DELAY_MS = '800';
		const server = await serve();
		expect(await server.started()).toBe('success');
		process.env.FAKE_TIMELINE = path.join(root, 'timeline');
		server.change('convex/messages.ts');
		await vi.waitFor(() => expect(fs.existsSync(process.env.FAKE_TIMELINE!)).toBe(true), {
			timeout: 5_000
		});
		server.change('convex/messages.ts');
		await vi.waitFor(
			() =>
				expect(fs.readFileSync(process.env.FAKE_TIMELINE!, 'utf8').trim().split('\n')).toEqual([
					'start',
					'end',
					'start',
					'end'
				]),
			{ timeout: 10_000 }
		);
		server.close();
	});

	it('redeploys a change made while the backend starts', async () => {
		const server = await serve();
		server.change('convex/messages.ts');
		expect(await server.started()).toBe('success');
		await vi.waitFor(() => expect(deploys()).toBe(2), { timeout: 5_000 });
		server.close();
	});

	it('watches the functions directory named in convex.json', async () => {
		fs.mkdirSync(path.join(root, 'project'), { recursive: true });
		fs.writeFileSync(
			path.join(root, 'project', 'convex.json'),
			JSON.stringify({ functions: 'src/convex/' })
		);
		const server = await serve();
		expect(await server.started()).toBe('success');
		server.change('convex/messages.ts');
		server.change('src/convex/messages.ts');
		await vi.waitFor(() => expect(deploys()).toBe(2), { timeout: 5_000 });
		server.close();
	});

	it('reports a failed seed as a failed startup', async () => {
		process.env.FAKE_SEED_EXIT = '7';
		const { outcome } = await run();
		expect(outcome).toBe('failure');
	});

	it('leaves the newest backend and keys alone when a closed startup finishes late', async () => {
		const lateKeygenMs = 6_000;
		const begun = Date.now();
		process.env.FAKE_KEYGEN_DELAY_MS = String(lateKeygenMs);
		const late = await serve();
		await new Promise((resolve) => setTimeout(resolve, 500));
		late.close();
		process.env.FAKE_KEYGEN_DELAY_MS = '0';
		const newest = await serve();
		expect(await newest.started()).toBe('success');
		expect(Date.now() - begun).toBeLessThan(lateKeygenMs);
		const keys = fs.readFileSync(path.join(root, 'state', 'keys.json'), 'utf8');
		await new Promise((resolve) =>
			setTimeout(resolve, lateKeygenMs + 1_000 - (Date.now() - begun))
		);
		expect(await answers(newest.url)).toBe(true);
		expect(fs.readFileSync(path.join(root, 'state', 'keys.json'), 'utf8')).toBe(keys);
		newest.close();
	}, 15_000);

	const automatic = { port: undefined, siteProxyPort: undefined };
	const published = async (plugin: Plugin) => {
		const { env } = await resolveConfig(
			{ root, configFile: false, logLevel: 'silent', plugins: [plugin] },
			'serve'
		);
		return { url: env.VITE_CONVEX_URL as string, siteUrl: env.VITE_CONVEX_SITE_URL as string };
	};

	it('starts on the published automatic ports', async () => {
		let urls = { url: '', siteUrl: '' };
		const server = await serve(convexVite, automatic, 'listening', null, async (plugin) => {
			urls = await published(plugin);
		});
		expect(await server.started()).toBe('success');
		expect(readyUrl(server.logs)).toBe(urls.url);
		expect(await answers(urls.url)).toBe(true);
		expect(await fetch(urls.siteUrl).then((response) => response.text())).toBe('site');
		server.close();
	});

	it('moves a second state directory with the same start pair to the next pair', async () => {
		const first = await stateDirWhere((start) => freeFrom(start, 2), 'first');
		const second = await stateDirWhere((start) => start === first.start, 'second');
		const running = await serve(convexVite, { ...automatic, stateDir: first.stateDir });
		expect(await running.started()).toBe('success');
		expect(readyUrl(running.logs)).toBe(`http://127.0.0.1:${first.start}`);
		const next = await published(
			convexVite({ backend: { version: VERSION }, stateDir: second.stateDir })
		);
		expect(next).toEqual({
			url: `http://127.0.0.1:${first.start + 2}`,
			siteUrl: `http://127.0.0.1:${first.start + 3}`
		});
		running.close();
	});

	it('replaces its own orphaned backend on a site-only restart', async () => {
		const siteProxyPort = await freePort();
		const options = { port: undefined, siteProxyPort };
		const orphan = await serve(convexVite, options);
		expect(await orphan.started()).toBe('success');
		const orphanUrl = readyUrl(orphan.logs)!;
		const restart = await serve(convexVite, options, 'listening', null, async (plugin) => {
			expect(await published(plugin)).toEqual({
				url: orphanUrl,
				siteUrl: `http://127.0.0.1:${siteProxyPort}`
			});
		});
		expect(await restart.started(), restart.logs.join('\n')).toBe('success');
		expect(restart.logs).toContain('Stopped a stale backend');
		expect(readyUrl(restart.logs)).toBe(orphanUrl);
		restart.close();
		orphan.close();
	});

	it('fails naming both ports when another process holds one', async () => {
		const port = await freePort();
		const blocker = await occupy(port + 1);
		const { outcome, logs } = await run({ port, siteProxyPort: port + 1 });
		expect(outcome).toBe('failure');
		expect(logs.join('\n')).toContain(`ports ${port} and ${port + 1} are not free`);
		expect(events()).toEqual([]);
		await release([blocker]);
	});

	it('waits for a slow first start within readyTimeoutMs', async () => {
		process.env.FAKE_LISTEN_DELAY_MS = '2000';
		expect((await run({ readyTimeoutMs: 10_000 })).outcome).toBe('success');
	});

	it('fails naming both ports when the backend misses readyTimeoutMs', async () => {
		process.env.FAKE_LISTEN_DELAY_MS = '3000';
		const port = await freePort();
		const siteProxyPort = await freePort();
		const { outcome, logs } = await run({ port, siteProxyPort, readyTimeoutMs: 500 });
		expect(outcome).toBe('failure');
		expect(logs.join('\n')).toContain(
			`The backend on ports ${port} and ${siteProxyPort} did not start`
		);
		expect(events()).toEqual([]);
	});

	it('fails a deploy that outlasts deployTimeoutMs', async () => {
		process.env.FAKE_DEPLOY_DELAY_MS = '5000';
		const begun = Date.now();
		const { outcome, logs } = await run({ deployTimeoutMs: 500 });
		expect(outcome).toBe('failure');
		expect(Date.now() - begun).toBeLessThan(4_000);
		expect(logs.join('\n')).toContain('convex deploy timed out after 500 ms');
	});

	it("starts in middleware mode on a pair that holds Vite's unused port", async () => {
		const { projectDir, cacheDir } = project();
		const port = await freePort();
		const siteProxyPort = await freePort();
		const outcomes: StartupOutcome[] = [];
		const server = await createViteServer({
			root: projectDir,
			configFile: false,
			logLevel: 'silent',
			appType: 'custom',
			server: { middlewareMode: true, port: siteProxyPort, hmr: false, watch: null },
			plugins: [
				convexVite({
					projectDir,
					stateDir: path.join(root, 'state'),
					port,
					siteProxyPort,
					backend: { version: VERSION, cacheDir },
					watch: false,
					onStartup: (outcome) => outcomes.push(outcome),
					log: () => {}
				})
			]
		});
		await vi.waitFor(() => expect(outcomes).toEqual(['success']), { timeout: 10_000 });
		expect(await answers(`http://127.0.0.1:${port}`)).toBe(true);
		await server.close();
	});

	it('answers SSR imports while a deploy runs', async () => {
		process.env.FAKE_DEPLOY_DELAY_MS = '3000';
		const timeline = (process.env.FAKE_TIMELINE = path.join(root, 'timeline'));
		const { projectDir, cacheDir } = project();
		fs.writeFileSync(path.join(projectDir, 'entry.js'), "export const page = 'rendered';\n");
		const server = await createViteServer({
			root: projectDir,
			configFile: false,
			logLevel: 'silent',
			appType: 'custom',
			server: { middlewareMode: true, hmr: false, watch: null },
			plugins: [
				convexVite({
					projectDir,
					stateDir: path.join(root, 'state'),
					port: await freePort(),
					siteProxyPort: await freePort(),
					backend: { version: VERSION, cacheDir },
					watch: false,
					log: () => {}
				})
			]
		});
		await vi.waitFor(() => expect(fs.existsSync(timeline)).toBe(true), { timeout: 10_000 });
		const runner = createServerModuleRunner(server.environments.ssr);
		const begun = Date.now();
		expect((await runner.import('/entry.js')).page).toBe('rendered');
		expect(Date.now() - begun).toBeLessThan(1_000);
		expect(fs.readFileSync(timeline, 'utf8').trim()).toBe('start');
		await runner.close();
		await server.close();
	});
});

describe('VITE_CONVEX_URL', () => {
	const resolved = (config: Parameters<typeof resolveConfig>[0] = {}, plugins: Plugin[] = []) =>
		resolveConfig(
			{
				root,
				configFile: false,
				logLevel: 'silent',
				...config,
				plugins: [convexVite({ backend: { version: VERSION }, port: 4321 }), ...plugins]
			},
			'serve'
		);

	it('sets the backend and site URLs for client and SSR code', async () => {
		const { env } = await resolved();
		expect(env.VITE_CONVEX_URL).toBe('http://127.0.0.1:4321');
		expect(env.VITE_CONVEX_SITE_URL).toBe('http://127.0.0.1:4322');
	});

	it.each(['VITE_CONVEX_URL', 'VITE_CONVEX_SITE_URL'])(
		'keeps %s from the process, an env file or define',
		async (key) => {
			process.env[key] = 'https://process.example';
			expect((await resolved()).env[key]).toBe('https://process.example');
			delete process.env[key];
			const defined = await resolved({
				define: { [`import.meta.env.${key}`]: '"https://define.example"' }
			});
			expect(defined.env[key]).toBeUndefined();
			fs.writeFileSync(path.join(root, '.env.local'), `${key}=https://file.example\n`);
			expect((await resolved()).env[key]).toBe('https://file.example');
		}
	);

	it.each(['VITE_CONVEX_URL', 'VITE_CONVEX_SITE_URL'])(
		'reads %s from the env directory a later plugin sets',
		async (key) => {
			const envDir = path.join(root, 'env');
			fs.mkdirSync(envDir);
			fs.writeFileSync(path.join(envDir, '.env'), `${key}=https://file.example\n`);
			const later: Plugin = { name: 'later', config: () => ({ envDir }) };
			expect((await resolved({}, [later])).env[key]).toBe('https://file.example');
		}
	);
});

describe('automatic ports', () => {
	const published = async (
		stateDir: string,
		options: Partial<ConvexViteOptions> = {},
		config: Parameters<typeof resolveConfig>[0] = {},
		plugins: Plugin[] = []
	) => {
		const { env } = await resolveConfig(
			{
				root,
				configFile: false,
				logLevel: 'silent',
				...config,
				plugins: [convexVite({ backend: { version: VERSION }, stateDir, ...options }), ...plugins]
			},
			'serve'
		);
		return {
			port: Number(new URL(env.VITE_CONVEX_URL as string).port),
			site: Number(new URL(env.VITE_CONVEX_SITE_URL as string).port)
		};
	};

	async function bootAt(stateDir: string, port: number, siteProxyPort: number) {
		const keys = await loadKeys(stateDir, fakeBinary, 'convex-vite');
		const backend = startBackend({ binary: fakeBinary, stateDir, keys, port, siteProxyPort });
		await waitUntilReady(backend.url, keys, backend.exited, 5_000);
		return backend;
	}

	it('gives different state directories their own stable start pairs at once', async () => {
		const first = await stateDirWhere((start) => freeFrom(start, 1), 'first');
		const second = await stateDirWhere(
			async (start) => start !== first.start && (await freeFrom(start, 1)),
			'second'
		);
		const [a, b] = await Promise.all([published(first.stateDir), published(second.stateDir)]);
		expect(a).toEqual({ port: first.start, site: first.start + 1 });
		expect(b).toEqual({ port: second.start, site: second.start + 1 });
		expect(await published(first.stateDir)).toEqual(a);
	});

	it.each([0, 1])('moves on when another process holds port %i of the pair', async (offset) => {
		const { stateDir, start } = await stateDirWhere((start) => freeFrom(start, 2));
		const blocker = await occupy(start + offset);
		expect(await published(stateDir)).toEqual({ port: start + 2, site: start + 3 });
		await release([blocker]);
	});

	it('keeps the pair its own previous backend still holds', async () => {
		const { stateDir, start } = await stateDirWhere((start) => freeFrom(start, 2));
		const previous = await bootAt(stateDir, start, start + 1);
		expect(await published(stateDir)).toEqual({ port: start, site: start + 1 });
		previous.stop();
	});

	it('skips the pair when its previous backend held other ports', async () => {
		const { stateDir, start } = await stateDirWhere((start) => freeFrom(start, 2));
		const previous = await bootAt(stateDir, start, await freePort());
		expect(await published(stateDir)).toEqual({ port: start + 2, site: start + 3 });
		previous.stop();
	});

	it.each([0, 1])("skips a pair whose port %i is Vite's server.port", async (offset) => {
		const { stateDir, start } = await stateDirWhere((start) => freeFrom(start, 2));
		const pair = await published(stateDir, {}, { server: { port: start + offset } });
		expect(pair).toEqual({ port: start + 2, site: start + 3 });
	});

	it('picks the primary port around a given siteProxyPort', async () => {
		const { stateDir, start } = await stateDirWhere((start) => freeFrom(start, 2));
		const siteProxyPort = await freePort();
		expect(await published(stateDir, { siteProxyPort })).toEqual({
			port: start,
			site: siteProxyPort
		});
		const blocker = await occupy(siteProxyPort);
		await expect(published(stateDir, { siteProxyPort })).rejects.toThrow(
			`siteProxyPort ${siteProxyPort} is in use`
		);
		await release([blocker]);
	});

	it("fails when an explicit port is Vite's port", async () => {
		await expect(published(path.join(root, 'state'), { port: 5172 })).rejects.toThrow(
			"Vite's port 5173 is one of the backend ports 5172 and 5173"
		);
	});

	it('hands the URL to the configResolved hook of a later plugin', async () => {
		const { stateDir, start } = await stateDirWhere((start) => freeFrom(start, 1));
		let seen: unknown;
		const later: Plugin = {
			name: 'later',
			configResolved: (config) => void (seen = config.env.VITE_CONVEX_URL)
		};
		await published(stateDir, {}, {}, [later]);
		expect(seen).toBe(`http://127.0.0.1:${start}`);
	});

	it('fails with the range when no pair is free', async () => {
		const blockers = (
			await Promise.all(
				Array.from({ length: 100 }, (_, index) => occupy(3210 + 2 * index).catch(() => undefined))
			)
		).filter((server) => server !== undefined);
		await expect(published(path.join(root, 'state'))).rejects.toThrow(
			'No free port pair between 3210 and 3409; set the port option'
		);
		await release(blockers);
	});
});
