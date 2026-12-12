import { test, expect } from '@playwright/test';
import {
	cleanup,
	createRoom,
	createSecondContext,
	goToLandingPage,
	joinRoom,
	keyFragmentFor,
	sendMessage,
	waitForMessage
} from './helpers/test-utils';

test.describe.configure({ mode: 'serial' });

test('a waiting guest can update their name before approval', async ({ page, browser }) => {
	const roomId = await createRoom(page);
	const context = await createSecondContext(browser);
	try {
		const guest = await context.newPage();
		await joinRoom(guest, roomId);
		const request = page.getByTestId('admission-request');
		await expect(request).toContainText('Anonymous', { timeout: 30000 });
		const name = guest.getByRole('textbox', { name: 'Your name (optional)' });
		await name.fill('Robin');
		await name.press('Enter');
		await expect(request).toContainText('Robin wants to join');
		await name.fill('Robin Lee');
		await expect(request).toContainText('Robin Lee wants to join');
		await expect(guest.getByTestId('connection-status')).toHaveCount(0);
		await expect(guest.getByTestId('message-input')).toHaveCount(0);
		await expect(page.getByTestId('peer-count')).toHaveAttribute('data-peer-count', '0');
		await request.getByRole('button', { name: 'Let in' }).click();
		await sendMessage(guest, 'hello after approval');
		await waitForMessage(page, 'hello after approval');
	} finally {
		await cleanup(context);
	}
});

test('room menu stays tappable while the failed copy toast is visible', async ({
	page,
	isMobile
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(navigator, 'clipboard', { value: undefined });
		document.execCommand = () => false;
	});
	await goToLandingPage(page);
	await page.getByTestId('create-room-btn').click();
	await page.getByTestId('copy-room-btn').click();
	const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Failed to copy link' });
	await expect(toast).toBeInViewport({ ratio: 1 });
	const menu = page.getByTestId('room-menu-btn');
	if (isMobile) await menu.tap({ timeout: 1000 });
	else await menu.click({ timeout: 1000 });
	await expect(page.getByTestId('approval-toggle')).toBeVisible();
	await expect(toast).toBeVisible();
});

test('copy warns about open access only when approval is off', async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } });
	});
	await createRoom(page);
	await page.getByTestId('copy-room-btn').click();
	const toast = page.locator('[data-sonner-toast]');
	await expect(toast).toContainText('Invite link copied!');
	await expect(toast).not.toContainText('Anyone with the link can join');
	await page.getByTestId('room-menu-btn').click();
	await page.getByTestId('approval-toggle').click();
	await expect(page.getByTestId('approval-toggle')).toHaveAttribute('aria-pressed', 'false');
	await page.keyboard.press('Escape');
	await page.getByTestId('copy-room-btn').click();
	await expect(toast.filter({ hasText: 'Anyone with the link can join' })).toBeVisible();
});

test('a full signaling room is not a host waiting room', async ({ page }) => {
	await page.routeWebSocket('**/ws', (ws) =>
		ws.onMessage(() => ws.send(JSON.stringify({ type: 'error', message: 'Room is full.' })))
	);
	await page.goto(`/full-room?fastConnect=true${keyFragmentFor('full-room')}`);
	await expect(page.getByText('Room is full.', { exact: true })).toBeVisible();
	await expect(page.getByTestId('admission-waiting')).toHaveCount(0);
	await expect(page.getByTestId('message-input')).toHaveCount(0);
});

test('a new room asks before letting people in, and a member can remove someone', async ({
	page,
	browser
}) => {
	const roomId = await createRoom(page);
	await expect(page.getByTestId('message-list')).toContainText('New guests need approval');
	const contextB = await createSecondContext(browser);
	const pageB = await contextB.newPage();
	await joinRoom(pageB, roomId);

	// B holds the link but waits at the door; A decides.
	await expect(pageB.getByTestId('admission-waiting')).toBeVisible({ timeout: 30000 });
	await expect(pageB.getByTestId('message-input')).toHaveCount(0);
	await expect(pageB.getByText(/Connected|just you|Say hello/)).toHaveCount(0);
	const request = page.getByTestId('admission-request');
	await expect(request).toBeVisible({ timeout: 30000 });
	await expect(page.getByTestId('invite-btn')).toHaveCount(0);
	await sendMessage(page, 'before B was let in');
	// Nothing reaches a waiting device: no message, no draft, no key.
	await pageB.waitForTimeout(2500);
	await expect(pageB.getByText('before B was let in')).toHaveCount(0);
	await request.getByRole('button', { name: 'Let in' }).click();

	await expect(pageB.getByTestId('admission-waiting')).toBeHidden({ timeout: 15000 });
	await sendMessage(page, 'welcome in');
	await waitForMessage(pageB, 'welcome in', 20000);
	await sendMessage(pageB, 'thanks');
	await waitForMessage(page, 'thanks', 20000);

	// Removal: B is told, and nothing sent afterwards reaches B.
	await pageB.getByTestId('message-input').fill('unfinished thought');
	await expect(page.getByTestId('draft-indicator')).toContainText('unfinished thought');
	await page.getByTestId('peer-count').click();
	await page.getByTestId('peer-list').getByRole('button', { name: 'Remove' }).click();
	await page.getByRole('button', { name: 'Remove from room' }).click();
	await expect(pageB.getByTestId('admission-removed')).toBeVisible({ timeout: 15000 });
	await expect(page.getByTestId('peer-count')).toHaveAttribute('data-peer-count', '0');
	await expect(page.getByTestId('draft-indicator')).toBeHidden();
	await sendMessage(page, 'after removal');
	await pageB.waitForTimeout(3000);
	await expect(pageB.getByText('after removal')).toHaveCount(0);

	await cleanup(contextB);
	await expect(page.getByTestId('peer-count')).toHaveAttribute('data-peer-count', '0');
});

test('a member can turn someone away', async ({ page, browser }) => {
	const roomId = await createRoom(page);
	const contextC = await createSecondContext(browser);
	const pageC = await contextC.newPage();
	await joinRoom(pageC, roomId);

	const request = page.getByTestId('admission-request');
	await expect(request).toBeVisible({ timeout: 30000 });
	await request.getByRole('button', { name: 'Not now' }).click();
	await expect(pageC.getByTestId('admission-denied')).toBeVisible({ timeout: 15000 });
	await expect(request).toBeHidden();

	await cleanup(contextC);
});

test('turning approval off lets the next person straight in', async ({ page, browser }) => {
	const roomId = await createRoom(page);
	await page.getByTestId('room-menu-btn').click();
	const toggle = page.getByTestId('approval-toggle');
	await expect(toggle).toHaveAttribute('aria-pressed', 'true');
	await toggle.click();
	await expect(toggle).toHaveAttribute('aria-pressed', 'false');
	await expect(page.getByTestId('message-list')).toContainText('Anyone with the link can join');
	await page.keyboard.press('Escape');

	const contextD = await createSecondContext(browser);
	const pageD = await contextD.newPage();
	await joinRoom(pageD, roomId);
	await sendMessage(pageD, 'walked right in');
	await waitForMessage(page, 'walked right in', 30000);
	await expect(pageD.getByTestId('admission-waiting')).toHaveCount(0);

	await pageD.getByTestId('message-input').fill('leaving now');
	await expect(page.getByTestId('draft-indicator')).toContainText('leaving now');
	await cleanup(contextD);
	await expect(page.getByTestId('peer-count')).toHaveAttribute('data-peer-count', '0');
	await expect(page.getByTestId('draft-indicator')).toBeHidden();
});

test('when the host allows it, a member lets someone in while the host is away', async ({
	page,
	browser
}) => {
	const roomId = await createRoom(page);
	const contextB = await createSecondContext(browser);
	const pageB = await contextB.newPage();
	await joinRoom(pageB, roomId);
	const request = page.getByTestId('admission-request');
	await expect(request).toBeVisible({ timeout: 30000 });
	await request.getByRole('button', { name: 'Let in' }).click();
	await expect(pageB.getByTestId('admission-waiting')).toBeHidden({ timeout: 15000 });

	await page.getByTestId('room-menu-btn').click();
	await page.getByTestId('members-admit-toggle').click();
	await expect(page.getByTestId('members-admit-toggle')).toContainText('On');
	await page.keyboard.press('Escape');
	// B learns the setting, then the host leaves.
	await sendMessage(page, 'members may let people in now');
	await waitForMessage(pageB, 'members may let people in now', 20000);
	await page.getByTestId('leave-room-btn').click();

	const contextC = await createSecondContext(browser);
	const pageC = await contextC.newPage();
	await joinRoom(pageC, roomId);
	await expect(pageC.getByTestId('admission-waiting')).toBeVisible({ timeout: 30000 });
	const requestAtB = pageB.getByTestId('admission-request');
	await expect(requestAtB).toBeVisible({ timeout: 30000 });
	await requestAtB.getByRole('button', { name: 'Let in' }).click();
	await expect(pageC.getByTestId('admission-waiting')).toBeHidden({ timeout: 15000 });
	await sendMessage(pageB, 'come in, C');
	await waitForMessage(pageC, 'come in, C', 20000);
	await sendMessage(pageC, 'hello B');
	await waitForMessage(pageB, 'hello B', 20000);

	await cleanup(contextC);
	await cleanup(contextB);
});
