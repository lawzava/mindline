/**
 * Sync pagination (PROTOCOL.md §3.5): pages of ≤40 messages and ≤32 KB
 * serialized plaintext, so a wire envelope stays far below DataChannel
 * message-size floors even for thumbnail-heavy history. Sync never
 * relays. Kept store-free so it is testable outside SvelteKit.
 */

import type { Message } from '$lib/types/message';
import { toB64url } from '$lib/crypto/b64';
import { withoutExpired } from '$lib/disappearing';
import type { SyncRequestMessage } from './types';

const MAX_COUNT = 40;
const MAX_BYTES = 32 * 1024;
const MAX_DIGESTS = 512; // 23 KiB of base64url strings, including JSON delimiters
const encoder = new TextEncoder();

// Fixed tuples, not object insertion order. An author's own sender_id is
// a local UUID; peers store the verified device ID instead. original_content
// is the previous text seen locally, not part of the current edit.
async function stateDigest(m: Message): Promise<string> {
	const a = m.attachment;
	const state = [
		m.room_id,
		m.id,
		m.sender_device ?? m.sender_id,
		m.sender_device,
		m.sender_name,
		m.message_type,
		m.content,
		m.timestamp,
		m.edited,
		m.edit_timestamp,
		m.reply_to,
		m.mentions,
		Object.keys(m.reactions)
			.sort()
			.map((key) => {
				const { count, users } = m.reactions[key];
				return [key, count, [...users].sort()];
			}),
		m.ttl,
		m.timer,
		m.origin && [m.origin.sig, m.origin.spki],
		a && [
			a.transferId,
			a.kind,
			a.name,
			a.mime,
			a.size,
			a.thumb,
			a.thumbMime,
			a.duration,
			a.waveform
		]
	];
	const bytes = encoder.encode(JSON.stringify(state));
	return toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

async function digests(items: Message[]): Promise<string[] | undefined> {
	if (items.length === 0 || items.length > MAX_DIGESTS) return;
	try {
		return await Promise.all(items.map(stateDigest));
	} catch {
		// A partial comparison is not safe. Use the pre-summary protocol.
		return;
	}
}

export async function buildSyncRequest(
	roomId: string,
	requesterId: string,
	history: Message[]
): Promise<SyncRequestMessage> {
	const { kept } = withoutExpired(history);
	const hashes = await digests(kept);
	const live = withoutExpired(kept).kept;
	const request: SyncRequestMessage = {
		type: 'sync-request',
		roomId,
		requesterId,
		lastSync: live.reduce((latest, m) => Math.max(latest, m.timestamp), 0),
		messageCount: live.length
	};
	if (hashes && live.length === hashes.length) request.summary = { version: 1, digests: hashes };
	return request;
}

// Only a complete, bounded list of canonical SHA-256 values can suppress
// bodies. Counts and timestamps alone never prove equality.
export async function missingSyncMessages(
	request: SyncRequestMessage,
	items: Message[]
): Promise<Message[]> {
	const summary = request.summary;
	if (summary?.version !== 1) return items;
	const remote = summary.digests;
	if (
		!Array.isArray(remote) ||
		!remote.length ||
		remote.length > MAX_DIGESTS ||
		remote.length !== request.messageCount ||
		!remote.every((s) => typeof s === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(s))
	)
		return items;
	const known = new Set(remote);
	if (known.size !== remote.length) return items;
	const local = await digests(items);
	return local ? items.filter((_, i) => !known.has(local[i])) : items;
}

export function paginateSyncMessages(roomMessages: Message[]): Message[][] {
	const pages: Message[][] = [];
	let page: Message[] = [];
	let bytes = 0;
	for (const msg of roomMessages) {
		const size = encoder.encode(JSON.stringify(msg)).length;
		if (size > MAX_BYTES) {
			// A single oversized item would blow past DataChannel floors
			// after envelope overhead; it stays local and live-only (§3.5).
			console.warn('[P2P Sync] excluding oversized history item from sync:', msg.id);
			continue;
		}
		if (page.length > 0 && (page.length >= MAX_COUNT || bytes + size > MAX_BYTES)) {
			pages.push(page);
			page = [];
			bytes = 0;
		}
		page.push(msg);
		bytes += size;
	}
	if (page.length > 0) pages.push(page);
	return pages;
}
