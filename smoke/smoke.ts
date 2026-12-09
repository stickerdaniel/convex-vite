import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const template = process.argv[2];
if (!template) throw new Error('usage: node smoke/smoke.ts <create-vite template>');

const BACKEND_VERSION = 'precompiled-2026-11-14-d63233b';
const VITE_PORT = 5199;
const BACKEND_PORT = 3290;
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;
const repo = path.resolve(import.meta.dirname, '..');
const work = path.join(repo, '.smoke', template);
const app = path.join(work, 'app');

function run(command: string, args: string[], cwd: string) {
	console.log(`$ ${command} ${args.join(' ')}`);
	const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.join(' ')} exited with ${result.status} ${result.error ?? ''}`
		);
	}
}

function step(name: string) {
	console.log(`\n== ${template}: ${name}`);
}

rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
mkdirSync(work, { recursive: true });

step('pack');
run('bun', ['run', 'build'], repo);
run('bun', ['pm', 'pack', '--destination', work], repo);
const tarball = readdirSync(work).find((file) => file.endsWith('.tgz'));
if (!tarball) throw new Error('bun pm pack wrote no tarball');

step('scaffold');
run(
	'bun',
	['x', 'create-vite@9.4.0', 'app', '--template', template, '--no-interactive', '--no-immediate'],
	work
);
run('bun', ['install'], app);
run('bun', ['add', 'convex@^1.51.0'], app);
run('bun', ['add', '--dev', `../${tarball}`], app);

mkdirSync(path.join(app, 'convex'));
writeFileSync(
	path.join(app, 'convex', 'messages.ts'),
	`import { query } from './_generated/server';\n\nexport const hello = query({\n\targs: {},\n\thandler: async () => 'hello from ${template}'\n});\n`
);

const cacheDir = JSON.stringify(path.join(work, 'backend-cache'));
const plugin = `convexVite({ backend: { version: '${BACKEND_VERSION}', cacheDir: ${cacheDir} }, port: ${BACKEND_PORT} })`;
const configFile = path.join(app, 'vite.config.ts');
if (existsSync(configFile)) {
	const config = readFileSync(configFile, 'utf8');
	if (!config.includes('plugins: [')) throw new Error(`${configFile} has no plugins array`);
	writeFileSync(
		configFile,
		`import { convexVite } from 'convex-vite';\n${config.replace('plugins: [', `plugins: [${plugin}, `)}`
	);
} else {
	writeFileSync(
		configFile,
		`import { defineConfig } from 'vite';\nimport { convexVite } from 'convex-vite';\n\nexport default defineConfig({ plugins: [${plugin}] });\n`
	);
}
console.log(readFileSync(configFile, 'utf8'));

type Vite = {
	output: () => string;
	exited: Promise<void>;
	kill: () => void;
	interrupt: () => void;
};

const viteArgs = [
	path.join(app, 'node_modules', 'vite', 'bin', 'vite.js'),
	'--port',
	String(VITE_PORT),
	'--strictPort'
];

function startPosixVite(): Vite {
	const child = spawn(process.execPath, viteArgs, { cwd: app, stdio: ['ignore', 'pipe', 'pipe'] });
	let output = '';
	for (const stream of [child.stdout, child.stderr]) {
		stream.setEncoding('utf8').on('data', (chunk: string) => {
			output += chunk;
			process.stdout.write(chunk);
		});
	}
	return {
		output: () => output,
		exited: new Promise((resolve) => child.once('exit', () => resolve())),
		kill: () => child.kill('SIGKILL'),
		interrupt: () => child.kill('SIGINT')
	};
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const powershell = (script: string, env: Record<string, string>) => {
	const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
		env: { ...process.env, ...env },
		encoding: 'utf8'
	});
	if (result.status !== 0) {
		throw new Error(`pwsh exited with ${result.status}: ${result.stderr}${result.error ?? ''}`);
	}
	return result.stdout.trim();
};

let windowsStarts = 0;

function startWindowsVite(): Vite {
	const log = path.join(work, `vite-${++windowsStarts}`);
	const pid = Number(
		powershell(
			'(Start-Process -FilePath $env:SMOKE_NODE -ArgumentList ($env:SMOKE_ARGS -split \'\\|\') -WorkingDirectory $env:SMOKE_APP -WindowStyle Hidden -RedirectStandardOutput "$env:SMOKE_LOG.out" -RedirectStandardError "$env:SMOKE_LOG.err" -PassThru).Id',
			{
				SMOKE_NODE: process.execPath,
				SMOKE_ARGS: viteArgs.join('|'),
				SMOKE_APP: app,
				SMOKE_LOG: log
			}
		)
	);
	let printed = 0;
	const output = () => {
		const text = ['out', 'err']
			.map((stream) =>
				existsSync(`${log}.${stream}`) ? readFileSync(`${log}.${stream}`, 'utf8') : ''
			)
			.join('');
		if (text.length > printed) process.stdout.write(text.slice(printed));
		printed = Math.max(printed, text.length);
		return text;
	};
	return {
		output,
		exited: within(60_000, `exit of vite ${pid}`, async () => (alive(pid) ? undefined : true)).then(
			() => void output()
		),
		kill: () => process.kill(pid, 'SIGKILL'),
		interrupt: () =>
			void powershell(
				[
					"Add-Type -Namespace Smoke -Name Console -MemberDefinition @'",
					'[DllImport("kernel32.dll")] public static extern bool FreeConsole();',
					'[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);',
					'[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(System.IntPtr handler, bool add);',
					'[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint group);',
					"'@",
					'[Smoke.Console]::FreeConsole() | Out-Null',
					'if (-not [Smoke.Console]::AttachConsole([uint32]$env:SMOKE_PID)) { exit 2 }',
					'[Smoke.Console]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null',
					'if (-not [Smoke.Console]::GenerateConsoleCtrlEvent(0, 0)) { exit 3 }'
				].join('\n'),
				{ SMOKE_PID: String(pid) }
			)
	};
}

const startVite = process.platform === 'win32' ? startWindowsVite : startPosixVite;

async function within<T>(
	ms: number,
	what: string,
	check: () => Promise<T | undefined>
): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`${what} did not happen within ${ms} ms`);
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
}

async function untilReady(vite: Vite) {
	let gone = false;
	void vite.exited.then(() => (gone = true));
	await within(300_000, 'Backend ready', async () => {
		const output = vite.output();
		if (output.includes('[convex] Backend ready at')) return true;
		if (output.includes('[convex] Startup failed') || gone) {
			throw new Error('vite dev did not report a ready backend');
		}
		return undefined;
	});
}

const answers = (url: string) =>
	fetch(url, { signal: AbortSignal.timeout(2_000) }).then(
		(response) => response.ok,
		() => false
	);

async function checkApp() {
	const page = await fetch(`http://localhost:${VITE_PORT}/`);
	const html = await page.text();
	if (!page.ok) throw new Error(`GET / answered ${page.status}`);
	const entry = /<script type="module" src="([^"]+)"/.exec(html)?.[1];
	if (!entry) throw new Error('index.html names no module entry');
	const module = await fetch(`http://localhost:${VITE_PORT}${entry}`);
	if (!module.ok) throw new Error(`GET ${entry} answered ${module.status}`);
	const response = await fetch(`${BACKEND_URL}/api/query`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ path: 'messages:hello', args: {}, format: 'json' })
	});
	const result = (await response.json()) as { status: string; value?: unknown };
	if (result.status !== 'success' || result.value !== `hello from ${template}`) {
		throw new Error(`messages:hello answered ${JSON.stringify(result)}`);
	}
	console.log(`messages:hello answered ${JSON.stringify(result.value)}`);
}

step('cold start');
const first = startVite();
await untilReady(first);
await checkApp();

step('kill vite without cleanup');
first.kill();
await first.exited;
if (!(await answers(`${BACKEND_URL}/instance_name`))) {
	throw new Error('the backend died with vite; the stale-backend path stays untested');
}

step('warm start stops the stale backend');
const second = startVite();
await untilReady(second);
if (!second.output().includes('[convex] Stopped a stale backend')) {
	throw new Error('the second start did not report the stale backend');
}
await checkApp();

step('Ctrl+C stops vite and the backend');
second.interrupt();
await second.exited;
await within(5_000, 'backend stop', async () =>
	(await answers(`${BACKEND_URL}/instance_name`)) ? undefined : true
);
console.log(`\n${template}: passed`);
