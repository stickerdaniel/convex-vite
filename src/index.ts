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
import { bindable, choosePorts, overlaps, type Ports } from './ports.js';
import { createRedeployer, functionsDir, isDeployInput, type Redeployer } from './redeploy.js';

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
	watch?: boolean;
	log?: (line: string) => void;
};

type Session = {
	closed: boolean;
	reported: boolean;
	stale: Promise<boolean> | undefined;
	backend: Backend | undefined;
	cli: Cli | undefined;
	ready: boolean;
	changed: boolean;
	redeployer: Redeployer | undefined;
	unwatch: () => void;
};

type Registry = { sessions: Set<Session>; shutdown?: Promise<void>; hooked: boolean };

const registry: Registry = ((globalThis as { [key: symbol]: Registry })[
	Symbol.for('convex-vite/sessions')
] ??= { sessions: new Set(), hooked: false });

async function end(session: Session): Promise<void> {
	session.closed = true;
	session.unwatch();
	session.redeployer?.cancel();
	session.cli?.stop();
	await Promise.all([session.stale, session.backend?.stop()]);
	registry.sessions.delete(session);
}

async function endAll(): Promise<void> {
	for (const session of registry.sessions) session.reported = true;
	await Promise.all([...registry.sessions].map(end));
}

function hookProcessExit() {
	if (registry.hooked) return;
	registry.hooked = true;
	const stop = async () => {
		process.exitCode = 0;
		await (registry.shutdown ??= endAll());
		process.exit(0);
	};
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
	process.on('exit', () => {
		for (const session of registry.sessions) session.backend?.stopNow();
	});
}

const URL_KEY = 'VITE_CONVEX_URL';
const SITE_URL_KEY = 'VITE_CONVEX_SITE_URL';
const DEFAULT_VITE_PORT = 5173;
const PORT_RELEASE_MS = 2_000;

const describePorts = ({ port, siteProxyPort }: Ports) => `ports ${port} and ${siteProxyPort}`;

export function convexVite(options: ConvexViteOptions): Plugin {
	const log = options.log ?? ((line: string) => console.log(`[convex] ${line}`));
	const projectDir = path.resolve(options.projectDir ?? process.cwd());
	const stateDir = path.resolve(projectDir, options.stateDir ?? '.convex-vite');
	const cacheDir = options.backend.cacheDir && path.resolve(projectDir, options.backend.cacheDir);
	const fixed: Ports | undefined =
		options.port === undefined
			? undefined
			: { port: options.port, siteProxyPort: options.siteProxyPort ?? options.port + 1 };
	let chosen: Promise<Ports> | undefined;
	let resolvedPorts = fixed;
	const ports = async (vitePort: number) =>
		(resolvedPorts ??= await (chosen ??= choosePorts(stateDir, {
			siteProxyPort: options.siteProxyPort,
			vitePort
		})));
	const sessions: Session[] = [];

	const report = (session: Session, outcome: StartupOutcome) => {
		if (session.reported) return;
		session.reported = true;
		options.onStartup?.(outcome);
	};

	async function start(
		session: Session,
		vitePort: number,
		listening: boolean,
		resolvedUrls: () => ResolvedServerUrls | null
	) {
		const pair = await ports(vitePort);
		if (session.closed) return;
		if (listening && overlaps(pair, vitePort)) {
			throw new Error(`Vite listens on ${vitePort}, one of the backend ${describePorts(pair)}`);
		}
		const binary = await ensureBinary({ ...options.backend, cacheDir, log });
		if (session.closed) return;
		const keys = await loadKeys(stateDir, binary, options.instanceName ?? 'convex-vite');
		if (session.closed) return;
		session.stale = stopStale(stateDir, keys.instanceName);
		if (await session.stale) log('Stopped a stale backend');
		if (session.closed) return;
		const free = async () =>
			(await Promise.all([pair.port, pair.siteProxyPort].map(bindable))).every(Boolean);
		const freeBy = Date.now() + PORT_RELEASE_MS;
		while (!(await free())) {
			if (Date.now() >= freeBy) throw new Error(`The backend ${describePorts(pair)} are not free`);
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		if (session.closed) return;
		const backend = startBackend({ binary, stateDir, keys, ...pair });
		session.backend = backend;
		void backend.exited.then((exit) => {
			const error = new Error(describeExit(exit));
			report(session, 'failure');
			log(error.message);
			options.onBackendExit?.(error);
		});
		await waitUntilReady(backend.url, keys, backend.exited, options.readyTimeoutMs ?? 60_000).catch(
			(error: unknown) => {
				throw new Error(
					`The backend on ${describePorts(pair)} did not start: ${error instanceof Error ? error.message : String(error)}`
				);
			}
		);
		if (session.closed) return;
		const cli = createCli(projectDir, { url: backend.url, adminKey: keys.adminKey });
		session.cli = cli;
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
		const deploy = () => cli.run(['deploy'], { timeoutMs: options.deployTimeoutMs ?? 180_000 });
		const onReady = options.onReady ?? [];
		let removalPending = removed.length > 0;
		let nextReady = 0;
		const finish = async () => {
			if (session.closed) return;
			if (removalPending) {
				await updateEnv(backend, removed);
				removalPending = false;
				log(`Removed ${removed.map(([name]) => name).join(', ')}`);
			}
			while (nextReady < onReady.length) {
				if (session.closed) return;
				const { name, args = {} } = onReady[nextReady]!;
				await cli.run(['run', name, JSON.stringify(args)]);
				nextReady++;
				log(`${name} completed`);
			}
			if (session.closed) return;
			session.ready = true;
			report(session, 'success');
			log(`Backend ready at ${backend.url}`);
		};
		if (session.closed) return;
		try {
			log('Deploying...');
			log(await deploy());
			await finish();
		} finally {
			if (!session.closed) {
				session.redeployer = createRedeployer(
					async () => {
						const output = await deploy();
						if (!session.ready) await finish();
						return output;
					},
					log,
					() => session.closed
				);
				if (session.changed) session.redeployer.schedule();
			}
		}
	}

	return {
		name: 'convex-vite',
		apply: 'serve',
		async config(config) {
			await ports(config.server?.port ?? DEFAULT_VITE_PORT);
		},
		configResolved(config) {
			const pair = resolvedPorts;
			if (pair === undefined) throw new Error('[convex] The config hook chose no backend ports');
			const vitePort = config.server.port ?? DEFAULT_VITE_PORT;
			if (!config.server.middlewareMode && overlaps(pair, vitePort)) {
				throw new Error(
					`[convex] Vite's port ${vitePort} is one of the backend ${describePorts(pair)}; set port or server.port`
				);
			}
			const urls = {
				[URL_KEY]: `http://127.0.0.1:${pair.port}`,
				[SITE_URL_KEY]: `http://127.0.0.1:${pair.siteProxyPort}`
			};
			for (const [key, value] of Object.entries(urls)) {
				if (
					config.env[key] === undefined &&
					config.define?.[`import.meta.env.${key}`] === undefined
				) {
					config.env[key] = value;
				}
			}
		},
		configureServer(server) {
			if (registry.shutdown !== undefined) return;
			hookProcessExit();
			const session: Session = {
				closed: false,
				reported: false,
				stale: undefined,
				backend: undefined,
				cli: undefined,
				ready: false,
				changed: false,
				redeployer: undefined,
				unwatch: () => {}
			};
			sessions.push(session);
			registry.sessions.add(session);
			if (options.watch !== false) {
				const directory = functionsDir(projectDir);
				const watchRoot = server.config.server.watch?.cwd ?? process.cwd();
				const onChange = (event: string) => {
					if (!isDeployInput(directory, stateDir, path.resolve(watchRoot, event))) return;
					session.changed = true;
					session.redeployer?.schedule();
				};
				server.watcher.add(directory);
				for (const event of ['add', 'change', 'unlink'] as const)
					server.watcher.on(event, onChange);
				session.unwatch = () => {
					for (const event of ['add', 'change', 'unlink'] as const) {
						server.watcher.off(event, onChange);
					}
				};
			}
			const begin = () => {
				const address = server.httpServer?.address();
				const listening = address !== null && typeof address === 'object';
				const vitePort = listening
					? address.port
					: (server.config.server.port ?? DEFAULT_VITE_PORT);
				start(session, vitePort, listening, () => server.resolvedUrls).catch((error: unknown) => {
					report(session, 'failure');
					if (session.closed) return;
					log(`Startup failed: ${error instanceof Error ? error.message : String(error)}`);
				});
			};
			if (server.httpServer?.listening === false) server.httpServer.once('listening', begin);
			else begin();
		},
		closeServer() {
			if (registry.shutdown !== undefined) return registry.shutdown;
			const session = sessions.find((candidate) => !candidate.closed);
			if (session === undefined) return;
			report(session, 'failure');
			return end(session);
		}
	};
}
