import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const template = process.argv[2];
if (!template) throw new Error('usage: node smoke/smoke.ts <create-vite template>');

const BACKEND_VERSION = 'precompiled-2026-11-14-d63233b';
const VITE_PORT = 5199;
const repo = path.resolve(import.meta.dirname, '..');
const work = path.join(repo, '.smoke', template);
const app = path.join(work, 'app');
const temporary = path.join(work, 'tmp');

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
mkdirSync(temporary, { recursive: true });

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
const writeQuery = (value: string) =>
	writeFileSync(
		path.join(app, 'convex', 'messages.ts'),
		`import { query } from './_generated/server';\n\nexport const hello = query({\n\targs: {},\n\thandler: async () => '${value}'\n});\n`
	);
writeQuery(`hello from ${template}`);
writeFileSync(
	path.join(app, 'convex', 'host.ts'),
	`'use node';\n\nimport { action } from './_generated/server';\n\nexport const host = action({\n\targs: {},\n\thandler: async () => 'node'\n});\n`
);
writeFileSync(
	path.join(app, 'src', 'convex-client.ts'),
	`export async function hello(): Promise<unknown> {
	const response = await fetch(\`\${import.meta.env.VITE_CONVEX_URL}/api/query\`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ path: 'messages:hello', args: {}, format: 'json' })
	});
	const result = await response.json();
	if (result.status !== 'success') throw new Error(JSON.stringify(result));
	return result.value;
}
`
);

const cacheDir = JSON.stringify(path.join(work, 'backend-cache'));
const plugin = `convexVite({ backend: { version: '${BACKEND_VERSION}', cacheDir: ${cacheDir} } })`;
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
	running: () => boolean;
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
	const child = spawn(process.execPath, viteArgs, {
		cwd: app,
		env: { ...process.env, TMPDIR: temporary },
		stdio: ['ignore', 'pipe', 'pipe']
	});
	let output = '';
	for (const stream of [child.stdout, child.stderr]) {
		stream.setEncoding('utf8').on('data', (chunk: string) => {
			output += chunk;
			process.stdout.write(chunk);
		});
	}
	return {
		output: () => output,
		running: () => child.exitCode === null && child.signalCode === null,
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

let powershellRuns = 0;

const powershell = (script: string, env: Record<string, string>) => {
	const out = path.join(work, `pwsh-${++powershellRuns}.txt`);
	const wrapped = [
		"$ErrorActionPreference = 'Stop'",
		'try {',
		`& {\n${script}\n} | Out-String | Set-Content -NoNewline -LiteralPath $env:SMOKE_OUT`,
		'} catch {',
		'$_ | Out-String | Set-Content -NoNewline -LiteralPath $env:SMOKE_OUT',
		'exit 1',
		'}'
	].join('\n');
	const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', wrapped], {
		env: { ...process.env, ...env, SMOKE_OUT: out },
		stdio: 'ignore',
		timeout: 60_000
	});
	const text = existsSync(out) ? readFileSync(out, 'utf8').trim() : '';
	if (result.status !== 0) {
		throw new Error(`pwsh exited with ${result.status}: ${text}${result.error ?? ''}`);
	}
	return text;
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
		running: () => alive(pid),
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

const exited = async (vite: Vite) => {
	await within(60_000, 'exit of vite', async () => (vite.running() ? undefined : true));
	vite.output();
};

async function untilReady(vite: Vite): Promise<string> {
	return within(300_000, 'Backend ready', async () => {
		const output = vite.output();
		const url = /\[convex\] Backend ready at (\S+)/.exec(output)?.[1];
		if (url !== undefined) return url;
		if (output.includes('[convex] Startup failed') || !vite.running()) {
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

const backendFolders = () => readdirSync(temporary).filter((name) => name.startsWith('.tmp'));

const nodeExecutors = () =>
	spawnSync('pgrep', ['-f', path.join(temporary, '.tmp')], { encoding: 'utf8' })
		.stdout.split('\n')
		.filter(Boolean);

let clients = 0;

async function loadClient(): Promise<() => Promise<unknown>> {
	const response = await fetch(`http://localhost:${VITE_PORT}/src/convex-client.ts`);
	if (!response.ok) throw new Error(`GET /src/convex-client.ts answered ${response.status}`);
	const file = path.join(work, `convex-client-${++clients}.mjs`);
	writeFileSync(file, await response.text());
	const client: { hello: () => Promise<unknown> } = await import(pathToFileURL(file).href);
	return client.hello;
}

async function checkApp(expected: string) {
	const page = await fetch(`http://localhost:${VITE_PORT}/`);
	const html = await page.text();
	if (!page.ok) throw new Error(`GET / answered ${page.status}`);
	const entry = /<script type="module" src="([^"]+)"/.exec(html)?.[1];
	if (!entry) throw new Error('index.html names no module entry');
	const module = await fetch(`http://localhost:${VITE_PORT}${entry}`);
	if (!module.ok) throw new Error(`GET ${entry} answered ${module.status}`);
	const hello = await loadClient();
	const value = await hello();
	if (value !== expected) throw new Error(`messages:hello answered ${JSON.stringify(value)}`);
	console.log(
		`client query through import.meta.env.VITE_CONVEX_URL answered ${JSON.stringify(value)}`
	);
	return hello;
}

step('cold start');
const first = startVite();
const backendUrl = await untilReady(first);
console.log(`backend picked ${backendUrl}`);
await checkApp(`hello from ${template}`);

step('kill vite without cleanup');
first.kill();
await exited(first);
const windows = process.platform === 'win32';
if (windows) {
	await within(5_000, 'backend exit through the Windows job object', async () =>
		(await answers(`${backendUrl}/instance_name`)) ? undefined : true
	);
} else if (!(await answers(`${backendUrl}/instance_name`))) {
	throw new Error('the backend died with vite; the stale-backend path stays untested');
}

step(windows ? 'warm start' : 'warm start stops the stale backend');
const second = startVite();
const warmUrl = await untilReady(second);
if (warmUrl !== backendUrl)
	throw new Error(`the warm start moved from ${backendUrl} to ${warmUrl}`);
if (!windows && !second.output().includes('[convex] Stopped a stale backend')) {
	throw new Error('the second start did not report the stale backend');
}
const hello = await checkApp(`hello from ${template}`);

step('an edited query redeploys');
writeQuery(`hello again from ${template}`);
await within(90_000, 'redeploy of the edited query', async () => {
	const value = await hello().catch(() => undefined);
	return value === `hello again from ${template}` ? true : undefined;
});
console.log(`client query answered ${JSON.stringify(`hello again from ${template}`)}`);

if (!windows && (backendFolders().length === 0 || nodeExecutors().length === 0)) {
	throw new Error('the backend started no Node executor; its cleanup stays untested');
}

step('Ctrl+C stops vite and the backend');
second.interrupt();
await exited(second);
await within(5_000, 'backend stop', async () =>
	(await answers(`${backendUrl}/instance_name`)) ? undefined : true
);
if (!windows) {
	const folders = backendFolders();
	const executors = nodeExecutors();
	if (folders.length > 0 || executors.length > 0) {
		throw new Error(
			`the backend left ${folders.length} temporary folders and ${executors.length} Node executors`
		);
	}
	console.log('the backend left no temporary folder and no Node executor');
}
console.log(`\n${template}: passed`);
