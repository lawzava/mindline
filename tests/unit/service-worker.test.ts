import { afterEach, expect, test, vi } from 'vitest';
import type { Manifest } from 'vite';

const manifests = import.meta.glob<Manifest>(
	'../../.svelte-kit/output/client/.vite/manifest.json',
	{
		eager: true,
		import: 'default'
	}
);
const manifest = Object.values(manifests)[0];
const build = vi.hoisted(() => [
	'/room.js',
	'/inter-latin-wght.a.woff2',
	'/inter-greek-wght.b.woff2'
]);

vi.mock('$service-worker', () => ({
	version: 'current',
	base: '',
	files: ['/env-config.js', '/boot.js'],
	build
}));

afterEach(() => vi.unstubAllGlobals());

test('install skips the manifest QR decoder and caches extra fonts only on demand', async () => {
	const origin = 'https://example.test';
	const listeners = new Map();
	vi.stubGlobal('self', {
		location: { origin },
		addEventListener: (name: string, handler: EventListener) => listeners.set(name, handler)
	});
	const stored = new Map<string, Response>();
	const cache = {
		addAll: async (paths: string[]) => {
			for (const path of paths) stored.set(origin + path, new Response(path));
		},
		match: async (request: Request) => stored.get(request.url)?.clone(),
		put: async (request: Request, response: Response) => stored.set(request.url, response)
	};
	vi.stubGlobal('caches', { open: async () => cache });
	vi.stubGlobal('fetch', async () => new Response('font'));
	const decoder = manifest && Object.values(manifest).find((entry) => entry.name === 'jsQR');
	if (manifest) expect(decoder?.isDynamicEntry).toBe(true);
	const decoderPath = '/' + (decoder?.file ?? 'unknown-decoder.js');
	build.push(decoderPath);
	await import('../../src/service-worker.js');
	const pending: Promise<unknown>[] = [];
	const waitUntil = (promise: Promise<unknown>) => pending.push(promise);
	listeners.get('install')({ waitUntil });
	await Promise.all(pending);
	expect([...stored.keys()]).toEqual([
		origin + '/room.js',
		origin + '/inter-latin-wght.a.woff2',
		...(manifest ? [] : [origin + decoderPath]),
		origin + '/boot.js'
	]);
	const request = new Request(origin + '/inter-greek-wght.b.woff2');
	async function readFont() {
		let result: Promise<Response> | undefined;
		listeners.get('fetch')({
			request,
			waitUntil,
			respondWith: (response: Promise<Response>) => (result = response)
		});
		const response = await result;
		await Promise.all(pending);
		return response?.text();
	}
	expect(await readFont()).toBe('font');
	vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
	expect(await readFont()).toBe('font');
});
