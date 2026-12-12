/**
 * Room message persistence (PROTOCOL.md §4).
 *
 * IndexedDB `mindline-messages`: per room, an AES-256-GCM blob of the
 * message page under k_storage, nonce random, AAD lp(roomId, 'storage',
 * pageIndex). Multi-tab safe: saving merges with whatever another tab
 * wrote, with the in-memory list taking precedence so edits and
 * soft-deletes are never resurrected by a stale copy.
 *
 * Legacy plaintext localStorage (`chatHistory_{roomId}`, the v2 shape and
 * the older Rust RoomMessageState shape) is migrated then deleted on
 * first load. Rooms whose keys were never persisted cannot be encrypted;
 * the start-up sweep deletes their plaintext instead of leaving it
 * readable on disk.
 *
 * Disappearing messages (§4): every load and save drops expired messages
 * and deletes their media. The save must filter too, or merging with the
 * page on disk would bring back what the caller already dropped.
 */

import { lp } from '$lib/crypto/lp';
import { loadRoomKeys } from '$lib/crypto/keystore';
import type { RoomKeys } from '$lib/crypto/keys';
import type { Message } from '$lib/types/message';
import { deleteBlob } from '$lib/media/blob-store';
import { isExpired, trimKeepingTimer, withoutExpired } from '$lib/disappearing';

const DB_NAME = 'mindline-messages';
const DB_VERSION = 1;
const STORE = 'pages';
const PAGE_INDEX = '0';
const LEGACY_PREFIX = 'chatHistory_';
const MAX_STORED_MESSAGES = 500;

interface StoredPage {
	nonce: ArrayBuffer;
	data: ArrayBuffer; // AES-GCM ciphertext of { version: 3, room_id, messages }
}

interface StoredHistory {
	version?: number;
	room_id: string;
	messages: Message[];
}

// Subkeys are non-extractable CryptoKeys loaded from the keystore; the
// cache avoids an IDB read per save. Only successful loads are cached so
// a knocking session picks keys up once they are persisted.
const keyCache = new Map<string, RoomKeys>();

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, DB_VERSION);
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(STORE)) {
				request.result.createObjectStore(STORE);
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function withStore<T>(
	mode: IDBTransactionMode,
	fn: (s: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
	const db = await openDb();
	try {
		return await new Promise<T>((resolve, reject) => {
			const tx = db.transaction(STORE, mode);
			const request = fn(tx.objectStore(STORE));
			let result: T;
			request.onsuccess = () => {
				result = request.result;
			};
			request.onerror = () => reject(request.error);
			// Resolve only on durable commit: a write acknowledged at request
			// level can still abort at commit, and migrate-then-delete must
			// not drop the plaintext before the ciphertext is committed.
			tx.oncomplete = () => resolve(result);
			tx.onabort = () => reject(tx.error ?? request.error);
			tx.onerror = () => reject(tx.error ?? request.error);
		});
	} finally {
		db.close();
	}
}

// Per-room serialization: storage ops apply strictly in call order, so a
// stale fire-and-forget save can never overwrite a newer write, and an
// in-flight save can never resurrect a page that a later clear (burn)
// deleted.
const opQueues = new Map<string, Promise<unknown>>();
interface SaveBatch {
	latest: Map<string, Message>;
	supersededMedia: Set<Message>;
	done: Promise<void>;
}
const queuedSaves = new Map<string, SaveBatch>();

function serialize<T>(roomId: string, op: () => Promise<T>): Promise<T> {
	// Any intervening operation (including a load or clear) is a barrier.
	queuedSaves.delete(roomId);
	const prev = opQueues.get(roomId) ?? Promise.resolve();
	const next = prev.then(op, op);
	opQueues.set(
		roomId,
		next.catch(() => undefined)
	);
	return next;
}

async function roomKeysFor(roomId: string): Promise<RoomKeys | null> {
	const cached = keyCache.get(roomId);
	if (cached) return cached;
	try {
		const keys = await loadRoomKeys(roomId);
		if (keys) keyCache.set(roomId, keys);
		return keys;
	} catch {
		return null;
	}
}

async function readPage(keys: RoomKeys, roomId: string): Promise<Message[]> {
	let record: StoredPage | undefined;
	try {
		record = await withStore<StoredPage | undefined>('readonly', (s) => s.get(roomId));
	} catch {
		return [];
	}
	if (!record) return [];
	try {
		const plaintext = await crypto.subtle.decrypt(
			{
				name: 'AES-GCM',
				iv: record.nonce,
				additionalData: lp(roomId, 'storage', PAGE_INDEX)
			},
			keys.storage,
			record.data
		);
		const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as StoredHistory;
		return Array.isArray(parsed.messages) ? parsed.messages : [];
	} catch {
		// Wrong slot, tampered, or foreign key: fail closed, treat as absent.
		console.warn(`[storage] history page failed authentication for ${roomId}`);
		return [];
	}
}

async function writePage(keys: RoomKeys, roomId: string, messages: Message[]): Promise<void> {
	if (messages.length === 0) {
		await withStore('readwrite', (s) => s.delete(roomId));
		return;
	}
	const payload: StoredHistory = { version: 3, room_id: roomId, messages };
	const nonce = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv: nonce, additionalData: lp(roomId, 'storage', PAGE_INDEX) },
		keys.storage,
		new TextEncoder().encode(JSON.stringify(payload))
	);
	const record: StoredPage = { nonce: nonce.slice().buffer as ArrayBuffer, data: ciphertext };
	await withStore('readwrite', (s) => s.put(record, roomId));
}

/** Delete the stored media of expired messages; best-effort, like the page write. */
async function deleteExpiredMedia(roomId: string, expired: Message[]): Promise<void> {
	const transfers = new Set(
		expired.flatMap((m) => (m.attachment ? [m.attachment.transferId] : []))
	);
	for (const transferId of transfers) {
		try {
			await deleteBlob(roomId, transferId);
		} catch {
			console.warn(`[storage] could not delete expired media in ${roomId}`);
		}
	}
}

/** Primary wins on id conflict; secondary fills the gaps. */
function merge(primary: Message[], secondary: Message[]): Message[] {
	const byId = new Map<string, Message>();
	for (const msg of primary) byId.set(msg.id, msg);
	for (const msg of secondary) if (!byId.has(msg.id)) byId.set(msg.id, msg);
	return [...byId.values()];
}

function readLegacyPlaintext(roomId: string): Message[] {
	let raw: string | null;
	try {
		raw = localStorage.getItem(`${LEGACY_PREFIX}${roomId}`);
	} catch {
		return [];
	}
	if (!raw) return [];
	try {
		const data = JSON.parse(raw) as StoredHistory;
		return Array.isArray(data.messages) ? data.messages : [];
	} catch {
		removeLegacyPlaintext(roomId);
		return [];
	}
}

function removeLegacyPlaintext(roomId: string): void {
	try {
		localStorage.removeItem(`${LEGACY_PREFIX}${roomId}`);
	} catch {
		/* ignore */
	}
}

export function loadRoomMessages(roomId: string): Promise<Message[]> {
	return serialize(roomId, async () => {
		const keys = await roomKeysFor(roomId);
		if (!keys) return [];

		let stored = await readPage(keys, roomId);
		const legacy = readLegacyPlaintext(roomId);
		if (legacy.length > 0) {
			// The encrypted copy is newer when both exist; migrate-then-delete
			// (§4). On a failed write the plaintext is kept and migration
			// retries on the next load.
			stored = merge(stored, legacy)
				.sort((a, b) => a.timestamp - b.timestamp)
				.slice(-MAX_STORED_MESSAGES);
			try {
				await writePage(keys, roomId, stored);
				removeLegacyPlaintext(roomId);
			} catch {
				console.warn(`[storage] history migration failed for ${roomId}; will retry`);
			}
		}
		const { kept, expired } = withoutExpired(stored);
		if (expired.length > 0) {
			try {
				await writePage(keys, roomId, kept);
			} catch {
				/* retried on the next load or save */
			}
			await deleteExpiredMedia(roomId, expired);
		}
		return [...kept].sort((a, b) => a.timestamp - b.timestamp);
	});
}

export function saveRoomMessages(roomId: string, inMemory: Message[]): Promise<void> {
	let batch = queuedSaves.get(roomId);
	if (!batch) {
		const latest = new Map<string, Message>();
		const supersededMedia = new Set<Message>();
		const done = serialize(roomId, () => {
			// A barrier may already have queued a different batch behind us.
			if (queuedSaves.get(roomId) === batch) queuedSaves.delete(roomId);
			return writeBatch(roomId, latest, supersededMedia);
		});
		batch = { latest, supersededMedia, done };
		queuedSaves.set(roomId, batch);
	}
	for (const msg of inMemory) {
		const previous = batch.latest.get(msg.id);
		if (previous?.attachment && previous !== msg) batch.supersededMedia.add(previous);
		batch.latest.set(msg.id, msg);
	}
	return batch.done;
}

async function writeBatch(
	roomId: string,
	latest: Map<string, Message>,
	supersededMedia: Set<Message>
): Promise<void> {
	const keys = await roomKeysFor(roomId);
	if (!keys) return; // no k_storage: nothing is ever persisted in plaintext

	const existing = await readPage(keys, roomId);
	const all = merge([...latest.values()], existing).sort((a, b) => a.timestamp - b.timestamp);
	const now = Date.now();
	const { kept, expired } = withoutExpired(all, now);
	// A newer snapshot can replace an expired attachment before this
	// batch starts. Its blob still needs the ordinary expiry sweep.
	for (const msg of existing) {
		if (msg.attachment && latest.has(msg.id)) supersededMedia.add(msg);
	}
	if (supersededMedia.size) {
		const timers = all.filter((m) => m.timer !== undefined);
		for (const msg of supersededMedia) {
			if (isExpired(msg, now, timers)) expired.push(msg);
		}
	}
	try {
		await writePage(keys, roomId, trimKeepingTimer(kept, MAX_STORED_MESSAGES));
	} catch {
		/* quota exceeded: history persistence is best-effort */
	}
	await deleteExpiredMedia(roomId, expired);
}

export function clearRoomMessages(roomId: string): Promise<void> {
	return serialize(roomId, async () => {
		keyCache.delete(roomId);
		// Failures propagate: burn must be able to report an incomplete
		// deletion instead of claiming success.
		await withStore('readwrite', (s) => s.delete(roomId));
		removeLegacyPlaintext(roomId);
	});
}

/**
 * Start-up sweep: encrypt any remaining legacy plaintext history, or
 * delete it when the room's keys were never persisted on this device
 * (without k_storage it cannot be encrypted; peers re-serve history on
 * the next keyed visit).
 */
export async function migrateLegacyPlaintext(): Promise<void> {
	const legacyKeys: string[] = [];
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (key?.startsWith(LEGACY_PREFIX)) legacyKeys.push(key);
		}
	} catch {
		return;
	}
	for (const storageKey of legacyKeys) {
		const roomId = storageKey.slice(LEGACY_PREFIX.length);
		const keys = await roomKeysFor(roomId);
		if (keys) {
			await loadRoomMessages(roomId); // load migrates-then-deletes
		} else {
			try {
				localStorage.removeItem(storageKey);
			} catch {
				/* ignore */
			}
		}
	}
}
