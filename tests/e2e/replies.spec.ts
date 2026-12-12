import { test, expect } from '@playwright/test';
import {
	cleanup,
	createSecondContext,
	generateTestRoomId,
	handleUnavailableP2P,
	joinRoom,
	sendMessage,
	waitForMessage,
	waitForPeersConnected
} from './helpers/test-utils';

test('a saved file loads near the viewport and releases its URL on leaving', async ({ page }) => {
	await joinRoom(page, generateTestRoomId('lazy-media'));
	await page.getByTestId('file-input').setInputFiles({
		name: 'saved.txt',
		mimeType: 'text/plain',
		buffer: Buffer.from('local file')
	});
	const file = page.getByTestId('media-file');
	await expect(file).toHaveAttribute('href', /^blob:/);
	for (let i = 0; i < 8; i++)
		await sendMessage(page, `paragraph ${i} ${'a long line '.repeat(90)}`);
	await page.reload();
	await expect(file).toBeAttached();
	await expect(file).not.toBeInViewport();
	await expect(file).toHaveAttribute('href', '#');
	await file.scrollIntoViewIfNeeded();
	await expect(file).toHaveAttribute('href', /^blob:/);
	const url = await file.getAttribute('href');
	await page.getByRole('button', { name: 'Jump to latest' }).click();
	await expect(file).toHaveAttribute('href', '#');
	expect(
		await page.evaluate(
			async (url) =>
				fetch(url!).then(
					() => true,
					() => false
				),
			url
		)
	).toBe(false);
});

test('a returning image keeps its saved height until decode completes', async ({ page }) => {
	await joinRoom(page, generateTestRoomId('lazy-image'));
	const png = await page.evaluate(() => {
		const canvas = document.createElement('canvas');
		canvas.width = 300;
		canvas.height = 400;
		return canvas.toDataURL().split(',')[1];
	});
	await page.getByTestId('file-input').setInputFiles({
		name: 'saved.png',
		mimeType: 'image/png',
		buffer: Buffer.from(png, 'base64')
	});
	const image = page.getByTestId('media-image');
	const attachment = page.getByTestId('media-attachment');
	await image.evaluate((img: HTMLImageElement) => img.decode());
	const height = await attachment.evaluate((el) => el.offsetHeight);
	expect(height).toBeGreaterThan(0);
	for (let i = 0; i < 8; i++)
		await sendMessage(page, `paragraph ${i} ${'a long line '.repeat(90)}`);
	await expect(image).not.toBeAttached();
	await expect(attachment).toHaveCSS('min-height', `${height}px`);
	await page.evaluate(() => {
		const decode = HTMLImageElement.prototype.decode;
		HTMLImageElement.prototype.decode = async function () {
			await decode.call(this);
			this.dataset.decoding = 'true';
			await new Promise<void>((resolve) =>
				this.addEventListener('finish-decode', () => resolve(), { once: true })
			);
		};
	});
	await attachment.scrollIntoViewIfNeeded();
	await expect(image).toHaveAttribute('data-decoding', 'true');
	await expect(attachment).toHaveCSS('min-height', `${height}px`);
	await image.dispatchEvent('finish-decode');
	await expect(attachment).not.toHaveCSS('min-height', `${height}px`);
});

test('a file replies on both devices and releases the composer quote', async ({
	page,
	browser
}) => {
	const roomId = generateTestRoomId('reply-file');
	const context = await createSecondContext(browser);
	const guest = await context.newPage();
	await joinRoom(page, roomId);
	await joinRoom(guest, roomId);
	if (!(await waitForPeersConnected(page, guest))) handleUnavailableP2P('File reply needs a peer');
	await sendMessage(page, 'send the notes');
	await waitForMessage(guest, 'send the notes');
	const bubble = guest.getByTestId('message-bubble');
	await bubble.hover();
	await bubble.getByRole('button', { name: 'Reply' }).click();
	await guest
		.getByTestId('file-input')
		.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') });
	await expect(guest.getByTestId('reply-preview')).toBeHidden();
	for (const device of [page, guest])
		await expect(device.getByTestId('reply-quote')).toContainText('send the notes');
	await cleanup(context);
});

test('a reply quotes the message it answers on both sides and jumps to it', async ({
	page,
	browser
}) => {
	const roomId = generateTestRoomId('replies');
	const contextB = await createSecondContext(browser);
	const pageB = await contextB.newPage();
	await joinRoom(page, roomId);
	await joinRoom(pageB, roomId);
	if (!(await waitForPeersConnected(page, pageB))) {
		await cleanup(contextB);
		handleUnavailableP2P('Replies test failed: peers never connected');
	}

	await sendMessage(page, 'what time works for you?');
	for (let i = 0; i < 55; i++) await sendMessage(page, `filler ${i}`);
	await waitForMessage(pageB, 'filler 54');
	await expect(
		pageB.getByTestId('message-bubble').getByText('filler 54', { exact: true })
	).toBeInViewport({ ratio: 1 });

	await expect(pageB.getByTestId('message-bubble')).toHaveCount(50);
	const earlier = pageB.getByRole('button', { name: 'Show earlier messages' });
	await earlier.scrollIntoViewIfNeeded();
	const anchor = pageB.getByText('filler 5', { exact: true });
	await expect(anchor).toBeInViewport();
	const before = await anchor.evaluate((el) => el.getBoundingClientRect().top);
	await earlier.click();
	await expect(pageB.getByTestId('message-bubble')).toHaveCount(56);
	expect(
		Math.abs((await anchor.evaluate((el) => el.getBoundingClientRect().top)) - before)
	).toBeLessThan(2);

	const original = pageB
		.getByTestId('message-bubble')
		.filter({ hasText: 'what time works for you?' });
	await original.hover();
	await original.getByRole('button', { name: 'Reply' }).click();
	const quoteBar = pageB.getByTestId('reply-preview');
	await expect(quoteBar).toContainText('what time works for you?');
	await pageB.getByTestId('message-input').fill('3pm is good');
	await pageB.getByTestId('message-input').press('Enter');
	await expect(quoteBar).toBeHidden();

	await waitForMessage(page, '3pm is good');
	const reply = page.getByTestId('message-bubble').filter({ hasText: '3pm is good' });
	const quote = reply.getByTestId('reply-quote');
	await expect(quote).toContainText('what time works for you?');
	await expect(page.getByTestId('message-bubble')).toHaveCount(50);
	await expect(reply).toBeInViewport();

	await quote.click();
	// The original's own body text (the quote repeats it in a <span>).
	await expect(
		page
			.getByTestId('message-list')
			.locator('p')
			.getByText('what time works for you?', { exact: true })
	).toBeInViewport();
	await page.getByRole('button', { name: 'Jump to latest' }).click();
	await expect(reply).toBeInViewport();

	await cleanup(contextB);
});

test('Escape cancels a reply before sending', async ({ page }) => {
	await joinRoom(page, generateTestRoomId('reply-cancel'));
	await sendMessage(page, 'first');
	const bubble = page.getByTestId('message-bubble').filter({ hasText: 'first' });
	await bubble.hover();
	await bubble.getByRole('button', { name: 'Reply' }).click();
	await expect(page.getByTestId('reply-preview')).toBeVisible();
	await page.getByTestId('message-input').press('Escape');
	await expect(page.getByTestId('reply-preview')).toBeHidden();
});
