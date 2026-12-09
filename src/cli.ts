import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export type Cli = {
	run: (args: readonly string[], options?: { timeoutMs?: number }) => Promise<string>;
	stop: () => void;
};

export function convexBin(projectDir: string): string {
	const manifest = createRequire(path.join(projectDir, 'package.json')).resolve(
		'convex/package.json'
	);
	const { bin }: { bin: Record<string, string> } = JSON.parse(readFileSync(manifest, 'utf8'));
	return path.join(path.dirname(manifest), bin.convex!);
}

export function createCli(projectDir: string, deployment: { url: string; adminKey: string }): Cli {
	const bin = convexBin(projectDir);
	const running = new Set<ChildProcess>();
	const run: Cli['run'] = (args, { timeoutMs } = {}) =>
		new Promise((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[bin, ...args, '--url', deployment.url, '--admin-key', deployment.adminKey],
				{ cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'] }
			);
			running.add(child);
			child.once('exit', () => running.delete(child));
			let output = '';
			child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
			child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
			const timer =
				timeoutMs === undefined
					? undefined
					: setTimeout(() => {
							child.kill('SIGTERM');
							reject(new Error(`convex ${args[0]} timed out after ${timeoutMs} ms`));
						}, timeoutMs);
			child.once('error', (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.once('close', (code) => {
				clearTimeout(timer);
				if (code === 0) resolve(output.trim());
				else reject(new Error(`convex ${args.join(' ')} exited with ${code}:\n${output.trim()}`));
			});
		});
	return {
		run,
		stop() {
			for (const child of running) child.kill('SIGKILL');
		}
	};
}
