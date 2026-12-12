import { test, expect } from '@playwright/test';
import {
	generateTestRoomId,
	createRoom,
	createSecondContext,
	waitForPeersConnected,
	joinRoom,
	goToLandingPage
} from './helpers/test-utils';

test.describe('Room Page', () => {
	test.describe.configure({ mode: 'serial' });

	test('should load room page with room ID in URL', async ({ page }) => {
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);

		// Check URL contains the room ID
		expect(page.url()).toContain(roomId);

		// Room elements should be visible
		await expect(page.locator('[data-testid="copy-room-btn"]')).toBeVisible();
		await expect(page.locator('[data-testid="leave-room-btn"]')).toBeVisible();
		await expect(page.locator('[data-testid="message-input"]')).toBeVisible();
		await expect(page.locator('[data-testid="message-list"]')).toBeVisible();
	});

	test('the header leads with a human label and keeps the room ID in the menu', async ({
		page
	}) => {
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);

		await expect(page.getByTestId('copy-room-btn')).toHaveText('Your room');
		await page.getByTestId('room-menu-btn').click();
		await expect(page.getByText(`Room ${roomId.slice(0, 8)}…`)).toBeVisible();
	});

	test('should copy room ID to clipboard', async ({ page, context }, testInfo) => {
		const projectName = testInfo.project.name.toLowerCase();
		const isWebKit = projectName.includes('safari') || projectName.includes('webkit');

		// WebKit/Safari often rejects clipboard permission grants; copy via user gesture
		// should still work, and we validate via toast.
		if (!isWebKit) {
			await context.grantPermissions(['clipboard-read', 'clipboard-write']);
		} else {
			try {
				await context.grantPermissions(['clipboard-read', 'clipboard-write']);
			} catch {
				// ignore
			}
		}

		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);

		// Click copy button
		await page.locator('[data-testid="copy-room-btn"]').click();

		// Toast should appear
		await expect(page.getByText('Invite link copied', { exact: false })).toBeVisible({
			timeout: 3000
		});

		// Safari/WebKit does not reliably allow programmatic clipboard reads.
		if (!isWebKit) {
			const clipboardContent = await page.evaluate(() => navigator.clipboard.readText());
			// The invite is the full URL: room id in the path, key fragment intact.
			expect(clipboardContent).toContain(`/${roomId}`);
			expect(clipboardContent).toContain('#k=');
		}
	});

	test('burn asks for confirmation from the room menu', async ({ page }) => {
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);

		await page.locator('[data-testid="room-menu-btn"]').click();
		await page.locator('[data-testid="burn-room-btn"]').click();

		await expect(page.getByText('Burn this room?')).toBeVisible();
		await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible();
		await expect(page.locator('[data-testid="leave-burn-btn"]')).toBeVisible();
	});

	test('cancelling a burn stays in the room', async ({ page }) => {
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);

		await page.locator('[data-testid="room-menu-btn"]').click();
		await page.locator('[data-testid="burn-room-btn"]').click();
		await page.getByRole('button', { name: 'Cancel' }).click();

		await expect(page.getByText('Burn this room?')).toBeHidden();
		expect(page.url()).toContain(roomId);
		await expect(page.locator('[data-testid="message-input"]')).toBeVisible();
	});

	test('back leaves the room at once and keeps it in recent rooms', async ({ page }) => {
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);

		await page.locator('[data-testid="leave-room-btn"]').click();

		await page.waitForURL('/');
		await expect(page.getByText('See each other think.')).toBeVisible();
		await expect(page.getByText('Recent rooms')).toBeVisible();
	});

	test('a link with a different key is refused and the saved room still opens', async ({
		page
	}) => {
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);
		const input = page.locator('[data-testid="message-input"]');
		await input.fill('kept safe');
		await input.press('Enter');
		await expect(page.getByTestId('message-list').getByText('kept safe')).toBeVisible();
		await page.locator('[data-testid="leave-room-btn"]').click();
		await page.waitForURL('/');

		const otherKey = await page.evaluate(() => {
			const bytes = crypto.getRandomValues(new Uint8Array(32));
			return btoa(String.fromCharCode(...bytes))
				.replace(/\+/g, '-')
				.replace(/\//g, '_')
				.replace(/=+$/, '');
		});
		await page.goto(`/${roomId}?fastConnect=true#k=${otherKey}`);
		await expect(page.getByTestId('key-mismatch-state')).toBeVisible();

		await page.getByRole('button', { name: 'Open saved room' }).click();
		await expect(page.getByTestId('message-list').getByText('kept safe')).toBeVisible();
	});

	test('a second tab of the same room asks before taking over', async ({ page, context }) => {
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);
		const second = await context.newPage();
		try {
			await second.goto(page.url());
			await expect(second.getByTestId('other-tab-state')).toBeVisible();

			await second.getByRole('button', { name: 'Use here' }).click();
			await expect(second.locator('[data-testid="message-input"]')).toBeVisible();
			await expect(page.getByTestId('other-tab-state')).toBeVisible();
		} finally {
			await second.close();
		}
	});

	test('burn & leave removes keys, history, and room markers from the device', async ({ page }) => {
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);

		// Create some history so there is something to burn
		const input = page.locator('[data-testid="message-input"]');
		await input.fill('burn me');
		await input.press('Enter');
		await expect(page.getByText('burn me')).toBeVisible();

		await page.locator('[data-testid="room-menu-btn"]').click();
		await page.locator('[data-testid="burn-room-btn"]').click();
		await page.locator('[data-testid="leave-burn-btn"]').click();
		await page.waitForURL('/');

		const residue = await page.evaluate(async (id) => {
			const idbGet = (db: string, store: string) =>
				new Promise<unknown>((resolve) => {
					const open = indexedDB.open(db);
					open.onsuccess = () => {
						const conn = open.result;
						if (!conn.objectStoreNames.contains(store)) {
							conn.close();
							resolve(undefined);
							return;
						}
						const req = conn.transaction(store).objectStore(store).get(id);
						req.onsuccess = () => {
							conn.close();
							resolve(req.result);
						};
						req.onerror = () => {
							conn.close();
							resolve(undefined);
						};
					};
					open.onerror = () => resolve(undefined);
				});
			return {
				keys: await idbGet('mindline-keys', 'rooms', id),
				replay: await idbGet('mindline-keys', 'replay', id),
				history: await idbGet('mindline-messages', 'pages', id),
				legacyPlaintext: localStorage.getItem(`chatHistory_${id}`),
				currentRoom: localStorage.getItem('mindline_currentRoomId')
			};
		}, roomId);

		expect(residue.keys).toBeUndefined();
		expect(residue.replay).toBeUndefined();
		expect(residue.history).toBeUndefined();
		expect(residue.legacyPlaintext).toBeNull();
		expect(residue.currentRoom).toBeNull();
	});

	test('burning in one tab evacuates other tabs of the same room', async ({ page, context }) => {
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);
		const roomUrl = page.url(); // includes the #k= fragment

		const second = await context.newPage();
		await second.goto(roomUrl);
		// Only one tab holds the room; the other waits but still holds keys
		// once it has taken over, so take over and hand back first.
		await second.getByRole('button', { name: 'Use here' }).click();
		await expect(second.locator('[data-testid="message-input"]')).toBeVisible();
		await page.getByRole('button', { name: 'Use here' }).click();
		await expect(page.locator('[data-testid="message-input"]')).toBeVisible();

		await page.locator('[data-testid="room-menu-btn"]').click();
		await page.locator('[data-testid="burn-room-btn"]').click();
		await page.locator('[data-testid="leave-burn-btn"]').click();
		await page.waitForURL('/');

		// The second tab holds the keys in memory; the burn broadcast must
		// evacuate it so it cannot re-persist the deleted history.
		await second.waitForURL('/');
		await second.close();
	});

	test('should show empty message state initially', async ({ page }) => {
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);

		// Empty state message should be visible
		await expect(page.getByRole('heading', { name: 'Invite someone' })).toBeVisible();
		await expect(page.getByTestId('connection-status')).toContainText('just you');
	});

	test('should focus message input on load', async ({ page, isMobile }) => {
		// Mobile browsers intentionally do not autofocus inputs on load (it would
		// pop the on-screen keyboard), so this desktop-only behavior is skipped.
		test.skip(isMobile, 'mobile browsers do not autofocus inputs on load');
		const roomId = generateTestRoomId();
		await joinRoom(page, roomId);

		// Give time for focus to be set
		await page.waitForTimeout(500);

		// Message input should be focused
		const input = page.locator('[data-testid="message-input"]');
		await expect(input).toBeFocused();
	});

	test('should navigate between rooms', async ({ page }) => {
		// Create first room
		const roomId1 = await createRoom(page);

		// Navigate to home
		await goToLandingPage(page);

		// Create second room
		const roomId2 = await createRoom(page);

		// Verify different room IDs
		expect(roomId1).not.toBe(roomId2);
		expect(page.url()).toContain(roomId2);
	});
});

test('Together keeps one composer and separates live writing from sent history', async ({
	page,
	browser
}) => {
	const room = generateTestRoomId('together');
	await joinRoom(page, room);
	const input = page.getByTestId('message-input');
	await page.getByTestId('live-typing-toggle').click();
	await input.fill('only mine');
	await page.getByTestId('room-menu-btn').click();
	await page.getByRole('button', { name: 'Together', exact: true }).click();
	await page.keyboard.press('Escape');
	const other = page.getByTestId('together-peer');
	await expect(other).toContainText('No one else here');
	await expect(input).toHaveValue('only mine');
	await expect(page.getByTestId('live-typing-toggle')).toHaveAttribute('aria-pressed', 'false');
	const context = await createSecondContext(browser);
	try {
		const peer = await context.newPage();
		await joinRoom(peer, room);
		expect(await waitForPeersConnected(page, peer)).toBe(true);
		await peer.getByTestId('message-input').fill('still thinking');
		await expect(other).toContainText('still thinking');
		await expect(page.getByTestId('draft-indicator')).toHaveCount(1);
		await expect(page.getByTestId('message-list')).not.toContainText('still thinking');
		await expect(peer.getByTestId('draft-indicator')).toHaveCount(0);
		await peer.getByTestId('message-input').press('Enter');
		await expect(other).not.toContainText('still thinking');
		await expect(page.getByTestId('message-bubble')).toContainText('still thinking');
		await expect(input).toHaveValue('only mine');
		const third = await createSecondContext(browser);
		try {
			await joinRoom(await third.newPage(), room);
			await expect(page.getByTestId('peer-count')).toHaveAttribute('data-peer-count', '2', {
				timeout: 30000
			});
			await expect(other).toHaveCount(0);
			await expect(input).toHaveValue('only mine');
			await expect(page.getByTestId('live-typing-toggle')).toHaveAttribute('aria-pressed', 'false');
		} finally {
			await third.close();
		}
		await expect(other).toBeVisible();
	} finally {
		await context.close();
	}
	await expect(other).toContainText('No one else here');
});

test.describe('link hygiene', () => {
	test('no link key is kept in plain storage, and a keyless rejoin still copies a working invite', async ({
		page,
		context
	}) => {
		await context.grantPermissions(['clipboard-read', 'clipboard-write']);
		const roomId = generateTestRoomId('hygiene');
		await joinRoom(page, roomId);
		const fragment = new URL(page.url()).hash;
		expect(fragment).toMatch(/^#k=/);

		const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
		expect(stored).not.toContain(fragment.slice(3));

		await page.locator('[data-testid="leave-room-btn"]').click();
		await page.waitForURL('/');
		await page
			.getByRole('button', { name: /^Rejoin / })
			.first()
			.click();
		await expect(page.locator('[data-testid="message-input"]')).toBeVisible();
		expect(new URL(page.url()).hash).toBe('');

		await page.locator('[data-testid="copy-room-btn"]').click();
		const copied = await page.evaluate(() => navigator.clipboard.readText());
		expect(new URL(copied).hash).toBe(fragment);
		expect(new URL(copied).pathname).toBe(`/${roomId}`);
	});

	test('going back into a burned room asks before re-creating it', async ({ page }) => {
		const roomId = generateTestRoomId('tombstone');
		await joinRoom(page, roomId);
		await page.locator('[data-testid="room-menu-btn"]').click();
		await page.locator('[data-testid="burn-room-btn"]').click();
		await page.locator('[data-testid="leave-burn-btn"]').click();
		await page.waitForURL('/');

		await page.goBack();
		await expect(page.getByTestId('burned-state')).toBeVisible();
		await page.getByRole('button', { name: 'Open it again' }).click();
		await expect(page.locator('[data-testid="message-input"]')).toBeVisible();
	});
});
