const MAX_PAGES = 20;

/** Network navigations and first visits share build and eviction rules. */
export async function keepPage(
	version: string,
	key: string,
	response: Response,
	current = () => true
) {
	if (response.headers.get('x-mindline-build') !== version) return;
	try {
		const cache = await caches.open(`mindline-pages-${version}`);
		if (!current()) return;
		// Re-inserted so the latest visit sorts last; the oldest go first.
		await cache.delete(key);
		if (!current()) return;
		await cache.put(key, response);
		// A burn can finish deleting the page while put is still in flight.
		if (!current()) {
			await cache.delete(key);
			return;
		}
		const keys = await cache.keys();
		for (const old of keys.slice(0, Math.max(0, keys.length - MAX_PAGES))) {
			await cache.delete(old);
		}
	} catch {
		/* storage full or unavailable: the page still loads, just not offline */
	}
}

/** First visits can precede worker control. Client navigation has no document request at all. */
export async function rememberRoom(version: string, current: () => boolean) {
	if (!navigator.serviceWorker || !('caches' in globalThis)) return;
	const { origin, pathname } = location;
	const key = origin + pathname;
	const visiting = () => current() && location.pathname === pathname;
	try {
		// ready never rejects, even if installation failed while offline.
		let timer: ReturnType<typeof setTimeout>;
		const timeout = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), 60_000);
		});
		const ready = await Promise.race([
			navigator.serviceWorker.ready.then(() => true),
			timeout
		]).finally(() => clearTimeout(timer));
		if (!ready) return;
		if (!visiting() || !(await caches.has(`mindline-${version}`))) return;
		if (await caches.match(key, { cacheName: `mindline-pages-${version}` })) return;
		if (!visiting()) return;
		const response = await fetch(key, {
			mode: 'same-origin',
			redirect: 'error',
			referrerPolicy: 'no-referrer',
			cache: 'no-store'
		});
		if (response.ok && response.type === 'basic' && visiting()) {
			await keepPage(version, key, response, visiting);
		}
	} catch {
		/* Offline or storage blocked. Never prevent the room from opening. */
	}
}
