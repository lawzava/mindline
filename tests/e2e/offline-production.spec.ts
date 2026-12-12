import { test, expect } from '@playwright/test';
import {
	generateTestRoomId,
	goToLandingPage,
	joinRoom,
	sendMessage,
	waitForMessage,
	waitForPeersConnected
} from './helpers/test-utils';

test('cold landing loads less than 100 kB of encoded JavaScript', async ({ page }) => {
	await goToLandingPage(page);
	await page.waitForLoadState('networkidle');
	const bytes = await page.evaluate(() =>
		(performance.getEntriesByType('resource') as PerformanceResourceTiming[])
			.filter((entry) => new URL(entry.name).pathname.endsWith('.js'))
			.reduce((sum, entry) => sum + entry.encodedBodySize, 0)
	);
	console.log(`Cold landing JavaScript: ${bytes} bytes`);
	expect(bytes).toBeGreaterThan(0);
	expect(bytes).toBeLessThan(100000);
});

for (const visit of ['direct invite', 'start room']) {
	test(`first ${visit} reopens offline without an online reload`, async ({ page, context }) => {
		if (visit === 'direct invite') {
			await joinRoom(page, generateTestRoomId('first'));
		} else {
			await goToLandingPage(page);
			await page.getByTestId('create-room-btn').click();
		}
		await sendMessage(page, 'first offline message');
		await waitForMessage(page, 'first offline message');
		const path = new URL(page.url()).pathname;
		await page.evaluate(async () => {
			await navigator.serviceWorker.ready;
		});
		await expect
			.poll(() =>
				page.evaluate(async (path) => {
					const name = (await caches.keys()).find((key) => key.startsWith('mindline-pages-'));
					if (!name) return false;
					return !!(await caches.match(path, { cacheName: name }));
				}, path)
			)
			.toBe(true);
		await context.setOffline(true);
		try {
			const response = await page.goto(path);
			expect(response?.fromServiceWorker()).toBe(true);
			expect(response?.status()).toBe(200);
			await waitForMessage(page, 'first offline message');
			await page.getByTestId('reading-settings-btn').click();
			await expect(page.getByTestId('reading-settings')).toBeVisible();
		} finally {
			await context.setOffline(false);
		}
	});
}

test('an offline reload reconnects without a click and exchanges messages both ways', async ({
	page,
	context,
	browser,
	baseURL
}) => {
	test.setTimeout(80000);
	const room = generateTestRoomId('back-online');
	const other = await browser.newContext({ baseURL });
	try {
		const peer = await other.newPage();
		await joinRoom(page, room);
		await joinRoom(peer, room);
		expect(await waitForPeersConnected(page, peer)).toBe(true);
		await sendMessage(peer, 'before offline');
		await waitForMessage(page, 'before offline');
		await page.evaluate(async () => {
			await navigator.serviceWorker.ready;
		});
		await expect
			.poll(() => page.evaluate(async () => !!(await caches.match(location.pathname))))
			.toBe(true);

		await context.setOffline(true);
		const response = await page.goto(`/${room}`);
		expect(response?.fromServiceWorker()).toBe(true);
		await waitForMessage(page, 'before offline');
		expect(await page.evaluate(() => navigator.onLine)).toBe(false);
		await expect(page.getByTestId('connection-status')).toHaveText('Connection failed');

		await context.setOffline(false);
		expect(await waitForPeersConnected(page, peer, 30000)).toBe(true);
		await sendMessage(page, 'after reconnect');
		await waitForMessage(peer, 'after reconnect');
		await sendMessage(peer, 'back again');
		await waitForMessage(page, 'back again');
	} finally {
		await context.setOffline(false);
		await other.close();
	}
});

test('reading settings open offline on first keyboard activation and return focus', async ({
	page,
	context
}) => {
	await goToLandingPage(page);
	expect(await page.evaluate(() => navigator.serviceWorker.controller === null)).toBe(true);
	await context.setOffline(true);
	const trigger = page.getByRole('button', { name: 'Reading', exact: true });
	await trigger.press('Enter');
	const panel = page.getByRole('dialog', { name: 'Reading settings' });
	await expect(page.getByTestId('reading-settings')).toBeVisible();
	await expect(panel).toBeInViewport({ ratio: 0.99 });
	await expect(page.getByTestId('reading-size-default')).toBeFocused();
	await page.keyboard.press('ArrowRight');
	await expect(page.locator('html')).toHaveAttribute('data-reading', 'large');
	await page.keyboard.press('Escape');
	await expect(panel).toBeHidden();
	await expect(trigger).toBeFocused();
	await trigger.click();
	await expect(page.getByTestId('reading-size-large')).toBeFocused();
	await page.getByRole('button', { name: 'Toggle theme' }).click();
	await expect(panel).toBeHidden();
});
