import { beforeEach, describe, expect, test, vi } from 'vitest';
import { routeP2PMessage, setSendToPeerFn, setSelfDeviceFn } from '$lib/p2p/handlers';
import { messages } from '$lib/stores/messages';
import { currentRoomId } from '$lib/stores/room';
import { user } from '$lib/stores/user';
import { createDeviceIdentity, type DeviceIdentity } from '$lib/crypto/identity';
import { signOrigin } from '$lib/crypto/origin';
import { buildSyncRequest } from '$lib/p2p/sync';
import type { Message } from '$lib/types/message';
import type { TypedP2PMessage } from '$lib/p2p/types';

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('svelte-sonner', () => ({ toast: vi.fn() }));
vi.mock('$lib/storage/messages', () => ({ saveRoomMessages: vi.fn(async () => {}) }));

const ROOM = 'room-signed';
let alice: DeviceIdentity;

function base(id: string, device: string, extra: Partial<Message> = {}): Message {
	return {
		id,
		sender_id: device,
		sender_name: 'Alice',
		message_type: 'Text',
		content: `text ${id}`,
		timestamp: 1000,
		room_id: ROOM,
		status: 'Sent',
		edited: false,
		edit_timestamp: null,
		original_content: null,
		reply_to: null,
		reactions: {},
		mentions: [],
		local_timestamp: 1000,
		delivery_attempts: 0,
		size_bytes: 1,
		sender_device: device,
		...extra
	};
}

async function signed(m: Message): Promise<Message> {
	return { ...m, origin: await signOrigin(alice, ROOM, m) };
}

const sync = (list: Message[], from = 'bob-device') =>
	routeP2PMessage(
		{ type: 'sync-response', roomId: ROOM, messages: list, timestamp: 0 } as TypedP2PMessage,
		from
	);

beforeEach(async () => {
	alice ??= await createDeviceIdentity();
	messages.clearRoom(ROOM);
	currentRoomId.set(ROOM);
	user.initialize('Me', 'me');
	setSelfDeviceFn(() => 'my-device');
	setSendToPeerFn(vi.fn());
});

const settle = () => new Promise((r) => setTimeout(r, 50));

describe('history sync verifies author signatures', () => {
	test('two live edits and a missed intermediate edit converge despite local edit history', async () => {
		const initial = await signed(base('multi', alice.deviceId));
		messages.setRoomMessages(ROOM, [initial]);
		for (const [timestamp, newContent] of [
			[2000, 'second'],
			[3000, 'third']
		] as const) {
			const { origin } = await signed({
				...initial,
				edited: true,
				edit_timestamp: timestamp,
				content: newContent
			});
			routeP2PMessage(
				{
					type: 'edit',
					roomId: ROOM,
					messageId: initial.id,
					senderId: 'local-user',
					newContent,
					timestamp,
					origin
				},
				alice.deviceId
			);
			await vi.waitFor(() => expect(messages.getMessage(ROOM, initial.id)?.origin).toEqual(origin));
		}
		const live = messages.getMessage(ROOM, initial.id)!;
		expect(live.original_content).toBe('second');
		messages.setRoomMessages(ROOM, [initial]);
		await sync([live]);
		const received = messages.getMessage(ROOM, initial.id)!;
		expect(received.original_content).toBe(initial.content);
		expect(received.content).toBe('third');
		const send = vi.fn();
		setSendToPeerFn(send);
		await routeP2PMessage(await buildSyncRequest(ROOM, 'peer', [live]), 'peer');
		expect(send).not.toHaveBeenCalled();
	});

	test('live TTL, device reactions, deletion and media match the author copies', async () => {
		const wire = {
			roomId: ROOM,
			senderId: 'user-id',
			senderName: 'Alice',
			timestamp: Date.now(),
			ttl: 60000
		};
		const chat = { ...wire, messageId: 'text', type: 'chat', content: 'hello' } as const;
		routeP2PMessage(chat, alice.deviceId);
		routeP2PMessage(
			{ ...wire, type: 'reaction', messageId: chat.messageId, reaction: 'ok', action: 'add' },
			'reactor-device'
		);
		const author = base(chat.messageId, alice.deviceId, {
			sender_id: wire.senderId,
			content: chat.content,
			ttl: wire.ttl,
			timestamp: wire.timestamp,
			reactions: { ok: { users: ['reactor-device'], count: 1 } }
		});
		const send = vi.fn();
		setSendToPeerFn(send);
		await routeP2PMessage(await buildSyncRequest(ROOM, 'peer', [author]), 'peer');
		expect(send).not.toHaveBeenCalled();
		routeP2PMessage({ ...wire, type: 'delete', messageId: chat.messageId }, alice.deviceId);
		const attachment = {
			transferId: 'clip',
			kind: 'voice' as const,
			name: 'clip.webm',
			mime: 'audio/webm',
			size: 10,
			duration: 1,
			waveform: [1, 2]
		};
		routeP2PMessage(
			{
				...wire,
				...attachment,
				type: 'media-offer',
				messageId: 'voice',
				nonceSalt: 'salt',
				sha256: 'hash'
			},
			alice.deviceId
		);
		const copies: Message[] = [
			{ ...author, message_type: 'Deleted', content: '[Message deleted]' },
			{
				...author,
				id: 'voice',
				message_type: 'Media',
				content: attachment.name,
				reactions: {},
				attachment: { ...attachment, state: 'ready' }
			}
		];
		expect(messages.getRoomMessages(ROOM)).toHaveLength(2);
		await routeP2PMessage(await buildSyncRequest(ROOM, 'peer', copies), 'peer');
		expect(send).not.toHaveBeenCalled();
	});

	test('missing reaction keys are not tombstones and differences keep sending', async () => {
		const removed = await signed(base('reaction', alice.deviceId));
		const stale = { ...removed, reactions: { ok: { count: 1, users: ['device'] } } };
		messages.setRoomMessages(ROOM, [stale]);
		await sync([removed]);
		expect(messages.getMessage(ROOM, stale.id)?.reactions).toEqual(stale.reactions);
		const pages: Message[][] = [];
		setSendToPeerFn((_, body) => {
			if (body.type === 'sync-response') pages.push(body.messages);
		});
		const request = await buildSyncRequest(ROOM, 'peer', [removed]);
		await routeP2PMessage(request, 'peer');
		await routeP2PMessage(request, 'peer');
		expect(pages).toEqual([[stale], [stale]]);
	});

	test('a signed edit is the only delta and converges after verification', async () => {
		const before = [
			await signed(base('stable', alice.deviceId)),
			await signed(base('changed', alice.deviceId))
		];
		const edit = await signed({
			...before[1],
			edited: true,
			edit_timestamp: 2000,
			content: 'revised',
			original_content: before[1].content
		});
		const after = [before[0], edit];
		const pages: Message[][] = [];
		setSendToPeerFn((_, message) => {
			if (message.type === 'sync-response') pages.push(message.messages);
		});
		messages.setRoomMessages(ROOM, after);
		await routeP2PMessage(await buildSyncRequest(ROOM, 'peer', before), 'peer');
		expect(pages).toEqual([[edit]]);
		messages.setRoomMessages(ROOM, before);
		await sync(pages[0]);
		expect(messages.getMessage(ROOM, edit.id)).toMatchObject({
			content: 'revised',
			origin: edit.origin
		});
		await routeP2PMessage(await buildSyncRequest(ROOM, 'peer', after), 'peer');
		expect(pages).toHaveLength(1);
	});

	test('a signed message served by another member is accepted as verified', async () => {
		await sync([await signed(base('s1', alice.deviceId))]);
		const got = messages.getMessage(ROOM, 's1');
		expect(got?.unsigned).toBeFalsy();
		expect(got?.origin).toBeTruthy();
	});

	test('a forged or altered signed message is dropped', async () => {
		const good = await signed(base('s2', alice.deviceId));
		await sync([{ ...good, content: 'words Alice never wrote' }]);
		expect(messages.getMessage(ROOM, 's2')).toBeUndefined();
	});

	test('an unsigned message is kept but marked as an unverified copy', async () => {
		await sync([base('s3', alice.deviceId)]);
		expect(messages.getMessage(ROOM, 's3')?.unsigned).toBe(true);
	});

	test('a message dated far in the future is refused', async () => {
		await sync([await signed(base('s4', alice.deviceId, { timestamp: Date.now() + 3_600_000 }))]);
		expect(messages.getMessage(ROOM, 's4')).toBeUndefined();
	});

	test('a deletion only applies through sync when the author signed it', async () => {
		const live = await signed(base('s5', alice.deviceId));
		messages.setRoomMessages(ROOM, [live]);
		const deletedState = base('s5', alice.deviceId, {
			message_type: 'Deleted',
			content: '[Message deleted]'
		});
		await sync([deletedState]);
		expect(messages.getMessage(ROOM, 's5')?.message_type).toBe('Text');

		await sync([await signed(deletedState)]);
		expect(messages.getMessage(ROOM, 's5')?.message_type).toBe('Deleted');
	});

	test('a newer signed edit arriving through sync is applied', async () => {
		messages.setRoomMessages(ROOM, [await signed(base('s6', alice.deviceId))]);
		const edited = base('s6', alice.deviceId, {
			content: 'fixed typo',
			edited: true,
			edit_timestamp: 2000
		});
		await sync([await signed(edited)]);
		expect(messages.getMessage(ROOM, 's6')?.content).toBe('fixed typo');
	});
});

describe('live chat keeps the author signature', () => {
	test('a chat body with a valid origin stores it; an invalid one is not stored', async () => {
		const m = base('c1', alice.deviceId, { content: 'hi' });
		const origin = await signOrigin(alice, ROOM, m);
		routeP2PMessage(
			{
				type: 'chat',
				roomId: ROOM,
				content: 'hi',
				messageId: 'c1',
				senderId: 'x',
				senderName: 'Alice',
				timestamp: 1000,
				origin
			} as TypedP2PMessage,
			alice.deviceId
		);
		await settle();
		expect(messages.getMessage(ROOM, 'c1')?.origin).toEqual(origin);

		routeP2PMessage(
			{
				type: 'chat',
				roomId: ROOM,
				content: 'changed',
				messageId: 'c2',
				senderId: 'x',
				senderName: 'Alice',
				timestamp: 1000,
				origin
			} as TypedP2PMessage,
			alice.deviceId
		);
		await settle();
		expect(messages.getMessage(ROOM, 'c2')?.content).toBe('changed');
		expect(messages.getMessage(ROOM, 'c2')?.origin).toBeUndefined();
	});
});
