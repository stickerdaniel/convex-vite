import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type BackendVersion = `precompiled-${string}`;
export type PinnedAsset = { readonly id: number; readonly digest: `sha256:${string}` };
export type PinnedAssets = Readonly<Record<string, PinnedAsset>>;

export type BinaryOptions = {
	version: BackendVersion;
	assets?: PinnedAssets;
	cacheDir?: string;
	fetch?: typeof fetch;
	retryDelayMs?: (attempt: number) => number;
	log?: (line: string) => void;
};

const ATTEMPTS = 3;
const REPOSITORY = 'get-convex/convex-backend';

class HttpError extends Error {
	constructor(
		message: string,
		readonly status: number
	) {
		super(message);
	}
}

class ArchiveError extends Error {}

const executable = process.platform === 'win32' ? '.exe' : '';

export function platformTarget(): string {
	const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch as string] ?? process.arch;
	const system = { darwin: 'apple-darwin', linux: 'unknown-linux-gnu', win32: 'pc-windows-msvc' }[
		process.platform as string
	];
	if (system === undefined) throw new Error(`Convex publishes no backend for ${process.platform}`);
	return `convex-local-backend-${arch}-${system}`;
}

export function defaultCacheDir(): string {
	return path.join(os.homedir(), '.convex-vite', 'backends');
}

const retryable = (error: unknown) =>
	error instanceof ArchiveError ||
	error instanceof TypeError ||
	(error instanceof HttpError && ([408, 409, 429].includes(error.status) || error.status >= 500));

const rateLimitSpent = (response: Response) =>
	(response.status === 403 || response.status === 429) &&
	response.headers.get('x-ratelimit-remaining') === '0';

function apiHeaders(accept: string): Record<string, string> {
	const token = process.env.GITHUB_TOKEN;
	return {
		Accept: accept,
		'User-Agent': 'convex-vite',
		...(token ? { Authorization: `Bearer ${token}` } : {})
	};
}

const isSha256 = (digest: string | null | undefined): digest is `sha256:${string}` =>
	digest?.startsWith('sha256:') === true;

export async function releaseAssets(
	version: BackendVersion,
	options: { fetch?: typeof fetch } = {}
): Promise<PinnedAssets> {
	const url = `https://api.github.com/repos/${REPOSITORY}/releases/tags/${encodeURIComponent(version)}`;
	const response = await (options.fetch ?? fetch)(url, {
		headers: apiHeaders('application/vnd.github+json')
	});
	if (!response.ok) {
		const hint = rateLimitSpent(response)
			? '; the GitHub API rate limit is spent, set GITHUB_TOKEN or pass backend.assets'
			: '';
		throw new HttpError(`${url} answered ${response.status}${hint}`, response.status);
	}
	const release = (await response.json()) as {
		assets: Array<{ id: number; name: string; digest?: string | null }>;
	};
	return Object.fromEntries(
		release.assets.flatMap(({ id, name, digest }) =>
			isSha256(digest) ? [[`${version}/${name}`, { id, digest }]] : []
		)
	);
}

async function download(
	asset: PinnedAsset,
	version: BackendVersion,
	name: string,
	fetcher: typeof fetch
): Promise<Buffer> {
	let url = `https://api.github.com/repos/${REPOSITORY}/releases/assets/${asset.id}`;
	let response = await fetcher(url, {
		headers: apiHeaders('application/octet-stream'),
		redirect: 'follow'
	});
	if (rateLimitSpent(response)) {
		await response.body?.cancel();
		url = `https://github.com/${REPOSITORY}/releases/download/${encodeURIComponent(version)}/${name}`;
		response = await fetcher(url, {
			headers: { 'User-Agent': 'convex-vite' },
			redirect: 'follow'
		});
	}
	if (!response.ok) throw new HttpError(`${url} answered ${response.status}`, response.status);
	const bytes = Buffer.from(await response.arrayBuffer());
	const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
	if (digest !== asset.digest.toLowerCase()) {
		throw new ArchiveError(`${name} has digest ${digest}, expected ${asset.digest}`);
	}
	return bytes;
}

function extract(archive: string, directory: string): Promise<void> {
	const [command, args] =
		process.platform === 'win32'
			? [
					path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'),
					['-xf', archive, '-C', directory]
				]
			: ['unzip', ['-o', '-q', archive, '-d', directory]];
	return new Promise((resolve, reject) => {
		spawn(command, args, { stdio: 'ignore' })
			.once('error', reject)
			.once('exit', (code) =>
				code === 0 ? resolve() : reject(new ArchiveError(`${command} exited with ${code}`))
			);
	});
}

const sha256 = async (file: string) =>
	createHash('sha256')
		.update(await readFile(file))
		.digest('hex');

export async function ensureBinary(options: BinaryOptions): Promise<string> {
	const cacheDir = path.resolve(options.cacheDir ?? defaultCacheDir());
	const binary = path.join(cacheDir, `convex-local-backend-${options.version}${executable}`);
	const record = `${binary}.sha256`;
	const name = `${platformTarget()}.zip`;
	const key = `${options.version}/${name}`;
	const recorded = await readFile(record, 'utf8').catch(() => undefined);
	const accepted =
		options.assets === undefined || options.assets[key]?.digest.toLowerCase() === recorded;
	if (recorded !== undefined && accepted && (await stat(binary).catch(() => undefined))?.isFile()) {
		return binary;
	}

	const fetcher = options.fetch ?? fetch;
	const delay = options.retryDelayMs ?? ((attempt) => attempt * 1000);
	let assets = options.assets;
	options.log?.(`Downloading Convex backend ${options.version}`);
	await mkdir(cacheDir, { recursive: true });

	for (let attempt = 1; ; attempt++) {
		const work = path.join(cacheDir, `.download-${process.pid}-${randomUUID()}`);
		try {
			assets ??= await releaseAssets(options.version, { fetch: fetcher });
			const asset = assets[key];
			if (asset === undefined) throw new Error(`No SHA-256 digest for ${key}`);
			await mkdir(work);
			const archive = path.join(work, name);
			await writeFile(archive, await download(asset, options.version, name, fetcher));
			await extract(archive, work);
			const extracted = path.join(work, `convex-local-backend${executable}`);
			if (!(await stat(extracted).catch(() => undefined))?.isFile()) {
				throw new ArchiveError(`${name} holds no convex-local-backend${executable}`);
			}
			await chmod(extracted, 0o755);
			await rm(record, { force: true });
			try {
				await rename(extracted, binary);
			} catch (error) {
				if (!(await stat(binary).catch(() => undefined))?.isFile()) throw error;
				if ((await sha256(extracted)) !== (await sha256(binary))) {
					throw new Error(`${binary} differs from the verified ${name}`, { cause: error });
				}
			}
			await writeFile(record, asset.digest.toLowerCase());
			return binary;
		} catch (error) {
			if (!retryable(error) || attempt === ATTEMPTS) throw error;
			await new Promise((resolve) => setTimeout(resolve, delay(attempt)));
		} finally {
			await rm(work, { recursive: true, force: true });
		}
	}
}
