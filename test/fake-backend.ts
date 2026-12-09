import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const args = process.argv.slice(2);
const option = (name: string) => args[args.indexOf(name) + 1];

if (args[0] === 'keygen') {
	setTimeout(
		() => {
			console.log(`convex-local|key-${process.pid}`);
			process.exit(0);
		},
		Number(process.env.FAKE_KEYGEN_DELAY_MS ?? 0)
	);
} else {
	const name = option('--instance-name');
	console.log('backend booting');
	createServer((req, res) => {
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
				res.end(req.url === '/instance_name' ? name : '{}');
			});
	}).listen(Number(option('--port')), '127.0.0.1');
	const exitAfter = Number(process.env.FAKE_BACKEND_EXIT_AFTER_MS ?? 0);
	if (exitAfter) {
		setTimeout(() => {
			console.error('fatal: database disk image is malformed');
			process.exit(7);
		}, exitAfter);
	}
}
