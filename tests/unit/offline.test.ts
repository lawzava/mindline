import { afterEach, expect, test, vi } from 'vitest';
import { rememberRoom } from '../../src/lib/offline';

afterEach(() => vi.unstubAllGlobals());

const key = 'https://example.test/room';

function setup(build = 'current') {
	const cache = {
		match: vi.fn(),
		delete: vi.fn(),
		put: vi.fn(),
		keys: async () => Array.from({ length: 21 }, (_, i) => `page-${i}`)
	};
	vi.stubGlobal('location', new URL(`${key}?query#secret`));
	vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve() } });
	vi.stubGlobal('caches', {
		match: cache.match,
		has: async (name: string) => name === 'mindline-current',
		open: async (name: string) => {
			expect(name).toBe('mindline-pages-current');
			return cache;
		}
	});
	const response = new Response('room', { headers: { 'x-mindline-build': build } });
	Object.defineProperty(response, 'type', { value: 'basic' });
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => response)
	);
	return cache;
}

test('only the current path goes to the network and cache; evict the oldest page', async () => {
	const cache = setup();
	await rememberRoom('current', () => true);
	expect(fetch).toHaveBeenCalledWith(
		key,
		expect.objectContaining({
			referrerPolicy: 'no-referrer',
			redirect: 'error',
			mode: 'same-origin'
		})
	);
	expect(cache.put).toHaveBeenCalledWith(key, expect.any(Response));
	expect(cache.delete).toHaveBeenCalledWith('page-0');
	expect(cache.delete).not.toHaveBeenCalledWith('page-1');
});

test('a different build cannot seed this page cache', async () => {
	const cache = setup('newer');
	await rememberRoom('current', () => true);
	expect(cache.put).not.toHaveBeenCalled();
});

test('do not refetch a cached room or populate a missing build', async () => {
	const cache = setup();
	cache.match.mockResolvedValue(new Response('cached'));
	await rememberRoom('current', () => true);
	cache.match.mockReset();
	await rememberRoom('different', () => true);
	expect(fetch).not.toHaveBeenCalled();
});

test('a visit that ends during the fetch cannot recreate the page', async () => {
	const cache = setup();
	let current = true;
	vi.mocked(fetch).mockImplementationOnce(async () => {
		current = false;
		const response = new Response('late', { headers: { 'x-mindline-build': 'current' } });
		Object.defineProperty(response, 'type', { value: 'basic' });
		return response;
	});
	await rememberRoom('current', () => current);
	expect(cache.put).not.toHaveBeenCalled();
});

test('a room left before the worker is ready is not fetched', async () => {
	setup();
	let current = true;
	const saving = rememberRoom('current', () => current);
	current = false;
	await saving;
	expect(fetch).not.toHaveBeenCalled();
});

test('stop waiting if worker installation never finishes', async () => {
	setup();
	vi.useFakeTimers();
	try {
		vi.stubGlobal('navigator', { serviceWorker: { ready: new Promise(() => {}) } });
		const finished = vi.fn();
		void rememberRoom('current', () => true).then(finished);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(finished).toHaveBeenCalledOnce();
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

test('a burn during a page write removes the late copy', async () => {
	const cache = setup();
	let current = true;
	cache.put.mockImplementation(() => {
		current = false;
	});
	await rememberRoom('current', () => current);
	expect(cache.put).toHaveBeenCalled();
	expect(cache.delete).toHaveBeenLastCalledWith(key);
	expect(cache.delete.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
		cache.put.mock.invocationCallOrder[0]
	);
});
