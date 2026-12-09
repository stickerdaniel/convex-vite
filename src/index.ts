import type { Plugin, ResolvedServerUrls } from 'vite';
import {
	loadKeys,
	startBackend,
	stopStale,
	waitUntilReady,
	describeExit,
	updateEnv,
	type Backend
} from './backend.js';
import path from 'node:path';
import { ensureBinary, type BackendVersion, type PinnedAssets } from './binary.js';
import { createCli, type Cli } from './cli.js';

export { releaseAssets } from './binary.js';
export type { BackendVersion, PinnedAsset, PinnedAssets } from './binary.js';

export type StartupOutcome = 'success' | 'failure';

export type ConvexViteOptions = {
	backend: { version: BackendVersion; assets?: PinnedAssets; cacheDir?: string };
	stateDir?: string;
	port?: number;
	siteProxyPort?: number;
	projectDir?: string;
	instanceName?: string;
	env?: (server: {
		vitePort: number;
		resolvedUrls: ResolvedServerUrls | null;
	}) => Record<string, string | null> | Promise<Record<string, string | null>>;
	onReady?: ReadonlyArray<{ name: string; args?: Record<string, unknown> }>;
	deployTimeoutMs?: number;
	readyTimeoutMs?: number;
	onStartup?: (outcome: StartupOutcome) => void;
	onBackendExit?: (error: Error) => void;
	log?: (line: string) => void;
};

type Registry = { running: Backend | undefined; hooked: boolean };

const registry: Registry = ((globalThis as { [key: symbol]: Registry })[
	Symbol.for('convex-vite')
] ??= { running: undefined, hooked: false });

function hookProcessExit() {
	if (registry.hooked) return;
	registry.hooked = true;
	const stop = () => {
		registry.running?.stop();
		process.exit(0);
	};
	process.once('SIGINT', stop);
	process.once('SIGTERM', stop);
}

async function syncAndDeploy(
	backend: Backend,
	cli: Cli,
	env: Record<string, string | null>,
	options: ConvexViteOptions,
	log: (line: string) => void
) {
	const entries = Object.entries(env);
	const set = entries.filter(([, value]) => value !== null);
	const removed = entries.filter(([, value]) => value === null);
	if (set.length > 0) {
		await updateEnv(backend, set);
		log(`Set ${set.map(([name]) => name).join(', ')}`);
	}
	log('Deploying...');
	log(await cli(['deploy'], { timeoutMs: options.deployTimeoutMs ?? 60_000 }));
	if (removed.length > 0) {
		await updateEnv(backend, removed);
		log(`Removed ${removed.map(([name]) => name).join(', ')}`);
	}
	for (const { name, args = {} } of options.onReady ?? []) {
		await cli(['run', name, JSON.stringify(args)]);
		log(`${name} completed`);
	}
}

export function convexVite(options: ConvexViteOptions): Plugin {
	const log = options.log ?? ((line: string) => console.log(`[convex] ${line}`));
	const projectDir = options.projectDir ?? process.cwd();
	const stateDir = path.resolve(projectDir, options.stateDir ?? '.convex-vite');
	const port = options.port ?? 3210;
	const siteProxyPort = options.siteProxyPort ?? port + 1;
	let reported = false;
	let closed = false;
	let own: Backend | undefined;
	const report = (outcome: StartupOutcome) => {
		if (reported) return;
		reported = true;
		options.onStartup?.(outcome);
	};

	async function start(vitePort: number, resolvedUrls: () => ResolvedServerUrls | null) {
		const binary = await ensureBinary({ ...options.backend, log });
		if (closed) return;
		const keys = await loadKeys(stateDir, binary, options.instanceName ?? 'convex-vite');
		if (closed) return;
		if (await stopStale(stateDir, keys.instanceName)) log('Stopped a stale backend');
		if (closed) return;
		const backend = startBackend({
			binary,
			stateDir,
			keys,
			port,
			siteProxyPort
		});
		own = backend;
		registry.running = backend;
		void backend.exited.then((exit) => {
			const error = new Error(describeExit(exit));
			report('failure');
			log(error.message);
			options.onBackendExit?.(error);
		});
		await waitUntilReady(
			backend.url,
			keys.instanceName,
			backend.exited,
			options.readyTimeoutMs ?? 60_000
		);
		const cli = createCli(projectDir, { url: backend.url, adminKey: keys.adminKey });
		const env = (await options.env?.({ vitePort, resolvedUrls: resolvedUrls() })) ?? {};
		await syncAndDeploy(backend, cli, env, options, log);
		report('success');
		log(`Backend ready at ${backend.url}`);
	}

	return {
		name: 'convex-vite',
		apply: 'serve',
		configureServer(server) {
			hookProcessExit();
			registry.running?.stop();
			server.httpServer?.once('close', () => {
				closed = true;
				report('failure');
				own?.stop();
			});
			const begin = () => {
				const address = server.httpServer?.address();
				const vitePort =
					address && typeof address === 'object'
						? address.port
						: (server.config.server.port ?? 5173);
				start(vitePort, () => server.resolvedUrls).catch((error: unknown) => {
					report('failure');
					log(`Startup failed: ${error instanceof Error ? error.message : String(error)}`);
				});
			};
			if (server.httpServer?.listening === false) server.httpServer.once('listening', begin);
			else begin();
		}
	};
}
