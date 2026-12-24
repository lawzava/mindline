import { test, expect } from '@playwright/test';
import {
	generateTestRoomId,
	waitForConnectionStatus,
	keyFragmentFor,
	joinRoom
} from './helpers/test-utils';

test('incoming drafts keep the path label and do not restart stats polling', async ({
	page,
	browser
}) => {
	const room = generateTestRoomId('draft-path');
	const sender = await browser.newPage();
	try {
		await page.addInitScript(() => {
			RTCPeerConnection.prototype.getStats = async () => {
				const { dataset } = document.documentElement;
				dataset.reads = String(Number(dataset.reads ?? 0) + 1);
				return new Map<string, object>([
					['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
					['pair', { type: 'candidate-pair', localCandidateId: 'a', remoteCandidateId: 'b' }],
					['a', { type: 'local-candidate', candidateType: 'host' }],
					['b', { type: 'remote-candidate', candidateType: 'host' }]
				]);
			};
		});
		await joinRoom(page, room);
		await joinRoom(sender, room);
		const badge = page.getByTestId('connection-status');
		await expect(badge).toContainText('Connected · direct', { timeout: 25000 });
		const start = Date.now();
		await badge.evaluate((element) => {
			const { dataset } = element;
			document.documentElement.dataset.reads = '0';
			new MutationObserver(() => {
				if (!element.textContent?.includes('Connected · direct')) dataset.reset = 'yes';
			}).observe(element, { childList: true, characterData: true, subtree: true });
		});
		const input = sender.getByTestId('message-input');
		for (const text of ['one', 'one two', 'one two three']) {
			await input.fill(text);
			await expect(page.getByTestId('draft-indicator')).toContainText(text);
		}
		// Allow regular polls even on slow runners, but not one read per draft.
		const reads = Number(await page.locator('html').getAttribute('data-reads'));
		expect.soft(reads).toBeLessThanOrEqual(1 + Math.floor((Date.now() - start) / 3000));
		expect(await badge.getAttribute('data-reset')).toBeNull();
	} finally {
		await sender.close();
	}
});

test.describe('Connection Status', () => {
	test.describe.configure({ mode: 'serial' });

	test('should show connection status badge', async ({ page }) => {
		const roomId = generateTestRoomId();
		await page.goto(`/${roomId}${keyFragmentFor(roomId)}`);

		// Connection status should be visible
		const statusBadge = page.locator('[data-testid="connection-status"]');
		await expect(statusBadge).toBeVisible({ timeout: 15000 });
	});

	test('should show connecting status initially', async ({ page }) => {
		const roomId = generateTestRoomId();

		// Navigate to room
		await page.goto(`/${roomId}${keyFragmentFor(roomId)}`);

		// Should show some status (Connecting, Connected, or Local)
		const statusBadge = page.locator('[data-testid="connection-status"]');
		await expect(
			statusBadge
				.filter({ hasText: 'Connecting' })
				.or(statusBadge.filter({ hasText: 'Connected' }))
				.or(statusBadge.filter({ hasText: 'Local' }))
		).toBeVisible({ timeout: 15000 });
	});

	test('should transition to connected or local status', async ({ page }) => {
		const roomId = generateTestRoomId();
		await page.goto(`/${roomId}${keyFragmentFor(roomId)}`);

		// Wait for initial status
		await waitForConnectionStatus(page);

		// Should eventually show Connected or Local
		const statusBadge = page.locator('[data-testid="connection-status"]');

		// Give time for connection to establish
		await page.waitForTimeout(3000);

		// Should be in a stable state - extract just the base status
		const statusText = await statusBadge.textContent();
		// Remove peer count and reconnect attempt numbers
		const baseStatus =
			statusText
				?.split('\u00b7')[0]
				.replace(/\s*\(\d+\/\d+\)/, '')
				.replace(/\.+\s*$/, '')
				.trim() || '';
		expect(['Connected', 'Local', 'Connecting', 'Reconnecting']).toContainEqual(baseStatus);
	});

	test('should show connection status with appropriate styling', async ({ page }) => {
		const roomId = generateTestRoomId();
		await page.goto(`/${roomId}${keyFragmentFor(roomId)}`);

		await waitForConnectionStatus(page);

		// Badge should have styling classes
		const statusBadge = page.locator('[data-testid="connection-status"]');
		await expect(statusBadge).toBeVisible();

		// Check the badge is rendered with some content
		const textContent = await statusBadge.textContent();
		expect(textContent).toBeTruthy();
		expect(textContent!.length).toBeGreaterThan(0);
	});

	test('should maintain connection status visibility throughout session', async ({ page }) => {
		const roomId = generateTestRoomId();
		await page.goto(`/${roomId}${keyFragmentFor(roomId)}`);

		await waitForConnectionStatus(page);

		// Wait some time
		await page.waitForTimeout(2000);

		// Status should still be visible
		const statusBadge = page.locator('[data-testid="connection-status"]');
		await expect(statusBadge).toBeVisible();

		// Type a message (don't send)
		const input = page.locator('[data-testid="message-input"]');
		await input.fill('test message');

		// Status should still be visible
		await expect(statusBadge).toBeVisible();
	});

	test('should handle page reload and reconnection', async ({ page }) => {
		const roomId = generateTestRoomId();
		await page.goto(`/${roomId}${keyFragmentFor(roomId)}`);

		await waitForConnectionStatus(page);

		// Reload the page
		await page.reload();

		// Should show connection status again
		await waitForConnectionStatus(page);

		// Status badge should be visible
		const statusBadge = page.locator('[data-testid="connection-status"]');
		await expect(statusBadge).toBeVisible();
	});
});
