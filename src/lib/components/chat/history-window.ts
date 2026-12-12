import type { Message } from '$lib/types/message';

export type HistoryPin = Pick<Message, 'id' | 'timestamp'>;
export const pageSize = 50;

export function historyStart(messages: HistoryPin[], pinned: HistoryPin | null): number {
	const recent = Math.max(0, messages.length - pageSize);
	if (!pinned) return recent;
	let index = messages.findIndex((message) => message.id === pinned.id);
	// Expiry can remove the boundary. Keep timestamp ties: arrival order need
	// not match the lexical order of message IDs.
	if (index < 0) index = messages.findIndex((message) => message.timestamp >= pinned.timestamp);
	return index < 0 ? recent : Math.min(index, recent);
}

export function historyPin(message: HistoryPin | undefined): HistoryPin | null {
	return message ? { id: message.id, timestamp: message.timestamp } : null;
}
