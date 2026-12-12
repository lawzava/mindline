import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
	clearRoomMessages,
	loadRoomMessages,
	migrateLegacyPlaintext,
	saveRoomMessages
} from '$lib/storage/messages';
import {
	createRoomKey,
	deriveRoomKeys,
	importRoomKeyMaterial,
	type RoomKeys
} from '$lib/crypto/keys';
import { saveRoomKeys } from '$lib/crypto/keystore';
import { getBlob, putBlob } from '$lib/media/blob-store';
import { lp } from '$lib/crypto/lp';
import type { Message } from '$lib/types/message';

function makeMessage(overrides: Partial<Message> = {}): Message {
	return {
		id: crypto.randomUUID(),
		sender_id: 'alice',
		sender_name: 'Alice',
		message_type: 'Text',
		content: 'hello',
		timestamp: Date.now(),
		room_id: 'room-1',
		status: 'sent',
		edited: false,
		edit_timestamp: null,
		original_content: null,
		reply_to: null,
		reactions: {},
		mentions: [],
		local_timestamp: Date.now(),
		delivery_attempts: 0,
		size_bytes: 5,
		...overrides
	};
}

class MemoryStorage implements Storage {
	private map = new Map<string, string>();
	get length() {
		return this.map.size;
	}
	clear() {
		this.map.clear();
	}
	getItem(k: string) {
		return this.map.get(k) ?? null;
	}
	key(i: number) {
		return [...this.map.keys()][i] ?? null;
	}
	removeItem(k: string) {
		this.map.delete(k);
	}
	setItem(k: string, v: string) {
		this.map.set(k, v);
	}
}

async function seedKeys(roomId: string): Promise<RoomKeys> {
	const keys = await deriveRoomKeys(await importRoomKeyMaterial(createRoomKey()));
	await saveRoomKeys(roomId, keys);
	return keys;
}

// The storage module caches keys per room; unique ids isolate tests from
// the cache across the fresh-IDB resets below.
function uniqueRoom(): string {
	return `room-${crypto.randomUUID()}`;
}

interface RawPage {
	nonce: ArrayBuffer;
	data: ArrayBuffer;
}

/** Raw IDB read of the stored page record, bypassing the module. */
function rawPage(roomId: string): Promise<RawPage | undefined> {
	return new Promise((resolve, reject) => {
		const open = indexedDB.open('mindline-messages');
		open.onsuccess = () => {
			const db = open.result;
			if (!db.objectStoreNames.contains('pages')) {
				db.close();
				resolve(undefined);
				return;
			}
			const get = db.transaction('pages').objectStore('pages').get(roomId) as IDBRequest<
				RawPage | undefined
			>;
			get.onsuccess = () => {
				db.close();
				resolve(get.result);
			};
			get.onerror = () => {
				db.close();
				reject(get.error);
			};
		};
		open.onerror = () => reject(open.error);
	});
}

function putRawPage(roomId: string, record: RawPage): Promise<void> {
	return new Promise((resolve, reject) => {
		const open = indexedDB.open('mindline-messages');
		open.onsuccess = () => {
			const db = open.result;
			const put = db.transaction('pages', 'readwrite').objectStore('pages').put(record, roomId);
			put.onsuccess = () => {
				db.close();
				resolve();
			};
			put.onerror = () => {
				db.close();
				reject(put.error);
			};
		};
		open.onerror = () => reject(open.error);
	});
}

beforeEach(() => {
	indexedDB = new IDBFactory();
	globalThis.localStorage = new MemoryStorage();
});

describe('encrypted message storage', () => {
	test('40 adjacent saves commit once, preserving disk, distinct IDs and last update', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const disk = makeMessage({ room_id: roomId });
		await saveRoomMessages(roomId, [disk]);
		let committed = false;
		const original = IDBObjectStore.prototype.put;
		const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
			this: IDBObjectStore,
			value,
			key
		) {
			this.transaction.addEventListener('complete', () => {
				committed = true;
			});
			return original.call(this, value, key);
		});
		try {
			const saves = Array.from({ length: 40 }, (_, i) =>
				saveRoomMessages(roomId, [
					makeMessage({ room_id: roomId, id: `m${i}` }),
					makeMessage({ room_id: roomId, id: 'common', content: String(i) })
				])
			);
			await Promise.race(saves);
			expect(committed).toBe(true);
			await Promise.all(saves);
			expect(put).toHaveBeenCalledTimes(1);
			const loaded = await loadRoomMessages(roomId);
			expect(loaded).toHaveLength(42);
			expect(loaded).toContainEqual(disk);
			expect(loaded.find((m) => m.id === 'common')?.content).toBe('39');
		} finally {
			put.mockRestore();
		}
	});

	test('load and clear each close the queued batch', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const first = makeMessage({ room_id: roomId });
		const last = makeMessage({ room_id: roomId });
		const before = saveRoomMessages(roomId, [first]);
		const observed = loadRoomMessages(roomId);
		const middle = saveRoomMessages(roomId, [{ ...first, content: 'later' }]);
		const clear = clearRoomMessages(roomId);
		const after = saveRoomMessages(roomId, [last]);
		await Promise.all([before, middle, clear, after]);
		expect(await observed).toEqual([first]);
		expect(await loadRoomMessages(roomId)).toEqual([last]);
	});

	test('writes arriving during a commit form a second batch that reads that commit', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const first = makeMessage({ room_id: roomId, timestamp: 1 });
		const later = [
			makeMessage({ room_id: roomId, timestamp: 2 }),
			makeMessage({ room_id: roomId, timestamp: 3 })
		];
		const queued: Promise<void>[] = [];
		const original = IDBObjectStore.prototype.put;
		const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
			this: IDBObjectStore,
			value,
			key
		) {
			for (const msg of later) queued.push(saveRoomMessages(roomId, [msg]));
			return original.call(this, value, key);
		});
		try {
			await saveRoomMessages(roomId, [first]);
			await Promise.all(queued);
			expect(put).toHaveBeenCalledTimes(2);
			expect(await loadRoomMessages(roomId)).toEqual([first, ...later]);
		} finally {
			put.mockRestore();
		}
	});

	test('even a superseded expired attachment is removed before saves settle', async () => {
		const roomId = uniqueRoom();
		const keys = await seedKeys(roomId);
		await putBlob(keys, roomId, 'gone', new Uint8Array([1]), 'image/png');
		const expired = makeMessage({
			room_id: roomId,
			timestamp: 1,
			ttl: 30000,
			attachment: {
				transferId: 'gone',
				kind: 'image',
				name: 'file',
				mime: 'image/png',
				size: 1,
				state: 'ready'
			}
		});
		const newer = makeMessage({ room_id: roomId, id: expired.id });
		const first = saveRoomMessages(roomId, [expired]);
		const second = saveRoomMessages(roomId, [newer]);
		await first;
		expect(await getBlob(keys, roomId, 'gone')).toBeNull();
		await second;
		expect(await loadRoomMessages(roomId)).toEqual([newer]);
	});

	test('round-trips messages sorted by timestamp', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const m1 = makeMessage({ timestamp: 200, room_id: roomId });
		const m2 = makeMessage({ timestamp: 100, room_id: roomId });
		await saveRoomMessages(roomId, [m1, m2]);
		const loaded = await loadRoomMessages(roomId);
		expect(loaded.map((m) => m.id)).toEqual([m2.id, m1.id]);
	});

	test('returns empty for unknown room', async () => {
		expect(await loadRoomMessages(uniqueRoom())).toEqual([]);
	});

	test('persists nothing without room keys (no plaintext fallback)', async () => {
		const roomId = uniqueRoom();
		await saveRoomMessages(roomId, [makeMessage({ room_id: roomId })]);
		expect(await rawPage(roomId)).toBeUndefined();
		expect(localStorage.getItem(`chatHistory_${roomId}`)).toBeNull();
	});

	test('stored record is ciphertext: content never appears in IDB or localStorage', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const secret = 'the-launch-code-is-7777';
		await saveRoomMessages(roomId, [makeMessage({ content: secret, room_id: roomId })]);
		const record = await rawPage(roomId);
		expect(record).toBeDefined();
		const rawBytes = new TextDecoder('utf-8', { fatal: false }).decode(record!.data);
		expect(rawBytes).not.toContain(secret);
		expect(localStorage.getItem(`chatHistory_${roomId}`)).toBeNull();
	});

	test('AAD binds the page to its room: relocated ciphertext fails closed', async () => {
		const roomA = uniqueRoom();
		const roomB = uniqueRoom();
		const keys = await seedKeys(roomA);
		await saveRoomKeys(roomB, keys); // same key material, different room slot
		await saveRoomMessages(roomA, [makeMessage({ room_id: roomA })]);
		const record = await rawPage(roomA);
		await putRawPage(roomB, record!);
		expect(await loadRoomMessages(roomB)).toEqual([]);
	});

	test('merge-on-save: messages from another tab survive', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const mine = makeMessage({ id: 'mine', timestamp: 100, room_id: roomId });
		const theirs = makeMessage({ id: 'theirs', timestamp: 50, room_id: roomId });
		await saveRoomMessages(roomId, [theirs]); // "other tab" wrote first
		await saveRoomMessages(roomId, [mine]); // this tab saves without theirs in memory
		const loaded = await loadRoomMessages(roomId);
		expect(loaded.map((m) => m.id)).toEqual(['theirs', 'mine']);
	});

	test('merge-on-save: in-memory edits and deletes take precedence', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const original = makeMessage({ id: 'm1', content: 'original', room_id: roomId });
		await saveRoomMessages(roomId, [original]);
		const deleted = {
			...original,
			content: '[Message deleted]',
			message_type: 'Deleted' as const
		};
		await saveRoomMessages(roomId, [deleted]);
		const loaded = await loadRoomMessages(roomId);
		expect(loaded).toHaveLength(1);
		expect(loaded[0].message_type).toBe('Deleted');
	});

	test('caps stored history at 500 messages, dropping oldest', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const many = Array.from({ length: 520 }, (_, i) =>
			makeMessage({ id: `m${i}`, timestamp: i, room_id: roomId })
		);
		await saveRoomMessages(roomId, many);
		const loaded = await loadRoomMessages(roomId);
		expect(loaded).toHaveLength(500);
		expect(loaded[0].id).toBe('m20');
	});

	test('clearRoomMessages removes the page and any legacy plaintext', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		await saveRoomMessages(roomId, [makeMessage({ room_id: roomId })]);
		localStorage.setItem(`chatHistory_${roomId}`, '{"messages":[]}');
		await clearRoomMessages(roomId);
		expect(await rawPage(roomId)).toBeUndefined();
		expect(localStorage.getItem(`chatHistory_${roomId}`)).toBeNull();
	});

	test('an in-flight save cannot resurrect a page deleted by clearRoomMessages', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		// Fire-and-forget save still in flight when the burn starts: the
		// burn must win, whatever the interleaving.
		const savePromise = saveRoomMessages(roomId, [makeMessage({ room_id: roomId })]);
		const clearPromise = clearRoomMessages(roomId);
		await Promise.all([savePromise, clearPromise]);
		expect(await rawPage(roomId)).toBeUndefined();
	});

	test('concurrent saves apply in call order: the newest snapshot wins', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const original = makeMessage({ id: 'm1', content: 'original', room_id: roomId });
		const deleted = {
			...original,
			content: '[Message deleted]',
			message_type: 'Deleted' as const
		};
		const p1 = saveRoomMessages(roomId, [original]);
		const p2 = saveRoomMessages(roomId, [deleted]);
		await Promise.all([p1, p2]);
		const loaded = await loadRoomMessages(roomId);
		expect(loaded).toHaveLength(1);
		expect(loaded[0].message_type).toBe('Deleted');
	});

	test('a late empty save after clearRoomMessages does not resurrect the page', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		await saveRoomMessages(roomId, [makeMessage({ room_id: roomId })]);
		await clearRoomMessages(roomId);
		await seedKeys(roomId); // burn drops the key cache; a late save reloads keys
		await saveRoomMessages(roomId, []); // fire-and-forget save racing the burn
		expect(await rawPage(roomId)).toBeUndefined();
	});
});

describe('plaintext migration', () => {
	test('load migrates v2 plaintext then deletes it', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const legacy = makeMessage({ id: 'legacy-1', room_id: roomId });
		localStorage.setItem(
			`chatHistory_${roomId}`,
			JSON.stringify({ version: 2, room_id: roomId, messages: [legacy] })
		);
		const loaded = await loadRoomMessages(roomId);
		expect(loaded.map((m) => m.id)).toEqual(['legacy-1']);
		expect(localStorage.getItem(`chatHistory_${roomId}`)).toBeNull();
		// second load reads the encrypted copy
		expect((await loadRoomMessages(roomId)).map((m) => m.id)).toEqual(['legacy-1']);
	});

	test('reads legacy Rust RoomMessageState shape during migration', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const legacy = {
			room_id: roomId,
			messages: [makeMessage({ id: 'rust-1', room_id: roomId })],
			message_ids: ['rust-1'],
			last_sync: 0,
			unread_count: 0,
			total_messages: 1
		};
		localStorage.setItem(`chatHistory_${roomId}`, JSON.stringify(legacy));
		expect((await loadRoomMessages(roomId)).map((m) => m.id)).toEqual(['rust-1']);
		expect(localStorage.getItem(`chatHistory_${roomId}`)).toBeNull();
	});

	test('encrypted copy wins over stale plaintext for the same message id', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const current = makeMessage({ id: 'm1', content: 'edited', room_id: roomId });
		await saveRoomMessages(roomId, [current]);
		localStorage.setItem(
			`chatHistory_${roomId}`,
			JSON.stringify({
				version: 2,
				room_id: roomId,
				messages: [{ ...current, content: 'stale original' }]
			})
		);
		const loaded = await loadRoomMessages(roomId);
		expect(loaded).toHaveLength(1);
		expect(loaded[0].content).toBe('edited');
	});

	test('corrupted plaintext is deleted, not thrown on', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		localStorage.setItem(`chatHistory_${roomId}`, '{not json');
		expect(await loadRoomMessages(roomId)).toEqual([]);
		expect(localStorage.getItem(`chatHistory_${roomId}`)).toBeNull();
	});

	test('sweep migrates rooms with keys and deletes plaintext for rooms without', async () => {
		const keyedRoom = uniqueRoom();
		const keylessRoom = uniqueRoom();
		await seedKeys(keyedRoom);
		localStorage.setItem(
			`chatHistory_${keyedRoom}`,
			JSON.stringify({
				version: 2,
				room_id: keyedRoom,
				messages: [makeMessage({ id: 'k1', room_id: keyedRoom })]
			})
		);
		localStorage.setItem(
			`chatHistory_${keylessRoom}`,
			JSON.stringify({
				version: 2,
				room_id: keylessRoom,
				messages: [makeMessage({ id: 'k2', room_id: keylessRoom })]
			})
		);
		await migrateLegacyPlaintext();
		expect(localStorage.getItem(`chatHistory_${keyedRoom}`)).toBeNull();
		expect(localStorage.getItem(`chatHistory_${keylessRoom}`)).toBeNull();
		expect((await loadRoomMessages(keyedRoom)).map((m) => m.id)).toEqual(['k1']);
	});

	test('sweep leaves unrelated localStorage keys alone', async () => {
		localStorage.setItem('mindline_currentRoomId', 'room-x');
		localStorage.setItem('theme', 'dark');
		await migrateLegacyPlaintext();
		expect(localStorage.getItem('mindline_currentRoomId')).toBe('room-x');
		expect(localStorage.getItem('theme')).toBe('dark');
	});
});

describe('disappearing messages at rest', () => {
	const HOUR = 3_600_000;

	test('a save never writes an expired message, even one only on disk', async () => {
		const roomId = uniqueRoom();
		await seedKeys(roomId);
		const soon = makeMessage({ room_id: roomId, timestamp: Date.now() - HOUR + 50, ttl: HOUR });
		const keep = makeMessage({ room_id: roomId });
		await saveRoomMessages(roomId, [soon, keep]);
		await new Promise((r) => setTimeout(r, 80));
		// The caller no longer holds the expired message; the disk copy must
		// not be merged back in.
		await saveRoomMessages(roomId, [keep]);
		expect((await loadRoomMessages(roomId)).map((m) => m.id)).toEqual([keep.id]);
	});

	test('a load drops expired messages from disk and deletes their media', async () => {
		const roomId = uniqueRoom();
		const keys = await seedKeys(roomId);
		await putBlob(keys, roomId, 't-gone', new Uint8Array([1, 2, 3]), 'image/png');
		await putBlob(keys, roomId, 't-kept', new Uint8Array([4]), 'image/png');
		const media = (transferId: string, extra: Partial<Message>) =>
			makeMessage({
				room_id: roomId,
				message_type: 'Media',
				attachment: {
					transferId,
					kind: 'image',
					name: 'a.png',
					mime: 'image/png',
					size: 3,
					state: 'ready'
				},
				...extra
			});
		const gone = media('t-gone', { timestamp: Date.now() - HOUR + 50, ttl: HOUR });
		const kept = media('t-kept', {});
		await saveRoomMessages(roomId, [gone, kept]);
		await new Promise((r) => setTimeout(r, 80));
		expect((await loadRoomMessages(roomId)).map((m) => m.id)).toEqual([kept.id]);
		expect(await getBlob(keys, roomId, 't-gone')).toBeNull();
		expect(await getBlob(keys, roomId, 't-kept')).not.toBeNull();
		// The page itself was rewritten without it, not just filtered on read.
		const record = await rawPage(roomId);
		const plain = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: record!.nonce, additionalData: lp(roomId, 'storage', '0') },
			keys.storage,
			record!.data
		);
		expect(new TextDecoder().decode(plain)).not.toContain(gone.id);
	});
});
