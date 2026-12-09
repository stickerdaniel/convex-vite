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
import { createCli } from './cli.js';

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

type Registry = { running: Set<Backend>; hooked: boolean };

const registry: Registry = ((globalThis as { [key: symbol]: Registry })[
	Symbol.for('convex-vite')
] ??= { running: new Set(), hooked: false });

function hookProcessExit() {
	if (registry.hooked) return;
	registry.hooked = true;
	const stop = () => {
		for (const backend of registry.running) backend.stop();
		process.exit(0);
	};
	process.once('SIGINT', stop);
	process.once('SIGTERM', stop);
}

type Session = { closed: boolean; reported: boolean; backend: Backend | undefined };

export function convexVite(options: ConvexViteOptions): Plugin {
	const log = options.log ?? ((line: string) => console.log(`[convex] ${line}`));
	const projectDir = path.resolve(options.projectDir ?? process.cwd());
	const stateDir = path.resolve(projectDir, options.stateDir ?? '.convex-vite');
	const cacheDir = options.backend.cacheDir && path.resolve(projectDir, options.backend.cacheDir);
	const port = options.port ?? 3210;
	const siteProxyPort = options.siteProxyPort ?? port + 1;
	const sessions: Session[] = [];

	const report = (session: Session, outcome: StartupOutcome) => {
		if (session.reported) return;
		session.reported = true;
		options.onStartup?.(outcome);
	};

	const close = (session: Session) => {
		session.closed = true;
		report(session, 'failure');
		if (session.backend === undefined) return;
		session.backend.stop();
		registry.running.delete(session.backend);
	};

	async function start(
		session: Session,
		vitePort: number,
		resolvedUrls: () => ResolvedServerUrls | null
	) {
		const binary = await ensureBinary({ ...options.backend, cacheDir, log });
		if (session.closed) return;
		const keys = await loadKeys(stateDir, binary, options.instanceName ?? 'convex-vite');
		if (session.closed) return;
		if (await stopStale(stateDir, keys.instanceName)) log('Stopped a stale backend');
		if (session.closed) return;
		const backend = startBackend({ binary, stateDir, keys, port, siteProxyPort });
		session.backend = backend;
		registry.running.add(backend);
		void backend.exited.then((exit) => {
			registry.running.delete(backend);
			const error = new Error(describeExit(exit));
			report(session, 'failure');
			log(error.message);
			options.onBackendExit?.(error);
		});
		await waitUntilReady(
			backend.url,
			keys.instanceName,
			backend.exited,
			options.readyTimeoutMs ?? 60_000
		);
		if (session.closed) return;
		const cli = createCli(projectDir, { url: backend.url, adminKey: keys.adminKey });
		const env = Object.entries(
			(await options.env?.({ vitePort, resolvedUrls: resolvedUrls() })) ?? {}
		);
		const set = env.filter(([, value]) => value !== null);
		const removed = env.filter(([, value]) => value === null);
		if (session.closed) return;
		if (set.length > 0) {
			await updateEnv(backend, set);
			log(`Set ${set.map(([name]) => name).join(', ')}`);
		}
		if (session.closed) return;
		log('Deploying...');
		log(await cli(['deploy'], { timeoutMs: options.deployTimeoutMs ?? 60_000 }));
		if (session.closed) return;
		if (removed.length > 0) {
			await updateEnv(backend, removed);
			log(`Removed ${removed.map(([name]) => name).join(', ')}`);
		}
		for (const { name, args = {} } of options.onReady ?? []) {
			if (session.closed) return;
			await cli(['run', name, JSON.stringify(args)]);
			log(`${name} completed`);
		}
		if (session.closed) return;
		report(session, 'success');
		log(`Backend ready at ${backend.url}`);
	}

	return {
		name: 'convex-vite',
		apply: 'serve',
		configureServer(server) {
			hookProcessExit();
			const session: Session = { closed: false, reported: false, backend: undefined };
			sessions.push(session);
			const begin = () => {
				const address = server.httpServer?.address();
				const vitePort =
					address && typeof address === 'object'
						? address.port
						: (server.config.server.port ?? 5173);
				start(session, vitePort, () => server.resolvedUrls).catch((error: unknown) => {
					report(session, 'failure');
					if (session.closed) return;
					log(`Startup failed: ${error instanceof Error ? error.message : String(error)}`);
				});
			};
			if (server.httpServer?.listening === false) server.httpServer.once('listening', begin);
			else begin();
		},
		closeServer() {
			const session = sessions.find((candidate) => !candidate.closed);
			if (session !== undefined) close(session);
		}
	};
}
