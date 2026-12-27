import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';

export type Keys = { instanceName: string; instanceSecret: string; adminKey: string };

export type BackendExit = { code: number | null; signal: NodeJS.Signals | null; output: string };

export type Backend = {
	readonly url: string;
	readonly keys: Keys;
	readonly exited: Promise<BackendExit>;
	stop(): Promise<void>;
	stopNow(): void;
};

export const STATE = {
	keys: 'keys.json',
	log: 'backend.log',
	storage: 'convex_local_storage',
	database: 'convex_local_backend.sqlite3'
} as const;

const LOG_TAIL_BYTES = 8_000;
const STOP_STEPS = [
	['SIGINT', 1_000],
	['SIGINT', 2_000],
	['SIGKILL', 5_000]
] as const;
const STOP_NOW_STEP_MS = 150;
const INDEX_WORKER_MAX_BACKOFF_MS = '1000';

export async function loadKeys(
	stateDir: string,
	binary: string,
	instanceName: string
): Promise<Keys> {
	const file = path.join(stateDir, STATE.keys);
	const saved = readJson<Partial<Keys>>(file);
	if (saved?.instanceName && saved.instanceSecret && saved.adminKey) return saved as Keys;
	const instanceSecret = randomBytes(32).toString('hex');
	const { stdout } = await promisify(execFile)(binary, [
		'keygen',
		'admin-key',
		'--instance-name',
		instanceName,
		'--instance-secret',
		instanceSecret
	]);
	const keys = { instanceName, instanceSecret, adminKey: stdout.trim() };
	mkdirSync(stateDir, { recursive: true });
	try {
		writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600, flag: 'wx' });
		return keys;
	} catch (error) {
		const winner = readJson<Keys>(file);
		if (winner === undefined) throw error;
		return winner;
	}
}

function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		return undefined;
	}
}

function readTail(file: string): string {
	try {
		const text = readFileSync(file);
		const tail = text.subarray(Math.max(0, text.length - LOG_TAIL_BYTES)).toString();
		const trimmed = text.length > LOG_TAIL_BYTES ? tail.slice(tail.indexOf('\n') + 1) : tail;
		return stripVTControlCharacters(trimmed).trim();
	} catch {
		return '';
	}
}

type Send = (signal: NodeJS.Signals | 0) => boolean;

const sendTo =
	(pid: number): Send =>
	(signal) => {
		try {
			return process.kill(pid, signal);
		} catch {
			return false;
		}
	};

const alive = (pid: number) => sendTo(pid)(0);

function endNow(send: Send): void {
	const clock = new Int32Array(new SharedArrayBuffer(4));
	for (const [signal] of STOP_STEPS) {
		if (!send(signal)) return;
		if (signal !== 'SIGKILL') Atomics.wait(clock, 0, 0, STOP_NOW_STEP_MS);
	}
}

async function end(send: Send): Promise<void> {
	for (const [signal, limitMs] of STOP_STEPS) {
		if (!send(signal)) return;
		const deadline = Date.now() + limitMs;
		while (Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			if (!send(0)) return;
		}
	}
}

async function answersAs(url: string, instanceName: string): Promise<boolean> {
	try {
		const response = await fetch(`${url}/instance_name`, { signal: AbortSignal.timeout(1_000) });
		return response.ok && (await response.text()) === instanceName;
	} catch {
		return false;
	}
}

async function ownedBy(url: string, adminKey: string): Promise<boolean> {
	try {
		const response = await fetch(`${url}/api/query`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Authorization: `Convex ${adminKey}` },
			body: JSON.stringify({
				path: '_system/cli/queryEnvironmentVariables:get',
				args: [{ name: 'CONVEX_VITE_READY' }],
				format: 'convex_encoded_json'
			}),
			signal: AbortSignal.timeout(1_000)
		});
		return response.ok && ((await response.json()) as { status?: string }).status === 'success';
	} catch {
		return false;
	}
}

type PidRecord = { pid: number; url: string; siteProxyPort?: number };

const pidFileOf = (stateDir: string) => `${stateDir}.pid`;

export function recordedPorts(
	stateDir: string
): { port: number; siteProxyPort: number } | undefined {
	const recorded = readJson<PidRecord>(pidFileOf(stateDir));
	if (recorded?.siteProxyPort === undefined || !alive(recorded.pid)) return undefined;
	return { port: Number(new URL(recorded.url).port), siteProxyPort: recorded.siteProxyPort };
}

export async function updateEnv(
	backend: Backend,
	changes: ReadonlyArray<readonly [string, string | null]>
): Promise<void> {
	const response = await fetch(`${backend.url}/api/v1/update_environment_variables`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Convex ${backend.keys.adminKey}`
		},
		body: JSON.stringify({ changes: changes.map(([name, value]) => ({ name, value })) })
	});
	if (!response.ok) {
		throw new Error(
			`Setting ${changes.map(([name]) => name).join(', ')} answered ${response.status}: ${await response.text()}`
		);
	}
}

export async function stopStale(stateDir: string, instanceName: string): Promise<boolean> {
	const file = pidFileOf(stateDir);
	const recorded = readJson<PidRecord>(file);
	if (recorded === undefined) return false;
	rmSync(file, { force: true });
	if (!alive(recorded.pid) || !(await answersAs(recorded.url, instanceName))) return false;
	await end(sendTo(recorded.pid));
	return true;
}

export async function waitUntilReady(
	url: string,
	keys: Pick<Keys, 'instanceName' | 'adminKey'>,
	exited: Promise<BackendExit>,
	timeoutMs: number
): Promise<void> {
	let gone: BackendExit | undefined;
	void exited.then((exit) => (gone = exit));
	const deadline = Date.now() + timeoutMs;
	for (let wait = 50; ; wait = Math.min(wait * 2, 500)) {
		if (gone !== undefined) throw new Error(describeExit(gone));
		if ((await answersAs(url, keys.instanceName)) && (await ownedBy(url, keys.adminKey))) return;
		if (Date.now() >= deadline) throw new Error(`${url} did not answer within ${timeoutMs} ms`);
		await new Promise((resolve) => setTimeout(resolve, wait));
	}
}

export function describeExit(exit: BackendExit): string {
	const cause = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
	return (
		`Convex backend exited unexpectedly with ${cause}` +
		(exit.output ? `; its last output:\n${exit.output}` : '')
	);
}

export function startBackend(options: {
	binary: string;
	stateDir: string;
	keys: Keys;
	port: number;
	siteProxyPort: number;
}): Backend {
	const { stateDir, keys } = options;
	mkdirSync(path.join(stateDir, STATE.storage), { recursive: true });
	const log = path.join(stateDir, STATE.log);
	const output = openSync(log, 'w');
	let child: ChildProcess;
	try {
		child = spawn(
			options.binary,
			[
				'--interface',
				'127.0.0.1',
				'--port',
				String(options.port),
				'--site-proxy-port',
				String(options.siteProxyPort),
				'--instance-name',
				keys.instanceName,
				'--instance-secret',
				keys.instanceSecret,
				'--local-storage',
				path.join(stateDir, STATE.storage),
				path.join(stateDir, STATE.database)
			],
			{
				cwd: stateDir,
				env: {
					...process.env,
					INDEX_WORKERS_MAX_BACKOFF:
						process.env.INDEX_WORKERS_MAX_BACKOFF ?? INDEX_WORKER_MAX_BACKOFF_MS
				},
				stdio: ['ignore', output, output]
			}
		);
	} finally {
		closeSync(output);
	}
	const url = `http://127.0.0.1:${options.port}`;
	const pidFile = pidFileOf(stateDir);
	const record = JSON.stringify({ pid: child.pid, url, siteProxyPort: options.siteProxyPort });
	if (child.pid !== undefined) writeFileSync(pidFile, record);
	let stopped: Promise<void> | undefined;
	const send: Send = (signal) => child.kill(signal);
	const exited = new Promise<BackendExit>((resolve) => {
		child.once('error', (error) =>
			resolve({ code: null, signal: null, output: `spawn failed: ${error.message}` })
		);
		child.once('exit', (code, signal) => resolve({ code, signal, output: readTail(log) }));
	}).then((exit) => {
		if (JSON.stringify(readJson(pidFile)) === record) rmSync(pidFile, { force: true });
		return exit;
	});
	return {
		url,
		keys,
		exited: exited.then((exit) => (stopped ? new Promise<never>(() => {}) : exit)),
		stop: () => (stopped ??= end(send)),
		stopNow: () => endNow(send)
	};
}
