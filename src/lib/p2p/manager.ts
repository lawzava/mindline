/**
 * P2P Manager
 * High-level API for P2P lifecycle orchestration
 */

import { JoinRejectedError, P2PConnection } from './connection';
import { CryptoSession } from './crypto-session';
import { ROTATION, rotationDue, shouldMint } from './rekey-policy';
import { RekeyScheduler } from './rekey-scheduler';
import { parseKeyFragment } from '$lib/crypto/keys';
import { takeRoomKey } from '$lib/crypto/handoff';
import { getNetworkInfo } from './config';
import {
	routeP2PMessage,
	setMediaControlFn,
	setSelfDeviceFn,
	setSendToPeerFn,
	emitToast
} from './handlers';
import { MediaTransferEngine, type MediaKind, type MediaOffer } from '$lib/media/transfer';
import { saveRoomMessages } from '$lib/storage/messages';
import { isExpired, roomTimer } from '$lib/disappearing';
import { deleteBlob } from '$lib/media/blob-store';
import type { Message, MessageOrigin } from '$lib/types/message';
import {
	connection,
	user,
	drafts,
	currentRoomId,
	messages,
	delivery,
	transfers,
	mediaConsent
} from '$lib/stores';
import type {
	P2PConfig,
	TypedP2PMessage,
	ChatMessage,
	TypingMessage,
	EditMessage,
	DeleteMessage,
	ReactionMessage,
	UserConnectedMessage,
	PeerTransport
} from './types';
import { buildSyncRequest } from './sync';
import { admission, AdmissionController, resetAdmission } from './admission';
import { get } from 'svelte/store';

/** Thrown when the URL has no key fragment and no stored keys exist. */
export class NoRoomKeyError extends Error {
	constructor() {
		super('no room key: ask for the full invite link');
		this.name = 'NoRoomKeyError';
	}
}

// Module-level state
let p2pConnection: P2PConnection | null = null;
let cryptoSession: CryptoSession | null = null;
let mediaEngine: MediaTransferEngine | null = null;
let admissionCtl: AdmissionController | null = null;
let lifetime: AbortController | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let repairing = false;
let initializing = false;
let joinRejected = false;
let failedInit: { roomId: string; config?: Partial<P2PConfig> } | null = null;
let clearRepeat: ReturnType<typeof setTimeout> | null = null;
let draftTimer: ReturnType<typeof setTimeout> | null = null;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let repair: AbortController | null = null;
let pendingDraft: string | null = null;
let lastDraftAt = 0;

const MAX_RECONNECT_ATTEMPTS = 7;
const BASE_RECONNECT_DELAY = 1000;
const MAX_RECONNECT_DELAY = 30000;

// Lifecycle handler state
let visibilityHandler: (() => void) | null = null;
let networkHandler: (() => void) | null = null;
let pageLifecycleCleanup: (() => void) | null = null;
let lastHiddenTime: number = 0;
const STALE_CONNECTION_THRESHOLD = 30000; // 30 seconds - reconnect if hidden longer

// Generation ratchet triggers (PROTOCOL.md §1.4): join/leave events are
// debounced into one mint decision; the lowest-deviceId direct member
// mints, everyone else arms a fallback in case the designated minter is
// gone. Concurrent mints converge by (g, gid) regardless. The timer state
// machine lives in RekeyScheduler so its hygiene is testable; its deps
// read the module state at fire time, so teardown calls clearRekeyState().
let rekeyChannel: BroadcastChannel | null = null;
const REKEY_DEBOUNCE_MS = 2000;
const REKEY_FALLBACK_MS = 6000;
const rekeyScheduler = new RekeyScheduler(REKEY_DEBOUNCE_MS, REKEY_FALLBACK_MS);

// Periodic rotation (§1.4): joins and leaves are not the only reason to move
// on. An active generation is retired after a time window or a burst of
// messages, so a device compromise opens only recent captured traffic.
let generationStartedAt = Date.now();
let messagesInGeneration = 0;
let rotationTimer: ReturnType<typeof setInterval> | null = null;
const ROTATION_CHECK_MS = 5000;

function startRotation(maxAgeMs: number): void {
	stopRotation();
	generationStartedAt = Date.now();
	messagesInGeneration = 0;
	rotationTimer = setInterval(() => {
		if (!lifetime || !cryptoSession || !p2pConnection) return;
		if (memberPeers().filter((id) => p2pConnection!.getDirectPeers().includes(id)).length === 0) {
			return;
		}
		const due = rotationDue(
			{ startedAt: generationStartedAt, now: Date.now(), messages: messagesInGeneration },
			{ ...ROTATION, maxAgeMs }
		);
		if (due) scheduleRekey();
	}, ROTATION_CHECK_MS);
}

function stopRotation(): void {
	if (rotationTimer) clearInterval(rotationTimer);
	rotationTimer = null;
}

function scheduleRekey(): void {
	if (!lifetime || !cryptoSession || !p2pConnection) return;
	const { signal } = lifetime;
	rekeyScheduler.schedule({
		generation: () => cryptoSession?.generation ?? { g: -1, gid: '' },
		shouldMint: () =>
			!signal.aborted &&
			cryptoSession !== null &&
			p2pConnection !== null &&
			// Members only: a waiting device must not be the designated minter (§3.8).
			shouldMint(
				cryptoSession.deviceId,
				p2pConnection.getDirectPeers().filter((id) => admissionCtl?.isAdmitted(id) ?? true)
			),
		mint: () => {
			if (!signal.aborted) void mintAndBroadcast();
		}
	});
}

async function mintAndBroadcast(): Promise<void> {
	const session = cryptoSession;
	const conn = p2pConnection;
	if (!session || !conn) return;
	try {
		await conn.mintAndBroadcastGrant();
		console.log('[P2P Manager] Ratcheted to generation', session.generation.g);
	} catch (error) {
		console.error('[P2P Manager] Mint failed:', error);
	}
}

function clearRekeyState(): void {
	stopRotation();
	rekeyScheduler.clear();
	rekeyChannel?.close();
	rekeyChannel = null;
}

/**
 * Initialize P2P connection for a room
 */
export async function initializeP2P(roomId: string, config?: Partial<P2PConfig>): Promise<void> {
	console.log('[P2P Manager] Initializing P2P for room:', roomId);
	if (lifetime) disconnectP2P();
	failedInit = null;
	joinRejected = false;
	initializing = true;
	const startedOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
	lifetime = new AbortController();
	const { signal } = lifetime;
	try {
		await startSession(roomId, signal, config);
		if (!signal.aborted) initializing = false;
	} catch (error) {
		if (signal.aborted) return;
		const attemptedJoin = p2pConnection !== null;
		disconnectP2P();
		joinRejected = error instanceof JoinRejectedError;
		// The browser may have come online before this offline join settled.
		// Only retry after teardown, and never retry a server refusal automatically.
		if (attemptedJoin && !joinRejected && startedOffline && navigator.onLine) {
			return initializeP2P(roomId, config);
		}
		if (attemptedJoin) failedInit = { roomId, config };
		connection.setError(error instanceof Error ? error.message : 'Connection failed');
		throw error;
	}
}

async function startSession(roomId: string, signal: AbortSignal, config?: Partial<P2PConfig>) {
	// Get user info from store
	const userState = get(user);
	if (!userState.initialized || !userState.id) {
		throw new Error('User not initialized');
	}

	connection.setStatus('connecting');

	// Room crypto: fragment key from the URL, or previously stored keys.
	// From the address bar, or handed over in memory on a locked device.
	const fragmentKey =
		(typeof window !== 'undefined' ? parseKeyFragment(window.location.hash) : null) ??
		takeRoomKey(roomId);
	const session = await CryptoSession.create(roomId, fragmentKey);
	if (signal.aborted) return;
	if (!session) throw new NoRoomKeyError();
	cryptoSession = session;

	// Generation ratchet plumbing (§1.4): surface changes to the UI store,
	// notify sibling tabs, and pick up their changes.
	connection.setGeneration(cryptoSession.generation.g, cryptoSession.generation.gid);
	cryptoSession.onGenerationChange((g, gid) => {
		if (signal.aborted) return;
		connection.setGeneration(g, gid);
		generationStartedAt = Date.now();
		messagesInGeneration = 0;
		try {
			rekeyChannel?.postMessage({ roomId, g, gid });
		} catch {
			/* channel may be closed during teardown */
		}
	});
	if (typeof BroadcastChannel !== 'undefined') {
		rekeyChannel?.close();
		rekeyChannel = new BroadcastChannel('mindline_rekey');
		rekeyChannel.onmessage = (event: MessageEvent) => {
			const data = event.data as { roomId?: string } | undefined;
			if (!signal.aborted && data?.roomId === roomId) void session.refreshFromStore();
		};
	}

	// Create connection
	const conn = new P2PConnection(session, config, () => get(user).name);
	p2pConnection = conn;

	// Set up the sendToPeer function for handlers
	setSendToPeerFn((peer, message) => {
		if (message.type === 'sync-response' && !directMember(conn, peer)) return;
		return conn.sendToPeer(peer, message);
	});
	setSelfDeviceFn(() => cryptoSession?.deviceId ?? null);

	// Admission (PROTOCOL.md §3.8): who is let in. The connection gates every
	// outbound path on it; inbound bodies from waiting devices are dropped here.
	const ctl = new AdmissionController({
		signal,
		onMembershipChange: (selfIn, admitted) => {
			for (const id of connection.get().peers) {
				if (!selfIn || !admitted(id)) forgetPeer(id);
			}
		},
		roomId,
		deviceId: session.deviceId,
		sign: (fields) => session.rosterOp(fields),
		vouch: (fields) => session.voucher(fields),
		conn: p2pConnection,
		onAdmitted: (peerId, transport) => {
			if (!signal.aborted) welcomePeer(peerId, transport, roomId);
		},
		onSelfAdmitted: (by) =>
			setTimeout(() => {
				if (!signal.aborted) void requestSyncFrom(by, roomId);
			}, 300),
		// Not debounced: after a membership change the next generation must
		// postdate it on every member (§3.8); concurrent mints converge (§1.4).
		rekey: () => {
			if (!signal.aborted) void mintAndBroadcast();
		}
	});
	admissionCtl = ctl;
	await ctl.load();
	if (signal.aborted) return;
	p2pConnection.setAdmission(
		(id) => ctl.isAdmitted(id),
		(id, name) => ctl.renameWaitingPeer(id, name)
	);
	p2pConnection.setChains(() => ctl.chainsOn);
	startRotation(config?.rotationMaxAgeMs ?? ROTATION.maxAgeMs);

	// Set up handlers
	p2pConnection.onMessage((message, peerId) => {
		if (message.type === 'admission' || message.type === 'roster') {
			void ctl.handleMessage(message as unknown as Record<string, unknown>, peerId);
			return;
		}
		if (!ctl.isAdmitted(peerId)) return;
		if (message.type === 'chat') messagesInGeneration++;
		void routeP2PMessage(message, peerId);
	});

	p2pConnection.onPeerConnected((peerId, transport) => {
		console.log('[P2P Manager] Peer connected:', peerId, `(${transport})`);
		const name = session.peerName(peerId) ?? 'Someone';
		void ctl.onVerifiedPeer(peerId, name, transport).then((member) => {
			if (signal.aborted) return;
			if (!conn.getConnectedPeers().includes(peerId)) ctl.onPeerGone(peerId);
			else if (member) welcomePeer(peerId, transport, roomId);
		});
	});

	p2pConnection.onPeerDisconnected((peerId) => {
		console.log('[P2P Manager] Peer disconnected:', peerId);
		ctl.onPeerGone(peerId);
		// A device that was only waiting at the door never joined.
		if (!connection.get().peers.has(peerId)) return;

		// Get peer name before removing (for friendly notification)
		const peerName = connection.getPeerName(peerId);

		forgetPeer(peerId);
		if (!conn.isWebSocketConnected() && !conn.hasLivePeers()) connection.setStatus('disconnected');

		// Emit toast notification with name if available. A reconnect rebuilds
		// still-present peers via removePeerConnectionOnly (no disconnect fired),
		// so this only runs for peers who genuinely left — safe to always announce.
		const displayName = peerName || `Peer ${peerId.slice(0, 8)}...`;
		// Our own teardown closes every peer; that is not them leaving.
		if (!signal.aborted) emitToast('peer-left', `${displayName} left the room`);

		// §1.4 trigger (b): a member left — rotate the generation so a
		// departed device's retained keys stop reading future captures.
		scheduleRekey();
	});

	p2pConnection.onKnocking((clientId) => {
		console.warn('[P2P Manager] Peer without the room key knocked:', clientId);
	});

	// §1.4 trigger (a): a verified newcomer joined over direct — ratchet,
	// debounced, with minter selection. Relay-only joins never trigger
	// (grants cannot reach them; ratcheting would only strand them).
	p2pConnection.onNewcomer(() => scheduleRekey());

	// Media transfers (PROTOCOL.md §5)
	mediaEngine = new MediaTransferEngine({
		session,
		roomId,
		// Offers go out once the corresponding stored message is signed below.
		sendControl: (peerDeviceId, message) => {
			if (message.type !== 'media-offer') void conn.sendToPeer(peerDeviceId, message);
		},
		openChannel: (peerDeviceId, label) => conn.openMediaChannel(peerDeviceId, label),
		events: {
			onProgress: (progress) => {
				if (signal.aborted) return;
				transfers.setProgress(progress);
				if (progress.status === 'offered') {
					const pending = mediaEngine?.pendingConsent.get(progress.transferId);
					if (pending) mediaConsent.add(pending);
				}
				if (progress.status === 'done') {
					setTimeout(() => transfers.remove(progress.transferId), 1500);
				}
			},
			onReceived: (offer) => {
				if (signal.aborted) return;
				// Use the session room, not the offer's self-asserted roomId.
				const targetRoomId = roomId;
				const existing = messages.getMessage(targetRoomId, offer.messageId);
				// It disappeared while the bytes were still arriving (§4).
				if (!existing || isExpired(existing, Date.now(), messages.getRoomMessages(targetRoomId))) {
					void deleteBlob(targetRoomId, offer.transferId).catch(() => {});
					return;
				}
				if (existing.attachment) {
					messages.updateMessage(targetRoomId, offer.messageId, {
						attachment: { ...existing.attachment, state: 'ready' }
					});
					void saveRoomMessages(targetRoomId, messages.getRoomMessages(targetRoomId));
				}
			},
			onAborted: (transferId, reason) => {
				if (signal.aborted) return;
				transfers.remove(transferId);
				mediaConsent.remove(transferId);
				const roomMessages = messages.getRoomMessages(roomId);
				const target = roomMessages.find((m) => m.attachment?.transferId === transferId);
				if (target?.attachment) {
					messages.updateMessage(roomId, target.id, {
						attachment: { ...target.attachment, state: 'failed' }
					});
				}
				if (reason !== 'declined') emitToast('error', `Transfer failed: ${reason}`);
			}
		}
	});
	conn.onMediaChannel((peerDeviceId, transferId, channel) => {
		mediaEngine?.attachIncomingChannel(peerDeviceId, transferId, channel);
	});
	setMediaControlFn((message, peerId) => {
		void mediaEngine?.handleControl(message, peerId);
	});

	p2pConnection.onConnectionLost((reason) => {
		console.warn('[P2P Manager] Connection lost:', reason);

		// Don't trigger reconnection if we're intentionally disconnecting
		// This prevents infinite reconnection loops when switching rooms
		if (signal.aborted) {
			console.log('[P2P Manager] Ignoring connection loss during intentional disconnect');
			return;
		}

		// Healthy DataChannels keep chatting; only signaling needs repair.
		if (p2pConnection?.hasLivePeers()) {
			connection.setStatus('connected');
		} else {
			cancelDraft();
			connection.setStatus('disconnected');
		}
		startReconnection(conn);
	});

	// Connect
	await conn.connect();
	if (!signal.aborted && conn.isWebSocketConnected()) connection.setStatus('connected');
}

function forgetPeer(peerId: string) {
	if (connection.get().sync.syncingWithPeer === peerId) connection.endSync();
	connection.removePeer(peerId);
	drafts.clearDraft(peerId);
	delivery.handlePeerDisconnect(peerId);
}

/**
 * Disconnect from P2P network (sync version for compatibility)
 */
export function disconnectP2P(): void {
	console.log('[P2P Manager] Disconnecting (sync)');

	failedInit = null;
	initializing = false;
	lifetime?.abort();
	lifetime = null;
	cancelDraft();
	lastDraftAt = 0;
	signedSendTail = Promise.resolve();
	clearRekeyState();
	mediaEngine?.destroy();

	if (retryTimer) clearTimeout(retryTimer);
	retryTimer = null;
	repairing = false;
	joinRejected = false;

	if (p2pConnection) {
		p2pConnection.disconnect();
		p2pConnection = null;
	}
	cryptoSession = null;
	admissionCtl = null;
	resetAdmission();
	setSendToPeerFn(null);
	mediaEngine = null;
	setMediaControlFn(null);
	transfers.clear();
	mediaConsent.clear();

	connection.reset();
	drafts.clearAll();
	delivery.clear();
}

/**
 * Broadcast a message to all peers
 */
export function broadcastMessage(message: TypedP2PMessage): boolean {
	if (!p2pConnection) {
		console.warn('[P2P Manager] No P2P connection available for broadcasting');
		return false;
	}

	try {
		const deliveredCount = p2pConnection.broadcast(message);
		return deliveredCount > 0;
	} catch (error) {
		console.error('[P2P Manager] Error broadcasting message:', error);
		return false;
	}
}

/**
 * Broadcast a chat message
 */
// Signing is async; this chain keeps sends in the order the person made them.
let signedSendTail: Promise<void> = Promise.resolve();

/**
 * Sign the stored message as its author, keep the signature on it, then
 * hand the signature to send (PROTOCOL.md §3.5). A failed signature still
 * sends: live delivery is envelope-authenticated either way; only history
 * served later would show the copy as unverified.
 */
function signThenSend(
	roomId: string,
	messageId: string,
	send: (origin: MessageOrigin | undefined, stored: Message) => void
): Promise<void> {
	const session = cryptoSession;
	signedSendTail = signedSendTail.then(async () => {
		const stored = messages.getMessage(roomId, messageId);
		if (!stored || session !== cryptoSession) return;
		let origin: MessageOrigin | undefined;
		try {
			origin = await session?.signMessage(stored);
		} catch (error) {
			console.warn('[P2P Manager] could not sign message:', error);
		}
		if (session !== cryptoSession) return;
		if (origin) {
			messages.updateMessage(roomId, messageId, { origin });
			void saveRoomMessages(roomId, messages.getRoomMessages(roomId));
		}
		send(origin, stored);
	});
	return signedSendTail;
}

export function broadcastChat(content: string, messageId: string): void {
	cancelDraft();
	const userState = get(user);
	const roomId = get(currentRoomId);

	if (!p2pConnection || !userState.initialized || !roomId) {
		console.warn('[P2P Manager] Cannot broadcast chat: not ready');
		return;
	}

	// Members only: a waiting device receives nothing (§3.8)
	const connectedPeers = memberPeers();
	messagesInGeneration++;

	// Initialize delivery tracking for this message
	delivery.trackMessage(messageId, roomId, connectedPeers);
	if (connectedPeers.length === 0) {
		// Stored, not just tracked, so the label survives a reload.
		messages.updateMessage(roomId, messageId, { status: 'Local' });
		void saveRoomMessages(roomId, messages.getRoomMessages(roomId));
	}

	signThenSend(roomId, messageId, (origin, stored) => {
		const message: ChatMessage = {
			type: 'chat',
			content,
			senderId: userState.id,
			senderName: userState.name,
			messageId,
			// The stored time, so the signature covers what receivers store.
			timestamp: stored.timestamp,
			roomId,
			origin,
			replyTo: stored.reply_to ?? undefined,
			// Signed with the rest (§4): receivers store exactly this.
			...(stored.ttl ? { ttl: stored.ttl } : {}),
			...(typeof stored.timer === 'number' ? { timer: stored.timer } : {})
		};
		p2pConnection?.broadcast(message);
	});
}

/**
 * Broadcast a typing indicator
 */
export function broadcastTyping(content: string): void {
	if (!p2pConnection) return;
	if (!content.trim()) {
		cancelDraft();
		sendDraft('');
		// Older receivers can apply a late unordered edit after the reliable clear.
		clearRepeat = setTimeout(() => {
			clearRepeat = null;
			sendDraft('');
		}, 250);
		return;
	}
	if (clearRepeat) clearTimeout(clearRepeat);
	clearRepeat = null;
	cancelRepair();
	settleTimer = setTimeout(() => {
		settleTimer = null;
		repair = new AbortController();
		sendDraft(content, repair.signal);
	}, 400);
	throttleDraft(content);
}

function throttleDraft(content: string) {
	if (draftTimer) {
		pendingDraft = content;
		return;
	}
	sendDraft(content);
	draftTimer = setTimeout(() => {
		draftTimer = null;
		const latest = pendingDraft;
		pendingDraft = null;
		if (latest !== null) throttleDraft(latest);
	}, 125);
}

function cancelRepair() {
	if (settleTimer) clearTimeout(settleTimer);
	settleTimer = null;
	repair?.abort();
	repair = null;
}

function cancelDraft() {
	cancelRepair();
	if (clearRepeat) clearTimeout(clearRepeat);
	clearRepeat = null;
	if (draftTimer) clearTimeout(draftTimer);
	draftTimer = null;
	pendingDraft = null;
}

function sendDraft(content: string, settled?: AbortSignal) {
	const userState = get(user);

	if (!p2pConnection || !userState.initialized) {
		return;
	}

	lastDraftAt = Math.max(Date.now(), lastDraftAt + 1);
	const message: TypingMessage = {
		type: 'typing',
		content,
		senderId: userState.id,
		senderName: userState.name,
		timestamp: lastDraftAt
	};

	if (settled) p2pConnection.broadcast(message, settled);
	else p2pConnection.broadcast(message);
}

/**
 * Broadcast a message edit
 */
export function broadcastEdit(messageId: string, newContent: string): void {
	const userState = get(user);
	const roomId = get(currentRoomId);

	if (!p2pConnection || !userState.initialized || !roomId) {
		console.warn('[P2P Manager] Cannot broadcast edit: not ready');
		return;
	}

	signThenSend(roomId, messageId, (origin, stored) => {
		const message: EditMessage = {
			type: 'edit',
			messageId,
			roomId,
			newContent,
			senderId: userState.id,
			timestamp: stored.edit_timestamp ?? Date.now(),
			origin
		};
		p2pConnection?.broadcast(message);
	});
}

/**
 * Broadcast a message deletion
 */
export function broadcastDelete(messageId: string): void {
	const userState = get(user);
	const roomId = get(currentRoomId);

	if (!p2pConnection || !userState.initialized || !roomId) {
		console.warn('[P2P Manager] Cannot broadcast delete: not ready');
		return;
	}

	signThenSend(roomId, messageId, (origin) => {
		const message: DeleteMessage = {
			type: 'delete',
			messageId,
			roomId,
			senderId: userState.id,
			timestamp: Date.now(),
			origin
		};
		p2pConnection?.broadcast(message);
	});
}

/**
 * Broadcast a reaction
 */
export function broadcastReaction(
	messageId: string,
	reaction: string,
	action: 'add' | 'remove'
): void {
	const userState = get(user);
	const roomId = get(currentRoomId);

	if (!p2pConnection || !userState.initialized || !roomId) {
		console.warn('[P2P Manager] Cannot broadcast reaction: not ready');
		return;
	}

	const message: ReactionMessage = {
		type: 'reaction',
		messageId,
		roomId,
		reaction,
		// Display/compat hint only: receivers key membership by the
		// envelope-verified deviceId (PROTOCOL.md §3.5).
		senderId: cryptoSession?.deviceId ?? userState.id,
		senderName: userState.name,
		action,
		timestamp: Date.now()
	};

	p2pConnection.broadcast(message);
}

function directMember(conn: P2PConnection, peer: string): boolean {
	return (
		conn === p2pConnection &&
		conn.getDirectPeers().includes(peer) &&
		(!admissionCtl || admissionCtl.isAdmitted(peer))
	);
}

async function requestSyncFrom(peerDeviceId: string, roomId: string): Promise<void> {
	const conn = p2pConnection;
	if (!conn || !directMember(conn, peerDeviceId) || get(currentRoomId) !== roomId) return;
	try {
		const syncRequest = await buildSyncRequest(
			roomId,
			get(user).id,
			messages.getRoomMessages(roomId)
		);
		if (!directMember(conn, peerDeviceId) || get(currentRoomId) !== roomId) return;
		await conn.sendToPeer(peerDeviceId, syncRequest);
		console.log('[P2P Manager] Sync requested from peer:', peerDeviceId);
	} catch (error) {
		console.error('[P2P Manager] Failed to request sync:', error);
	}
}

/** Re-announce our display name to everyone connected (after a rename). */
export function announceName(): void {
	if (get(admission).self === 'waiting') {
		p2pConnection?.refreshWaitingName();
		return;
	}
	for (const peer of p2pConnection?.getConnectedPeers() ?? []) sendUserConnectedTo(peer);
}

/**
 * The usual welcome for a member: names, and history from a direct peer.
 * Targets only the new peer: broadcasting here caused O(N^2) hello/sync
 * storms in heavy rooms (ported stability fix).
 */
function welcomePeer(peerId: string, transport: PeerTransport, roomId: string): void {
	const conn = p2pConnection;
	if (!conn || !memberPeers().includes(peerId)) return;
	connection.addPeer(peerId, cryptoSession?.peerName(peerId), transport);
	sendUserConnectedTo(peerId);
	// History never relays (§3.5): only direct peers can serve sync.
	if (transport === 'direct')
		setTimeout(() => {
			if (conn === p2pConnection) void requestSyncFrom(peerId, roomId);
		}, 1000);
	// Re-announce in case the first one raced the channel opening
	setTimeout(() => {
		if (conn === p2pConnection) sendUserConnectedTo(peerId);
	}, 500);
}

/** Connected devices that are let in (§3.8). */
function memberPeers(): string[] {
	const peers = p2pConnection?.getConnectedPeers() ?? [];
	return admissionCtl ? peers.filter((id) => admissionCtl!.isAdmitted(id)) : peers;
}

export function admitPeer(deviceId: string): Promise<void> {
	return admissionCtl?.admit(deviceId) ?? Promise.resolve();
}

export function denyPeer(deviceId: string): Promise<void> {
	return admissionCtl?.deny(deviceId) ?? Promise.resolve();
}

export function removeMember(deviceId: string): Promise<void> {
	return admissionCtl?.remove(deviceId) ?? Promise.resolve();
}

export function makeHost(deviceId: string): Promise<void> {
	return admissionCtl?.makeHost(deviceId) ?? Promise.resolve();
}

export function setRoomApproval(on: boolean): Promise<void> {
	return admissionCtl?.setApproving(on) ?? Promise.resolve();
}

export function setChains(on: boolean): Promise<void> {
	return admissionCtl?.setChains(on) ?? Promise.resolve();
}

export function setMembersAdmit(on: boolean): Promise<void> {
	return admissionCtl?.setMembersAdmit(on) ?? Promise.resolve();
}

/**
 * Announce ourselves to one newly connected peer
 */
function sendUserConnectedTo(peerDeviceId: string): void {
	const userState = get(user);

	if (!p2pConnection || !userState.initialized) {
		return;
	}

	const message: UserConnectedMessage = {
		type: 'user-connected',
		senderId: userState.id,
		senderName: userState.name,
		timestamp: Date.now()
	};

	p2pConnection.sendToPeer(peerDeviceId, message);
}

/**
 * Start reconnection with exponential backoff
 */
function startReconnection(conn: P2PConnection, attempt = 1): void {
	if (conn !== p2pConnection || retryTimer || repairing || joinRejected) return;
	const delay = Math.min(BASE_RECONNECT_DELAY * 2 ** (attempt - 1), MAX_RECONNECT_DELAY);
	connection.setReconnecting(true, attempt, delay);
	retryTimer = setTimeout(() => {
		retryTimer = null;
		void repairSignaling(conn, attempt);
	}, delay);
}

async function repairSignaling(conn: P2PConnection, attempt: number): Promise<boolean> {
	if (conn !== p2pConnection || repairing || joinRejected) return false;
	repairing = true;
	try {
		await conn.reconnectSignaling();
		if (conn !== p2pConnection) return false;
		if (!conn.isWebSocketConnected()) throw new Error('Signaling closed');
		repairing = false;
		connection.setStatus('connected');
		connection.clearReconnection();
		return true;
	} catch (error) {
		if (conn !== p2pConnection) return false;
		repairing = false;
		joinRejected = error instanceof JoinRejectedError;
		if (!joinRejected && attempt < MAX_RECONNECT_ATTEMPTS) {
			startReconnection(conn, attempt + 1);
			return false;
		}
		connection.clearReconnection();
		const reason =
			error instanceof JoinRejectedError ? error.message : 'Max reconnection attempts reached';
		if (!conn.hasLivePeers()) connection.setError(reason);
		emitToast('error', reason);
		return false;
	}
}

/**
 * Get the current P2P connection (for advanced use)
 */
export function getP2PConnection(): P2PConnection | null {
	return p2pConnection;
}

/** The authenticated device id for this session's room, if joined. */
/** Safety number with a connected, hello-verified peer (PROTOCOL.md §1.3). */
export async function getPeerSafety(
	deviceId: string
): Promise<{ number: string; fingerprint: string } | null> {
	return (await cryptoSession?.safetyFor(deviceId)) ?? null;
}

export function getSessionDeviceId(): string | null {
	return cryptoSession?.deviceId ?? null;
}

/** Room keys for at-rest blob access (UI rendering). */
export function getRoomKeys() {
	return cryptoSession?.roomKeys ?? null;
}

/**
 * Offer media to every connected peer and place the message in the stream.
 */
export async function sendMediaMessage(
	data: Uint8Array,
	meta: {
		kind: MediaKind;
		name: string;
		mime: string;
		thumb?: string;
		thumbMime?: string;
		duration?: number;
		waveform?: number[];
	},
	replyTo?: string
): Promise<void> {
	const userState = get(user);
	const roomId = get(currentRoomId);
	if (!mediaEngine || !p2pConnection || !roomId || !userState.initialized) {
		throw new Error('media transfer requires an active room connection');
	}

	// Media never relays (§3.6): offering to relay-only peers would show
	// the attachment as sent while the bytes can never arrive.
	const directPeers = p2pConnection.getDirectPeers().filter((id) => memberPeers().includes(id));
	if (directPeers.length === 0 && p2pConnection.getConnectedPeers().length > 0) {
		throw new Error('Direct connection needed for files — the relay cannot carry media.');
	}

	const conn = p2pConnection;
	const messageId = crypto.randomUUID();
	const ttl = roomTimer(messages.getRoomMessages(roomId)) || undefined;
	const offer = await mediaEngine.offer(
		data,
		{ ...meta, ttl },
		directPeers,
		{ id: userState.id, name: userState.name },
		messageId
	);

	if (conn !== p2pConnection) throw new Error('Room closed');
	const message: Message = {
		id: messageId,
		sender_id: userState.id,
		sender_name: userState.name,
		message_type: 'Media',
		content: meta.name,
		timestamp: offer.timestamp, // receivers expire it from the offer time
		room_id: roomId,
		status: 'Sent',
		edited: false,
		edit_timestamp: null,
		original_content: null,
		reply_to: replyTo ?? null,
		reactions: {},
		mentions: [],
		local_timestamp: Date.now(),
		delivery_attempts: 0,
		size_bytes: data.byteLength,
		sender_device: cryptoSession?.deviceId,
		...(ttl ? { ttl } : {}),
		attachment: {
			transferId: offer.transferId,
			kind: meta.kind,
			name: meta.name,
			mime: meta.mime,
			size: data.byteLength,
			thumb: meta.thumb,
			thumbMime: meta.thumbMime,
			duration: meta.duration,
			waveform: meta.waveform,
			state: 'ready'
		}
	};
	messages.addMessage(roomId, message);
	void saveRoomMessages(roomId, messages.getRoomMessages(roomId));
	await signThenSend(roomId, messageId, (origin, stored) => {
		const signed = { ...offer, origin, replyTo: stored.reply_to ?? undefined };
		for (const id of directPeers) void conn.sendToPeer(id, signed);
	});
}

/** Consent controls for large incoming transfers. */
export function acceptMediaTransfer(offer: MediaOffer, peerDeviceId: string): void {
	mediaConsent.remove(offer.transferId);
	mediaEngine?.accept(offer, peerDeviceId);
}

export function declineMediaTransfer(transferId: string): void {
	mediaConsent.remove(transferId);
	mediaEngine?.decline(transferId);
}

/**
 * Check if P2P is connected
 */
export function isP2PConnected(): boolean {
	return p2pConnection !== null && get(connection).status === 'connected';
}

/**
 * Get connected peer count
 */
export function getConnectedPeerCount(): number {
	return p2pConnection?.getConnectedPeers().length ?? 0;
}

/**
 * Manually trigger reconnection
 */
export async function reconnectP2P(): Promise<boolean> {
	if (failedInit) {
		const { roomId, config } = failedInit;
		const retry = initializeP2P(roomId, config);
		const owner = lifetime;
		try {
			await retry;
			return owner === lifetime && !!p2pConnection?.isWebSocketConnected();
		} catch {
			return false;
		}
	}
	joinRejected = false;
	return resumeSignaling();
}

async function resumeSignaling(): Promise<boolean> {
	if (initializing || !p2pConnection || p2pConnection.isWebSocketConnected() || joinRejected)
		return false;
	if (retryTimer) clearTimeout(retryTimer);
	retryTimer = null;
	return repairSignaling(p2pConnection, 1);
}

/**
 * Setup visibility change listener for mobile background/foreground handling
 */
export function setupVisibilityHandler(_roomId: string, _config?: Partial<P2PConfig>): void {
	if (typeof document === 'undefined') return;

	// Remove existing handler if any
	if (visibilityHandler) {
		document.removeEventListener('visibilitychange', visibilityHandler);
	}

	visibilityHandler = async () => {
		if (document.visibilityState === 'hidden') {
			console.log('[P2P Manager] App backgrounded - recording time');
			lastHiddenTime = Date.now();
		} else if (document.visibilityState === 'visible') {
			const hiddenDuration = Date.now() - lastHiddenTime;
			console.log(`[P2P Manager] App foregrounded after ${hiddenDuration}ms`);

			// Only reconnect if WebSocket is actually disconnected
			// Don't reconnect just because we were hidden - the connection might still be working
			const wsConnected = p2pConnection?.isWebSocketConnected?.() ?? false;
			const hasDataChannels = (p2pConnection?.getConnectedPeers()?.length ?? 0) > 0;

			console.log(
				`[P2P Manager] Connection state: ws=${wsConnected}, channels=${hasDataChannels}, storeConnected=${isP2PConnected()}`
			);

			// Only reconnect if WebSocket is actually dead AND we were hidden for a while
			if (!wsConnected && hiddenDuration > STALE_CONNECTION_THRESHOLD) {
				console.log(
					'[P2P Manager] WebSocket disconnected after long background, triggering reconnect'
				);
				emitToast('info', 'Reconnecting...');
				try {
					await resumeSignaling();
				} catch (error) {
					console.error('[P2P Manager] Reconnect after foreground failed:', error);
				}
			} else if (!wsConnected && !hasDataChannels) {
				// WebSocket dead and no data channels - definitely need to reconnect
				console.log('[P2P Manager] No active connections, triggering reconnect');
				emitToast('info', 'Reconnecting...');
				try {
					await resumeSignaling();
				} catch (error) {
					console.error('[P2P Manager] Reconnect failed:', error);
				}
			} else {
				console.log('[P2P Manager] Connection still alive, not reconnecting');
			}
		}
	};

	document.addEventListener('visibilitychange', visibilityHandler);
	console.log('[P2P Manager] Visibility handler registered');
}

/**
 * Cleanup visibility handler
 */
export function cleanupVisibilityHandler(): void {
	if (visibilityHandler && typeof document !== 'undefined') {
		document.removeEventListener('visibilitychange', visibilityHandler);
		visibilityHandler = null;
		console.log('[P2P Manager] Visibility handler removed');
	}
}

/**
 * Setup network change listener for WiFi/cellular transitions
 */
export function setupNetworkHandler(_roomId: string, _config?: Partial<P2PConfig>): void {
	if (typeof navigator === 'undefined') return;

	const connection = getNetworkInfo();

	if (!connection?.addEventListener || !connection.removeEventListener) {
		console.log('[P2P Manager] Network Information API not available');
		return;
	}

	// Remove existing handler if any
	if (networkHandler) {
		connection.removeEventListener('change', networkHandler);
	}

	networkHandler = async () => {
		console.log('[P2P Manager] Network change detected:', {
			type: connection.type,
			effectiveType: connection.effectiveType,
			downlink: connection.downlink
		});

		// Give network a moment to stabilize
		const owner = lifetime;
		await new Promise((r) => setTimeout(r, 1000));
		if (!owner || owner !== lifetime || joinRejected) return;

		// Force reconnection on network change
		emitToast('info', 'Network changed, reconnecting...');
		try {
			await resumeSignaling();
		} catch (error) {
			console.error('[P2P Manager] Reconnect after network change failed:', error);
		}
	};

	connection.addEventListener('change', networkHandler);
	console.log('[P2P Manager] Network handler registered');
}

/**
 * Cleanup network handler
 */
export function cleanupNetworkHandler(): void {
	if (networkHandler && typeof navigator !== 'undefined') {
		const connection = getNetworkInfo();
		if (connection?.removeEventListener) {
			connection.removeEventListener('change', networkHandler);
		}
		networkHandler = null;
		console.log('[P2P Manager] Network handler removed');
	}
}

/**
 * Setup page lifecycle handlers for graceful cleanup on close/navigate
 */
export function setupPageLifecycleHandlers(roomId: string): void {
	if (typeof window === 'undefined') return;
	cleanupPageLifecycleHandlers();

	const handleOnline = () => {
		if (failedInit?.roomId === roomId && !joinRejected) void reconnectP2P();
	};

	// pagehide is more reliable than beforeunload on mobile
	const handlePageHide = (event: PageTransitionEvent) => {
		console.log('[P2P Manager] Page hide event, persisted:', event.persisted);
		if (!event.persisted) {
			// Page is being unloaded, not just hidden for bfcache
			disconnectP2P();
		}
	};

	// beforeunload as fallback for desktop browsers
	const handleBeforeUnload = () => {
		console.log('[P2P Manager] beforeunload event');
		disconnectP2P();
	};

	window.addEventListener('online', handleOnline);
	window.addEventListener('pagehide', handlePageHide);
	window.addEventListener('beforeunload', handleBeforeUnload);

	// Store cleanup function
	pageLifecycleCleanup = () => {
		window.removeEventListener('online', handleOnline);
		window.removeEventListener('pagehide', handlePageHide);
		window.removeEventListener('beforeunload', handleBeforeUnload);
	};

	console.log('[P2P Manager] Page lifecycle handlers registered');
}

/**
 * Cleanup page lifecycle handlers
 */
export function cleanupPageLifecycleHandlers(): void {
	if (pageLifecycleCleanup) {
		pageLifecycleCleanup();
		pageLifecycleCleanup = null;
		console.log('[P2P Manager] Page lifecycle handlers removed');
	}
}
