import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

const args = process.argv.slice(2);
const option = (name: string) => args[args.indexOf(name) + 1];

if (args[0] === 'keygen') {
	setTimeout(
		() => {
			console.log(`convex-local|key-${option('--instance-secret')}`);
			process.exit(0);
		},
		Number(process.env.FAKE_KEYGEN_DELAY_MS ?? 0)
	);
} else {
	const name = option('--instance-name');
	const adminKey = `Convex convex-local|key-${option('--instance-secret')}`;
	console.log('backend booting');
	const temporary = process.env.FAKE_BACKEND_TEMPORARY;
	if (temporary) writeFileSync(temporary, '');
	let interrupts = Number(process.env.FAKE_BACKEND_INTERRUPTS ?? 1);
	process.on('SIGINT', () => {
		if (--interrupts > 0) {
			backend.close();
			site.close();
			setInterval(() => {}, 1_000);
			return;
		}
		if (temporary) rmSync(temporary);
		process.exit(0);
	});
	if (process.env.FAKE_BACKEND_ENV) {
		appendFileSync(process.env.FAKE_BACKEND_ENV, `${process.env.INDEX_WORKERS_MAX_BACKOFF}\n`);
	}
	const backend = createServer((req, res) => {
		let body = '';
		req
			.on('data', (chunk) => (body += chunk))
			.on('end', () => {
				if (req.url === '/api/v1/update_environment_variables') {
					appendFileSync(
						process.env.FAKE_EVENTS!,
						JSON.stringify({ env: JSON.parse(body).changes }) + '\n'
					);
				}
				if (req.url === '/api/query' && req.headers.authorization !== adminKey) {
					res.statusCode = 401;
					res.end('{}');
					return;
				}
				if (req.url === '/api/query') {
					res.end(JSON.stringify({ status: 'success', value: null }));
					return;
				}
				res.end(req.url === '/instance_name' ? name : '{}');
			});
	});
	const site = createServer((_req, res) => res.end('site'));
	const fail = (error: Error) => {
		console.error(`fatal: ${error.message}`);
		process.exit(1);
	};
	backend.once('error', fail);
	site.once('error', fail);
	setTimeout(
		() => {
			backend.listen(Number(option('--port')), '127.0.0.1');
			site.listen(Number(option('--site-proxy-port')), '127.0.0.1');
		},
		Number(process.env.FAKE_LISTEN_DELAY_MS ?? 0)
	);
	const exitAfter = Number(process.env.FAKE_BACKEND_EXIT_AFTER_MS ?? 0);
	if (exitAfter) {
		setTimeout(() => {
			console.error('fatal: database disk image is malformed');
			process.exit(7);
		}, exitAfter);
	}
}
