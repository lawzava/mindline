/**
 * P2P Types
 */

import type { Message, MessageOrigin } from '$lib/types/message';
import type { RosterOp } from './roster';
import type { MediaAbort, MediaAccept, MediaOffer } from '$lib/media/transfer';

// ============================================
// Configuration Types
// ============================================

export interface P2PConfig {
	signalingServer: string;
	useSSL: boolean;
	websocketPath: string;
	turnServers?: RTCIceServer[];
	allowRelayFallback?: boolean; // Allow encrypted WebSocket relay when direct P2P fails
	strictDirect?: boolean; // Disable TURN + relay fallback (direct P2P only)
	// Mobile optimization settings
	connectionTimeout?: number; // WebSocket connection timeout (ms)
	icePoolSize?: number; // ICE candidate pool size
	forceRelay?: boolean; // Force TURN relay mode
	maxReconnectAttempts?: number; // Max reconnection attempts
	reconnectBackoffBase?: number; // Base delay for exponential backoff (ms)
	offerTimeout?: number; // ICE connection attempt deadline (ms), default 15000
	// Test mode settings
	fastConnect?: boolean; // Reduces delays for test environments
	meshCheckInterval?: number; // Mesh monitoring interval (ms), default 10000
	rotationMaxAgeMs?: number; // Rotate an active generation this often (ms), default 15 min
}

export const DEFAULT_CONFIG: P2PConfig = {
	signalingServer: 'localhost:3000',
	useSSL: false,
	websocketPath: '/ws',
	allowRelayFallback: true,
	strictDirect: false,
	connectionTimeout: 2000,
	icePoolSize: 0,
	forceRelay: false,
	maxReconnectAttempts: 5,
	reconnectBackoffBase: 1000
};

// ============================================
// Signaling Message Types
// ============================================

export type SignalingMessageType =
	| 'join'
	| 'room-joined'
	| 'peer-joined'
	| 'peer-left'
	| 'offer'
	| 'answer'
	| 'ice-candidate'
	| 'relay-key'
	| 'relay'
	| 'client-id'
	| 'error'
	| 'leave';

export interface SignalingMessage {
	type: SignalingMessageType;
	roomId?: string;
	clientId?: string;
	yourId?: string;
	// Managed TURN credentials minted by the signaling server, delivered on the
	// 'client-id' welcome so peers behind strict NATs can relay.
	iceServers?: RTCIceServer[];
	peers?: string[];
	fromId?: string;
	targetId?: string;
	data?: RTCSessionDescriptionInit | RTCIceCandidateInit | RelayPayload | RelayKeyPayload;
	error?: string;
	message?: string;
}

export interface EncryptedRelayPayload {
	version: 1;
	algorithm: 'AES-GCM';
	iv: string; // base64
	ciphertext: string; // base64
}

export type RelayPayload = TypedP2PMessage | EncryptedRelayPayload;

export interface RelayKeyPayload {
	version: 1;
	curve: 'P-256';
	publicKey: string; // base64 (raw uncompressed EC point)
}

// ============================================
// P2P Message Types (Discriminated Unions)
// ============================================

export type P2PMessageType =
	| 'chat'
	| 'typing'
	| 'sync-request'
	| 'sync-response'
	| 'user-connected'
	| 'edit'
	| 'delete'
	| 'reaction'
	| 'delivery-ack'
	| 'media-offer'
	| 'media-accept'
	| 'media-abort'
	| 'ready';

/** Chat message sent between peers */
export interface ChatMessage {
	type: 'chat';
	content: string;
	senderId: string;
	senderName: string;
	messageId: string;
	timestamp: number;
	roomId: string;
	/** Author signature over the message state (PROTOCOL.md §3.5). */
	origin?: MessageOrigin;
	/** Id of the message this one replies to. */
	replyTo?: string;
	/** Lifetime in ms (§4); signed in origin. */
	ttl?: number;
	/** Timer event: the room's new lifetime, 0 = off (§4); signed in origin. */
	timer?: number;
}

/** Typing indicator showing what a peer is currently typing */
export interface TypingMessage {
	type: 'typing';
	content: string;
	senderId: string;
	senderName: string;
	timestamp: number;
}

/** Request for message synchronization when reconnecting */
export interface SyncRequestMessage {
	type: 'sync-request';
	roomId: string;
	lastSync: number;
	messageCount: number;
	requesterId: string;
	summary?: { version: 1; digests: string[] };
}

/** Response containing messages for synchronization */
export interface SyncResponseMessage {
	type: 'sync-response';
	roomId: string;
	messages: Message[];
	timestamp: number;
}

/** Notification when a user connects to the room */
export interface UserConnectedMessage {
	type: 'user-connected';
	senderId: string;
	senderName: string;
	timestamp: number;
}

/** Edit an existing message */
export interface EditMessage {
	type: 'edit';
	messageId: string;
	roomId: string;
	newContent: string;
	senderId: string;
	timestamp: number;
	origin?: MessageOrigin;
}

/** Delete an existing message */
export interface DeleteMessage {
	type: 'delete';
	messageId: string;
	roomId: string;
	senderId: string;
	timestamp: number;
	origin?: MessageOrigin;
}

/** Add or remove a reaction to a message */
export interface ReactionMessage {
	type: 'reaction';
	messageId: string;
	roomId: string;
	reaction: string;
	senderId: string;
	senderName: string;
	action: 'add' | 'remove';
	timestamp: number;
}

/** Delivery acknowledgment sent when a peer receives a chat message */
export interface DeliveryAckMessage {
	type: 'delivery-ack';
	messageId: string;
	roomId: string;
	peerId: string;
	timestamp: number;
}

/** Ready handshake message sent when DataChannel opens */
export interface ReadyMessage {
	type: 'ready';
	peerId: string;
	timestamp: number;
}

/** Union type for all P2P messages */
export type TypedP2PMessage =
	| ChatMessage
	| TypingMessage
	| SyncRequestMessage
	| SyncResponseMessage
	| UserConnectedMessage
	| EditMessage
	| DeleteMessage
	| ReactionMessage
	| DeliveryAckMessage
	| (MediaOffer & Pick<ChatMessage, 'origin' | 'replyTo'>)
	| MediaAccept
	| MediaAbort
	| ReadyMessage
	| RosterMessage
	| AdmissionMessage;

/** Signed roster changes between members (PROTOCOL.md §3.8). */
export interface RosterMessage {
	type: 'roster';
	ops: RosterOp[];
}

/** A member tells a device where it stands (handshake class, §3.8). */
export interface AdmissionMessage {
	type: 'admission';
	state: 'pending' | 'admitted' | 'denied' | 'removed';
	roster?: RosterOp[];
}

// Legacy P2PMessage type for backwards compatibility
export interface P2PMessage {
	type: string;
	[key: string]: unknown;
}

// ============================================
// Callback Types
// ============================================

export type MessageCallback = (message: TypedP2PMessage, peerId: string) => void;
/** How a verified peer is reached (§3.6): direct DataChannel or server relay. */
export type PeerTransport = 'direct' | 'relay';
export type PeerCallback = (peerId: string, transport: PeerTransport) => void;
export type PeerDisconnectedCallback = (peerId: string) => void;
export type ConnectionLostCallback = (reason: string) => void;

// ============================================
// Connection State Types
// ============================================

export type PeerConnectionState =
	| 'new'
	| 'connecting'
	| 'connected'
	| 'disconnected'
	| 'failed'
	| 'closed';

export interface PeerState {
	id: string;
	connectionState: PeerConnectionState;
	dataChannelState: RTCDataChannelState | null;
	usingRelay: boolean;
}

// ============================================
// Type Guards
// ============================================

export function isChatMessage(msg: TypedP2PMessage): msg is ChatMessage {
	return msg.type === 'chat';
}

export function isTypingMessage(msg: TypedP2PMessage): msg is TypingMessage {
	return msg.type === 'typing';
}

export function isSyncRequestMessage(msg: TypedP2PMessage): msg is SyncRequestMessage {
	return msg.type === 'sync-request';
}

export function isSyncResponseMessage(msg: TypedP2PMessage): msg is SyncResponseMessage {
	return msg.type === 'sync-response';
}

export function isUserConnectedMessage(msg: TypedP2PMessage): msg is UserConnectedMessage {
	return msg.type === 'user-connected';
}

export function isEditMessage(msg: TypedP2PMessage): msg is EditMessage {
	return msg.type === 'edit';
}

export function isDeleteMessage(msg: TypedP2PMessage): msg is DeleteMessage {
	return msg.type === 'delete';
}

export function isReactionMessage(msg: TypedP2PMessage): msg is ReactionMessage {
	return msg.type === 'reaction';
}

export function isDeliveryAckMessage(msg: TypedP2PMessage): msg is DeliveryAckMessage {
	return msg.type === 'delivery-ack';
}

export function isReadyMessage(msg: TypedP2PMessage): msg is ReadyMessage {
	return msg.type === 'ready';
}
