import { createServer } from 'node:net';
import { recordedPorts } from './backend.js';

export type Ports = { readonly port: number; readonly siteProxyPort: number };

export const FIRST_PORT = 3210;
const PAIRS = 100;
const LAST_PORT = FIRST_PORT + 2 * PAIRS - 1;

const fnv1a = (text: string) => {
	let hash = 0x811c9dc5;
	for (const byte of Buffer.from(text)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
	return hash;
};

export const startPair = (stateDir: string) => FIRST_PORT + 2 * (fnv1a(stateDir) % PAIRS);

export const bindable = (port: number) =>
	new Promise<boolean>((resolve) => {
		const server = createServer();
		server.once('error', () => resolve(false));
		server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
	});

export const overlaps = (ports: Ports, port: number) =>
	ports.port === port || ports.siteProxyPort === port;

export async function choosePorts(
	stateDir: string,
	{ siteProxyPort, vitePort }: { siteProxyPort?: number; vitePort: number }
): Promise<Ports> {
	const previous = recordedPorts(stateDir);
	const first = (startPair(stateDir) - FIRST_PORT) / 2;
	const candidates = Array.from({ length: PAIRS }, (_, index) => {
		const port = FIRST_PORT + 2 * ((first + index) % PAIRS);
		return { port, siteProxyPort: siteProxyPort ?? port + 1 };
	}).filter((pair) => pair.port !== pair.siteProxyPort && !overlaps(pair, vitePort));
	const reused = candidates.find(
		(pair) => previous?.port === pair.port && previous.siteProxyPort === pair.siteProxyPort
	);
	if (reused !== undefined) return reused;
	if (siteProxyPort !== undefined && !(await bindable(siteProxyPort))) {
		throw new Error(`siteProxyPort ${siteProxyPort} is in use`);
	}
	for (const pair of candidates) {
		if (!(await bindable(pair.port))) continue;
		if (siteProxyPort === undefined && !(await bindable(pair.siteProxyPort))) continue;
		return pair;
	}
	throw new Error(`No free port pair between ${FIRST_PORT} and ${LAST_PORT}; set the port option`);
}
