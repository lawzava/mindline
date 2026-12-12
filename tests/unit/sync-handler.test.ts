import { describe, expect, test, vi } from 'vitest';
import { routeP2PMessage, setSendToPeerFn } from '$lib/p2p/handlers';
import { buildSyncRequest } from '$lib/p2p/sync';
import { toB64url } from '$lib/crypto/b64';
import { messages } from '$lib/stores/messages';
import { currentRoomId } from '$lib/stores/room';
import type { Message } from '$lib/types/message';
import type { SyncRequestMessage, TypedP2PMessage } from '$lib/p2p/types';

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('svelte-sonner', () => ({ toast: vi.fn() }));

function history(roomId: string, count: number): Message[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `message-${index}`,
		sender_id: 'alice',
		sender_name: 'Alice',
		message_type: 'Text',
		content: 'x'.repeat(20 * 1024),
		timestamp: index,
		room_id: roomId,
		status: 'sent',
		edited: false,
		edit_timestamp: null,
		original_content: null,
		reply_to: null,
		reactions: {},
		mentions: [],
		local_timestamp: index,
		delivery_attempts: 0,
		size_bytes: 20 * 1024
	}));
}

describe('incremental history', () => {
	const roomId = 'incremental';
	const items = history(roomId, 85).map((m) => ({ ...m, content: 'hello' }));
	async function serve(request: SyncRequestMessage, local: Message[] = items) {
		currentRoomId.set(roomId);
		messages.setRoomMessages(roomId, local);
		const pages: Message[][] = [];
		setSendToPeerFn((_, body) => {
			if (body.type === 'sync-response') pages.push(body.messages);
		});
		await routeP2PMessage(request, 'peer');
		return pages;
	}

	test('a matching v1 digest suppresses a message body', async () => {
		const state = [
			roomId,
			'message-0',
			'alice',
			null,
			'Alice',
			'Text',
			'hello',
			0,
			false,
			null,
			null,
			[],
			[],
			null,
			null,
			null,
			null
		];
		const bytes = new TextEncoder().encode(JSON.stringify(state));
		const digest = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
		expect(
			await serve(
				{
					type: 'sync-request',
					roomId,
					lastSync: 0,
					messageCount: 1,
					requesterId: 'peer',
					summary: { version: 1, digests: [digest] }
				},
				items.slice(0, 1)
			)
		).toEqual([]);
	});

	test('85 reordered copies send zero bodies; a gap and an edit send just two in original order', async () => {
		const copies = [...items].reverse().map((m) => ({
			...m,
			status: 'Delivered',
			synced: true,
			local_timestamp: 123,
			delivery_attempts: 2,
			size_bytes: 5
		}));
		expect(await serve(await buildSyncRequest(roomId, 'peer', copies))).toEqual([]);
		copies[4].id = 'different';
		copies[70].content = 'earlier';
		expect(
			(await serve(await buildSyncRequest(roomId, 'peer', copies))).flat().map((m) => m.id)
		).toEqual(['message-14', 'message-80']);
	});

	test('shared state changes are not hidden by identical ids and timestamps', async () => {
		const attachment: NonNullable<Message['attachment']> = {
			transferId: 'a',
			kind: 'voice',
			name: 'clip',
			mime: 'audio/webm',
			size: 4,
			state: 'local',
			duration: 1,
			waveform: [3]
		};
		const base: Message = {
			...items[0],
			timestamp: Date.now(),
			sender_device: 'device',
			origin: { sig: 'sig', spki: 'key' },
			attachment,
			reactions: { a: { users: ['b', 'c'], count: 2 }, b: { users: ['d'], count: 1 } }
		};
		const remote: Message = {
			...base,
			sender_id: 'device',
			attachment: { ...attachment, state: 'ready' },
			reactions: { b: base.reactions.b, a: { users: ['c', 'b'], count: 2 } }
		};
		const request = await buildSyncRequest(roomId, 'peer', [remote]);
		expect(await serve(request, [base])).toEqual([]);
		const changes: Partial<Message>[] = [
			{ origin: { sig: 'other', spki: 'key' } },
			{ origin: { sig: 'sig', spki: 'other' } },
			{ origin: undefined },
			{ sender_device: 'another' },
			{ sender_name: 'Else' },
			{ edited: true },
			{ edit_timestamp: 42 },
			{ message_type: 'Deleted' },
			{ ttl: 30000 },
			{ timer: 0 },
			{ reply_to: 'quoted' },
			{ mentions: ['bob'] },
			{ reactions: {} },
			{ reactions: { ...base.reactions, a: { users: ['b', 'd'], count: 2 } } },
			{ attachment: { ...attachment, waveform: [4] } },
			{ attachment: { ...attachment, thumb: 'preview' } }
		];
		for (const change of changes) {
			const changed = { ...base, ...change };
			expect(await serve(request, [changed])).toEqual([[changed]]);
		}
	});

	test('a full 500-message disk page fits one request without plaintext bodies', async () => {
		const full = history(roomId, 500).map((m) => ({ ...m, content: 'private message' }));
		const request = await buildSyncRequest(roomId, 'peer', full);
		expect(request.summary?.digests).toHaveLength(500);
		expect(JSON.stringify(request)).not.toContain('private message');
		expect(new TextEncoder().encode(JSON.stringify(request)).length).toBeLessThan(32 * 1024);
		expect(await serve(request, full)).toEqual([]);
	});

	test('invalid, oversized, legacy and failed digests fall back to all pages', async () => {
		const request = await buildSyncRequest(roomId, 'peer', items);
		const digests = request.summary!.digests;
		for (const summary of [
			undefined,
			{ version: 2, digests },
			{ version: 1, digests: digests.slice(1) },
			{ version: 1, digests: [...digests.slice(1), '!'] },
			{ version: 1, digests: Array(513).fill(digests[0]) }
		]) {
			expect(
				(await serve({ ...request, summary } as SyncRequestMessage)).map((p) => p.length)
			).toEqual([40, 40, 5]);
		}
		const large = history(roomId, 513);
		const largeRequest = {
			...request,
			messageCount: 513,
			summary: { version: 1 as const, digests: [...digests, ...Array(428).fill(digests[0])] }
		};
		expect((await serve(largeRequest)).flat()).toHaveLength(85);
		expect((await buildSyncRequest(roomId, 'peer', large)).summary).toBeUndefined();
		expect(
			(
				await serve(
					request,
					large.map((m) => ({ ...m, content: 'hello' }))
				)
			).flat()
		).toHaveLength(513);
		const hash = vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('unavailable'));
		try {
			expect((await buildSyncRequest(roomId, 'peer', items)).summary).toBeUndefined();
			expect((await serve(request)).map((p) => p.length)).toEqual([40, 40, 5]);
		} finally {
			hash.mockRestore();
		}
	});

	test('a connection or room change while hashing cancels the response', async () => {
		const request = await buildSyncRequest(roomId, 'peer', items.slice(1));
		for (const switchRoom of [true, false]) {
			const pending = serve(request);
			const replacement = vi.fn();
			if (switchRoom) currentRoomId.set('elsewhere');
			else setSendToPeerFn(replacement);
			expect(await pending).toEqual([]);
			expect(replacement).not.toHaveBeenCalled();
		}
	});

	test('expiry during hashing is checked against the full timeline, including matched timers', async () => {
		const timer = { ...items[0], timer: 30000 };
		const request = await buildSyncRequest(roomId, 'peer', [timer]);
		const now = vi.spyOn(Date, 'now').mockReturnValue(20000);
		try {
			const pending = serve(request, [timer, { ...items[1], unsigned: true }, items[2]]);
			const outgoing = buildSyncRequest(roomId, 'peer', [
				timer,
				{ ...items[1], unsigned: true },
				items[2]
			]);
			now.mockReturnValue(40000);
			expect((await pending).flat()).toEqual([items[2]]);
			const result = await outgoing;
			expect(result.summary).toBeUndefined();
			expect(result.messageCount).toBe(2);
		} finally {
			now.mockRestore();
		}
	});
});

describe('history response backpressure', () => {
	test('awaits each send and preserves all 129 large history pages', async () => {
		const roomId = 'paged-history';
		currentRoomId.set(roomId);
		messages.setRoomMessages(roomId, history(roomId, 129));
		let finish!: () => void;
		const blocked = new Promise<void>((resolve) => (finish = resolve));
		const send = vi.fn(async (_peer: string, _message: TypedP2PMessage) => {});
		send.mockReturnValueOnce(blocked);
		setSendToPeerFn(send);
		routeP2PMessage({ type: 'sync-request', roomId, timestamp: 0 }, 'peer');
		await Promise.resolve();
		expect(send).toHaveBeenCalledTimes(1);
		finish();
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(129));
		expect(send.mock.calls.map(([, body]) => body.type)).toEqual(Array(129).fill('sync-response'));
	});

	test('a room switch cannot redirect a pending history response to its new connection', async () => {
		const roomId = 'old-room';
		currentRoomId.set(roomId);
		messages.setRoomMessages(roomId, history(roomId, 3));
		let finish!: () => void;
		const blocked = new Promise<void>((resolve) => (finish = resolve));
		const oldSend = vi.fn(async () => {});
		oldSend.mockReturnValueOnce(blocked);
		setSendToPeerFn(oldSend);
		const pending = routeP2PMessage({ type: 'sync-request', roomId, timestamp: 0 }, 'peer');
		const newSend = vi.fn(async () => {});
		setSendToPeerFn(newSend);
		finish();
		await pending;
		expect(oldSend).toHaveBeenCalledTimes(1);
		expect(newSend).not.toHaveBeenCalled();
	});
});
