import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { STATE } from './backend.js';

const DEBOUNCE_MS = 300;

export function functionsDir(projectDir: string): string {
	const fallback = path.join(projectDir, 'convex');
	let config: unknown;
	try {
		config = JSON.parse(readFileSync(path.join(projectDir, 'convex.json'), 'utf8'));
	} catch {
		return fallback;
	}
	return typeof config === 'object' &&
		config !== null &&
		'functions' in config &&
		typeof config.functions === 'string'
		? path.resolve(projectDir, config.functions)
		: fallback;
}

export function isInside(directory: string, file: string): boolean {
	const relative = path.relative(directory, file);
	return relative !== '' && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
}

function isGenerated(directory: string, file: string): boolean {
	const parts = path.relative(directory, file).split(path.sep);
	return parts.some(
		(part, index) =>
			part === '_generated' &&
			(index === 0 ||
				existsSync(path.join(directory, ...parts.slice(0, index), 'convex.config.ts')))
	);
}

function isBackendState(stateDir: string, file: string): boolean {
	if (!isInside(stateDir, file)) return false;
	const entry = path.relative(stateDir, file).split(path.sep)[0]!;
	return (
		entry === STATE.keys ||
		entry === STATE.log ||
		entry === STATE.storage ||
		['', '-wal', '-shm', '-journal'].some((suffix) => entry === `${STATE.database}${suffix}`)
	);
}

export function isDeployInput(directory: string, stateDir: string, file: string): boolean {
	if (!isInside(directory, file) || isGenerated(directory, file)) return false;
	if (file === `${stateDir}.pid` || isBackendState(stateDir, file)) return false;
	return !isInside(directory, stateDir) || (file !== stateDir && !isInside(stateDir, file));
}

export type Redeployer = { schedule: () => void; cancel: () => void };

export function createRedeployer(
	deploy: () => Promise<string>,
	log: (line: string) => void,
	closed: () => boolean
): Redeployer {
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void> | undefined;
	let pending = false;

	async function drain() {
		while (pending && !closed()) {
			pending = false;
			log('Redeploying...');
			try {
				log(await deploy());
			} catch (error) {
				if (closed()) return;
				log(`Redeploy failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	const run = () => {
		pending = true;
		running ??= drain().finally(() => (running = undefined));
	};

	return {
		schedule() {
			clearTimeout(timer);
			pending = false;
			timer = setTimeout(run, DEBOUNCE_MS);
		},
		cancel() {
			clearTimeout(timer);
			pending = false;
		}
	};
}
