import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { P2PConnection } from '$lib/p2p/connection';
import { CryptoSession } from '$lib/p2p/crypto-session';
import { createRoomKey } from '$lib/crypto/keys';
import type { TypedP2PMessage } from '$lib/p2p/types';
import {
	initializeP2P,
	disconnectP2P,
	reconnectP2P,
	setupPageLifecycleHandlers,
	cleanupPageLifecycleHandlers,
	setupVisibilityHandler,
	cleanupVisibilityHandler,
	setupNetworkHandler,
	cleanupNetworkHandler,
	broadcastTyping,
	broadcastChat,
	getP2PConnection
} from '$lib/p2p/manager';
import { user, connection as status } from '$lib/stores';

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('svelte-sonner', () => ({ toast: { error: vi.fn(), info: vi.fn() } }));

class FakeChannel {
	bufferedAmount = 0;
	onclose: (() => void) | null = null;
	readyState = 'open';
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	send = vi.fn();
	constructor(readonly label: string) {}
	close() {
		this.readyState = 'closed';
	}
}

class FakePeerConnection {
	static instances: FakePeerConnection[] = [];
	connectionState = 'connected';
	signalingState = 'stable';
	localDescription = { type: 'offer', sdp: '' };
	remoteDescription = { type: 'answer', sdp: '' };
	onconnectionstatechange: (() => void) | null = null;
	onnegotiationneeded: (() => Promise<void>) | null = null;
	onicecandidate: ((event: { candidate: { toJSON: () => object } }) => Promise<void>) | null = null;
	ondatachannel: ((event: { channel: FakeChannel }) => void) | null = null;
	channels: FakeChannel[] = [];
	restartIce = vi.fn();
	setLocalDescription = vi.fn(async () => {});
	setRemoteDescription = vi.fn(async () => {});
	addIceCandidate = vi.fn(async () => {});
	constructor(readonly configuration?: RTCConfiguration) {
		FakePeerConnection.instances.push(this);
	}
	createDataChannel(label: string) {
		const channel = new FakeChannel(label);
		this.channels.push(channel);
		return channel;
	}
	close() {
		// Browsers may deliver an already queued callback after replacement.
		this.connectionState = 'closed';
	}
}

class FakeSocket {
	static OPEN = 1;
	static instance: FakeSocket;
	readyState = FakeSocket.OPEN;
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	onclose: (() => void) | null = null;
	send = vi.fn();
	constructor() {
		FakeSocket.instance = this;
	}
	close(code?: number) {
		if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
			throw new DOMException('Invalid WebSocket close code', 'InvalidAccessError');
		}
		this.onclose?.();
	}
	async receive(message: object) {
		this.onmessage?.({ data: JSON.stringify(message) });
		await vi.advanceTimersByTimeAsync(0);
	}
	joined() {
		this.onmessage?.({ data: JSON.stringify({ type: 'room-joined', yourId: 'local', peers: [] }) });
	}
}

describe('P2P peer callback lifecycle', () => {
	let connection: P2PConnection;
	let socket: FakeSocket;
	let session: ReturnType<typeof makeSession>;
	const hello = { deviceId: 'remote-device', g: 1, gid: 'generation-1' };
	function makeSession() {
		return {
			roomId: 'room',
			deviceId: 'local-device',
			generation: { g: 1, gid: 'generation-1' },
			hasGeneration: () => true,
			acceptHello: vi.fn(async () => hello),
			makeHello: vi.fn(async () => '{}'),
			openMessage: vi.fn(async () => ({ type: 'chat', text: 'hello' })),
			handleRekeyGrant: vi.fn(async () => 'adopted'),
			canReadGeneration: vi.fn(() => true),
			makeRekeyRequestWire: vi.fn(async () => '{}'),
			sealMessage: vi.fn(async (body: Record<string, unknown>) => JSON.stringify(body)),
			sealDraft: vi.fn(async (body: Record<string, unknown>) => JSON.stringify(body)),
			grantWireFor: vi.fn(async () => '{"type":"rekey-grant"}'),
			sealAdmission: vi.fn(async () => '{"hs":true}'),
			mintGeneration: vi.fn(async () => {}),
			verifySignalingAuth: vi.fn(async () => true),
			signalingAuth: vi.fn(async () => 'auth')
		};
	}
	async function join() {
		await socket.receive({ type: 'room-joined', yourId: 'local', peers: ['remote'] });
		return FakePeerConnection.instances.at(-1)!;
	}
	async function verify(pc: FakePeerConnection) {
		pc.channels[0].onmessage?.({ data: '{}' });
		await vi.advanceTimersByTimeAsync(0);
	}
	beforeEach(async () => {
		vi.useFakeTimers();
		vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
		vi.stubGlobal('WebSocket', FakeSocket);
		FakePeerConnection.instances = [];
		session = makeSession();
		connection = new P2PConnection(session as unknown as CryptoSession, {}, () => 'Local');
		const connecting = connection.connect();
		socket = FakeSocket.instance;
		socket.onopen?.();
		socket.joined();
		await connecting;
	});
	afterEach(() => {
		cleanupPageLifecycleHandlers();
		cleanupVisibilityHandler();
		cleanupNetworkHandler();
		disconnectP2P();
		vi.restoreAllMocks();
		connection.disconnect();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	test.each(['rejected', 'cancelled', 'timeout', 'closed'])(
		'open is not joined: %s',
		async (reason) => {
			const pending = new P2PConnection(session as unknown as CryptoSession, {}, () => 'Local');
			const lost = vi.fn();
			pending.onConnectionLost(lost);
			const result = pending.connect().then(
				() => 'joined',
				(error) => error.message
			);
			const ws = FakeSocket.instance;
			ws.onopen?.();
			if (reason === 'rejected') await ws.receive({ type: 'error', message: 'Room is full.' });
			if (reason === 'cancelled') pending.disconnect();
			if (reason === 'closed') ws.close();
			await vi.advanceTimersByTimeAsync(5000);
			expect(await result).toMatch(
				reason === 'rejected' ? /Room is full\./ : /cancel|timeout|closed/
			);
			expect(lost).not.toHaveBeenCalled();
			expect(pending.isWebSocketConnected()).toBe(false);
		}
	);

	function setupManager() {
		vi.stubGlobal('sessionStorage', { removeItem: vi.fn() });
		user.initialize('Local', 'local');
		vi.spyOn(CryptoSession, 'create').mockResolvedValue({
			...session,
			onGenerationChange: vi.fn()
		} as unknown as CryptoSession);
	}

	async function startManager() {
		setupManager();
		const init = initializeP2P('room');
		await vi.advanceTimersByTimeAsync(0);
		const joined = FakeSocket.instance;
		joined.onopen?.();
		joined.joined();
		await init;
		return joined;
	}

	function setupOfflineRoom() {
		setupManager();
		const network = new EventTarget();
		vi.stubGlobal('navigator', { onLine: false, connection: network });
		vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { hash: '' } }));
		vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
		return network;
	}

	function goOnline() {
		Object.assign(navigator, { onLine: true });
		window.dispatchEvent(new Event('online'));
	}

	test('online retries only the current failed room and overlapping triggers share one join', async () => {
		const network = setupOfflineRoom();
		const init = initializeP2P('room').catch((error) => error);
		await vi.advanceTimersByTimeAsync(0);
		const failed = FakeSocket.instance;
		failed.close();
		expect(await init).toBeInstanceOf(Error);
		setupPageLifecycleHandlers('other');
		goOnline();
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeSocket.instance).toBe(failed);
		setupPageLifecycleHandlers('room');
		setupVisibilityHandler('room');
		setupNetworkHandler('room');
		goOnline();
		await vi.advanceTimersByTimeAsync(0);
		const retry = FakeSocket.instance;
		expect(retry).not.toBe(failed);
		goOnline();
		document.dispatchEvent(new Event('visibilitychange'));
		network.dispatchEvent(new Event('change'));
		const manual = reconnectP2P();
		await vi.advanceTimersByTimeAsync(1100);
		expect(FakeSocket.instance).toBe(retry);
		retry.joined();
		await manual;
		await vi.advanceTimersByTimeAsync(0);
		expect(status.get().status).toBe('connected');
		expect(CryptoSession.create).toHaveBeenCalledTimes(2);
	});

	test('online during an offline join waits for failure before retrying', async () => {
		setupOfflineRoom();
		const init = initializeP2P('room').catch((error) => error);
		await vi.advanceTimersByTimeAsync(0);
		const pending = FakeSocket.instance;
		goOnline();
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeSocket.instance).toBe(pending);
		pending.close();
		await vi.advanceTimersByTimeAsync(0);
		expect(FakeSocket.instance).not.toBe(pending);
		FakeSocket.instance.joined();
		await init;
		expect(status.get().status).toBe('connected');
	});

	test.each(['leave', 'cleanup', 'rejection'])(
		'online cannot revive a room after %s',
		async (reason) => {
			setupOfflineRoom();
			const init = initializeP2P('room').catch((error) => error);
			await vi.advanceTimersByTimeAsync(0);
			const failed = FakeSocket.instance;
			if (reason === 'rejection') await failed.receive({ type: 'error', message: 'Room is full.' });
			else failed.close();
			expect(await init).toBeInstanceOf(Error);
			setupPageLifecycleHandlers('room');
			if (reason === 'leave') disconnectP2P();
			if (reason === 'cleanup') cleanupPageLifecycleHandlers();
			goOnline();
			await vi.advanceTimersByTimeAsync(0);
			expect(FakeSocket.instance).toBe(failed);
			expect(CryptoSession.create).toHaveBeenCalledOnce();
		}
	);

	test('explicit retry keeps initial options and cannot revive a left room', async () => {
		setupManager();
		const init = initializeP2P('room', { icePoolSize: 3 }).catch((error) => error);
		await vi.advanceTimersByTimeAsync(0);
		const failed = FakeSocket.instance;
		failed.close();
		expect(await init).toBeInstanceOf(Error);
		const retry = reconnectP2P();
		await vi.advanceTimersByTimeAsync(0);
		const next = FakeSocket.instance;
		expect(next).not.toBe(failed);
		next.onopen?.();
		await next.receive({ type: 'room-joined', yourId: 'again', peers: ['remote'] });
		expect(await retry).toBe(true);
		expect(FakePeerConnection.instances.at(-1)?.configuration?.iceCandidatePoolSize).toBe(3);
		disconnectP2P();
		expect(await reconnectP2P()).toBe(false);
		expect(FakeSocket.instance).toBe(next);
	});

	test('leaving after a failed initial join forgets the retry target', async () => {
		setupManager();
		const init = initializeP2P('room').catch((error) => error);
		await vi.advanceTimersByTimeAsync(0);
		const failed = FakeSocket.instance;
		await failed.receive({ type: 'error', message: 'Room is full.' });
		expect(await init).toBeInstanceOf(Error);
		disconnectP2P();
		expect(await reconnectP2P()).toBe(false);
		expect(FakeSocket.instance).toBe(failed);
	});

	test('manual rejection stops timers but allows a fresh explicit attempt', async () => {
		const joined = await startManager();
		joined.close();
		const retry = reconnectP2P();
		const rejected = FakeSocket.instance;
		await rejected.receive({ type: 'error', message: 'Invalid room ID' });
		expect(await retry).toBe(false);
		expect(status.get().error).toBe('Invalid room ID');
		await vi.advanceTimersByTimeAsync(60000);
		expect(FakeSocket.instance).toBe(rejected);
		const again = reconnectP2P();
		expect(FakeSocket.instance).not.toBe(rejected);
		FakeSocket.instance.joined();
		expect(await again).toBe(true);
	});

	test('temporary join errors keep automatic repair active', async () => {
		const joined = await startManager();
		joined.close();
		const retry = reconnectP2P();
		const failed = FakeSocket.instance;
		await failed.receive({ type: 'error', message: 'Too many room join attempts. Please wait.' });
		expect(await retry).toBe(false);
		expect(status.get().reconnection.isReconnecting).toBe(true);
		await vi.advanceTimersByTimeAsync(2000);
		expect(FakeSocket.instance).not.toBe(failed);
		await FakeSocket.instance.receive({ type: 'room-joined', yourId: 'again', peers: [] });
		expect(status.get().status).toBe('connected');
	});

	test('post-join errors warn without reflecting server text', async () => {
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await socket.receive({ type: 'error', message: 'private server text' });
		expect(warning).toHaveBeenCalledOnce();
		expect(JSON.stringify(warning.mock.calls)).not.toContain('private server text');
		expect(connection.isWebSocketConnected()).toBe(true);
	});

	async function draftPeer() {
		const pc = await join();
		await verify(pc);
		await startManager();
		vi.spyOn(getP2PConnection()!, 'broadcast').mockImplementation(
			connection.broadcast.bind(connection)
		);
		const [chat, eph] = pc.channels;
		chat.send.mockClear();
		eph.send.mockClear();
		return { chat, eph };
	}

	test('a pause repairs only the latest draft once over chat with a fresh timestamp', async () => {
		const { chat, eph } = await draftPeer();
		broadcastTyping('stay');
		await vi.advanceTimersByTimeAsync(80);
		broadcastTyping('st');
		await vi.advanceTimersByTimeAsync(399);
		expect(chat.send).not.toHaveBeenCalled();
		expect(eph.send).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(5000);
		expect(chat.send).toHaveBeenCalledOnce();
		const repair = JSON.parse(chat.send.mock.calls[0][0]);
		const edit = JSON.parse(eph.send.mock.calls[1][0]);
		expect(repair).toEqual({ ...edit, content: 'st', timestamp: expect.any(Number) });
		expect(repair.timestamp).toBeGreaterThan(edit.timestamp);
	});

	test.each(['send', 'clear', 'Live off', 'disconnect'])(
		'%s cancels a pending repair',
		async (action) => {
			const { chat } = await draftPeer();
			broadcastTyping('first');
			await vi.advanceTimersByTimeAsync(600);
			expect(chat.send).toHaveBeenCalledOnce();
			chat.send.mockClear();
			broadcastTyping('second');
			await vi.advanceTimersByTimeAsync(200);
			if (action === 'send') broadcastChat('second', 'sent');
			else if (action === 'disconnect') disconnectP2P();
			else broadcastTyping(''); // Both clearing and switching Live off use this callback.
			await vi.advanceTimersByTimeAsync(1500);
			const messages = chat.send.mock.calls.map(([wire]) => JSON.parse(wire));
			expect(messages).not.toContainEqual(
				expect.objectContaining({ type: 'typing', content: 'second' })
			);
		}
	);

	test('a clear invalidates even a repair still being sealed', async () => {
		const { chat } = await draftPeer();
		broadcastTyping('pending');
		await vi.advanceTimersByTimeAsync(100);
		let finish!: (wire: string) => void;
		session.sealDraft.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		await vi.advanceTimersByTimeAsync(350);
		expect(finish).toBeTypeOf('function');
		broadcastTyping('');
		finish('{"type":"typing","content":"pending"}');
		await vi.advanceTimersByTimeAsync(500);
		expect(chat.send.mock.calls.map(([wire]) => JSON.parse(wire).content)).toEqual(['', '']);
	});

	test('oversized and backpressured repairs are skipped without affecting the next draft', async () => {
		const { chat } = await draftPeer();
		broadcastTyping('x'.repeat(65536));
		await vi.advanceTimersByTimeAsync(600);
		chat.bufferedAmount = 65536;
		broadcastTyping('busy');
		await vi.advanceTimersByTimeAsync(600);
		expect(chat.send).not.toHaveBeenCalled();
		chat.bufferedAmount = 0;
		broadcastTyping('short');
		await vi.advanceTimersByTimeAsync(600);
		expect(chat.send).toHaveBeenCalledOnce();
	});

	test('a clear repeats once unless a new draft or leave cancels it', async () => {
		await startManager();
		const wire = vi.spyOn(getP2PConnection()!, 'broadcast');
		broadcastTyping('');
		await vi.advanceTimersByTimeAsync(1000);
		expect(wire).toHaveBeenCalledTimes(2);
		expect(wire).toHaveBeenLastCalledWith(expect.objectContaining({ content: '' }));
		broadcastTyping('');
		broadcastTyping('resumed');
		await vi.advanceTimersByTimeAsync(1000);
		expect(wire).toHaveBeenCalledTimes(5);
		expect(wire).toHaveBeenLastCalledWith(
			expect.objectContaining({ content: 'resumed' }),
			expect.any(AbortSignal)
		);
		broadcastTyping('');
		disconnectP2P();
		await vi.advanceTimersByTimeAsync(1000);
		expect(wire).toHaveBeenCalledTimes(6);
	});

	test('leaving during signaling backoff never opens another socket', async () => {
		const joined = await startManager();
		await vi.advanceTimersByTimeAsync(1100);
		joined.close();
		await vi.advanceTimersByTimeAsync(100);
		expect(status.get().reconnection.isReconnecting).toBe(true);
		disconnectP2P();
		await vi.advanceTimersByTimeAsync(1500);
		expect(FakeSocket.instance).toBe(joined);
		expect(status.get().status).toBe('disconnected');
	});

	test('successful repair resets backoff, terminal refusal stops it', async () => {
		const joined = await startManager();
		joined.close();
		await vi.advanceTimersByTimeAsync(1000);
		const repair = FakeSocket.instance;
		expect(repair).not.toBe(joined);
		repair.onopen?.();
		expect(status.get().status).not.toBe('connected');
		await repair.receive({ type: 'room-joined', yourId: 'replacement', peers: [] });
		expect(status.get().status).toBe('connected');
		repair.close();
		expect(status.get().reconnection.attemptCount).toBe(1);
		await vi.advanceTimersByTimeAsync(1000);
		const rejected = FakeSocket.instance;
		rejected.onopen?.();
		await rejected.receive({ type: 'error', message: 'Room is full.' });
		await vi.advanceTimersByTimeAsync(60000);
		expect(status.get().error).toBe('Room is full.');
		expect(status.get().reconnection.isReconnecting).toBe(false);
		expect(FakeSocket.instance).toBe(rejected);
	});

	test('bounded draft cadence coalesces latest and cancels on clear and leave', async () => {
		await startManager();
		const wire = vi.spyOn(getP2PConnection()!, 'broadcast');
		for (const value of ['a', 'ab', 'abc', 'abcd']) {
			broadcastTyping(value);
			await vi.advanceTimersByTimeAsync(40);
		}
		expect(wire.mock.calls.map(([m]) => (m as { content: string }).content)).toEqual(['a', 'abcd']);
		broadcastTyping('never send');
		broadcastTyping('');
		await vi.advanceTimersByTimeAsync(200);
		expect(wire).toHaveBeenLastCalledWith(expect.objectContaining({ content: '' }));
		broadcastTyping('new');
		broadcastTyping('cancel');
		disconnectP2P();
		await vi.advanceTimersByTimeAsync(200);
		expect(wire).toHaveBeenCalledTimes(4);
	});

	test('new connections gather candidates on demand by default', async () => {
		const pc = await join();
		expect(pc.configuration?.iceCandidatePoolSize).toBe(0);
	});

	test('STUN goes to the operator CDN already in the path, never a new third party', async () => {
		const pc = await join();
		const urls = (pc.configuration?.iceServers ?? []).flatMap((s) => [s.urls].flat());
		expect(urls).toContain('stun:stun.cloudflare.com:3478');
		expect(urls.some((u) => u.includes('google'))).toBe(false);
	});

	test('the signaling join uses the key-derived rendezvous id, not the room id', async () => {
		connection.disconnect();
		const withRendezvous = { ...makeSession(), rendezvousId: 'rv-derived-id' };
		connection = new P2PConnection(withRendezvous as unknown as CryptoSession, {}, () => 'Local');
		const connecting = connection.connect();
		FakeSocket.instance.onopen?.();
		FakeSocket.instance.joined();
		await connecting;
		const frames = FakeSocket.instance.send.mock.calls.map(([f]) => JSON.parse(f as string));
		expect(frames).toContainEqual({ type: 'join', roomId: 'rv-derived-id' });
		expect(frames.some((f) => f.roomId === 'room')).toBe(false);
	});

	test('a newly created connection gets a deadline without any state-change event', async () => {
		vi.stubGlobal(
			'RTCPeerConnection',
			class extends FakePeerConnection {
				connectionState = 'new';
			}
		);
		const pc = await join();
		await vi.advanceTimersByTimeAsync(16000);
		expect(pc.restartIce).toHaveBeenCalledTimes(1);
	});

	test('explicit pool and attempt timeout settings remain effective', async () => {
		connection.disconnect();
		connection = new P2PConnection(
			session as unknown as CryptoSession,
			{
				icePoolSize: 2,
				offerTimeout: 5000
			},
			() => 'Local'
		);
		const connecting = connection.connect();
		socket = FakeSocket.instance;
		socket.onopen?.();
		socket.joined();
		await connecting;
		const pc = await join();
		expect(pc.configuration?.iceCandidatePoolSize).toBe(2);
		pc.connectionState = 'new';
		pc.onconnectionstatechange?.();
		await vi.advanceTimersByTimeAsync(6000);
		expect(pc.restartIce).toHaveBeenCalledTimes(1);
	});

	test.each(['new', 'connecting', 'disconnected'])(
		'a connection stalled in %s restarts even without a failed event',
		async (state) => {
			const pc = await join();
			pc.connectionState = state;
			pc.onconnectionstatechange?.();
			await vi.advanceTimersByTimeAsync(14999);
			expect(pc.restartIce).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1001);
			expect(pc.restartIce).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(17000);
			expect(pc.restartIce).toHaveBeenCalledTimes(2);
		}
	);

	test.each([
		{ strictDirect: false, allowRelayFallback: true },
		{ strictDirect: true, allowRelayFallback: true },
		{ strictDirect: false, allowRelayFallback: false }
	])('repeated stalls exhaust the restart budget (%j)', async (config) => {
		connection.disconnect();
		connection = new P2PConnection(session as unknown as CryptoSession, config, () => 'Local');
		const connecting = connection.connect();
		socket = FakeSocket.instance;
		socket.onopen?.();
		socket.joined();
		await connecting;
		const pc = await join();
		// Successful signaling authentication identifies the peer even when
		// ICE never connects; fallback must still use the relay hello proof.
		await socket.receive({
			type: 'answer',
			fromId: 'remote',
			data: {
				auth: { deviceId: 'remote-device', hmac: 'valid' },
				description: { type: 'answer', sdp: '' }
			}
		});
		pc.connectionState = 'new';
		pc.onconnectionstatechange?.();
		socket.send.mockClear();
		await vi.advanceTimersByTimeAsync(120000);
		expect(pc.restartIce).toHaveBeenCalledTimes(5);
		expect(pc.connectionState).toBe('closed');
		const relays = socket.send.mock.calls
			.map(([wire]) => JSON.parse(wire))
			.filter((message) => message.type === 'relay');
		const relayAllowed = !config.strictDirect && config.allowRelayFallback;
		expect(relays).toHaveLength(relayAllowed ? 1 : 0);
		if (relayAllowed) expect(relays[0].data).toEqual({ hello: '{}' });
		await vi.advanceTimersByTimeAsync(120000);
		expect(pc.restartIce).toHaveBeenCalledTimes(5);
		expect(vi.getTimerCount()).toBe(0);
	});

	test('connecting successfully cancels both the attempt deadline and pending restart', async () => {
		const pc = await join();
		pc.connectionState = 'new';
		pc.onconnectionstatechange?.();
		await vi.advanceTimersByTimeAsync(15000);
		pc.connectionState = 'connected';
		pc.onconnectionstatechange?.();
		await vi.advanceTimersByTimeAsync(120000);
		expect(pc.restartIce).not.toHaveBeenCalled();
		expect(pc.connectionState).toBe('connected');
		expect(vi.getTimerCount()).toBe(0);
	});

	test('replacing or disconnecting a stalled peer cancels its attempt deadline', async () => {
		const old = await join();
		old.connectionState = 'new';
		old.onconnectionstatechange?.();
		await vi.advanceTimersByTimeAsync(10000);
		const replacement = await join();
		replacement.connectionState = 'new';
		replacement.onconnectionstatechange?.();
		await vi.advanceTimersByTimeAsync(6000);
		expect(old.restartIce).not.toHaveBeenCalled();
		expect(replacement.restartIce).not.toHaveBeenCalled();
		connection.disconnect();
		await vi.advanceTimersByTimeAsync(120000);
		expect(replacement.restartIce).not.toHaveBeenCalled();
	});

	test('signaling progress cannot extend a stalled attempt', async () => {
		const pc = await join();
		pc.connectionState = 'new';
		pc.onconnectionstatechange?.();
		await vi.advanceTimersByTimeAsync(14900);
		await socket.receive({
			type: 'answer',
			fromId: 'remote',
			data: {
				auth: { deviceId: 'remote-device', hmac: 'valid' },
				description: { type: 'answer', sdp: '' }
			}
		});
		pc.connectionState = 'connecting';
		pc.onconnectionstatechange?.();
		await vi.advanceTimersByTimeAsync(1100);
		expect(pc.restartIce).toHaveBeenCalledTimes(1);
	});

	test('a restart that immediately connects leaves no attempt timer', async () => {
		const pc = await join();
		pc.connectionState = 'new';
		pc.onconnectionstatechange?.();
		pc.restartIce.mockImplementationOnce(() => {
			pc.connectionState = 'connected';
			pc.onconnectionstatechange?.();
		});
		await vi.advanceTimersByTimeAsync(16000);
		expect(pc.restartIce).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	test('an old queued close cannot remove a replacement; its own close still removes it', async () => {
		const disconnected = vi.fn();
		connection.onPeerDisconnected(disconnected);
		const old = await join();
		await verify(old);
		old.channels[0].close();
		const replacement = await join();
		await verify(replacement);
		old.onconnectionstatechange?.();
		expect(connection.getDirectPeers()).toEqual(['remote-device']);
		expect(replacement.connectionState).toBe('connected');
		expect(disconnected).not.toHaveBeenCalled();
		replacement.close();
		replacement.onconnectionstatechange?.();
		expect(connection.getDirectPeers()).toEqual([]);
		expect(disconnected).toHaveBeenCalledExactlyOnceWith('remote-device');
	});

	test('stale failure and media callbacks cannot restart or expose a replaced peer', async () => {
		const media = vi.fn();
		connection.onMediaChannel(media);
		const old = await join();
		await verify(old);
		const liveChannel = new FakeChannel('media-live');
		old.ondatachannel?.({ channel: liveChannel });
		expect(media).toHaveBeenCalledExactlyOnceWith('remote-device', 'live', liveChannel);
		media.mockClear();
		old.channels[0].close();
		await join();
		old.connectionState = 'failed';
		old.onconnectionstatechange?.();
		const channel = new FakeChannel('media-transfer');
		old.ondatachannel?.({ channel });
		await vi.advanceTimersByTimeAsync(1000);
		expect(old.restartIce).not.toHaveBeenCalled();
		expect(media).not.toHaveBeenCalled();
		expect(channel.readyState).toBe('closed');
	});

	test('a pending hello cannot register a peer after its connection was replaced', async () => {
		let finish!: (value: typeof hello) => void;
		session.acceptHello.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		const connected = vi.fn();
		connection.onPeerConnected(connected);
		const old = await join();
		old.channels[0].onmessage?.({ data: '{}' });
		await join();
		finish(hello);
		await vi.advanceTimersByTimeAsync(0);
		expect(connected).not.toHaveBeenCalled();
		expect(connection.getDirectPeers()).toEqual([]);
	});

	test('channel envelopes are opened against the verified device of that channel', async () => {
		const message = vi.fn();
		connection.onMessage(message);
		const pc = await join();
		await verify(pc);
		pc.channels[0].onmessage?.({ data: '{}' });
		await vi.advanceTimersByTimeAsync(0);
		expect(session.openMessage).toHaveBeenCalledWith(expect.anything(), hello.deviceId);
		expect(message).toHaveBeenCalledWith(expect.anything(), hello.deviceId);
	});

	describe('admission gate (PROTOCOL.md §3.8)', () => {
		test('a device that is not let in receives no messages, drafts, grants, or media', async () => {
			connection.setAdmission(() => false);
			session.generation = { g: 2, gid: 'generation-2' };
			const pc = await join();
			await verify(pc);
			// Our own hello goes out during the handshake; count only what follows.
			const sent = () => pc.channels.flatMap((c) => c.send.mock.calls).length;
			const afterHandshake = sent();
			connection.broadcast({ type: 'chat', content: 'secret' } as unknown as TypedP2PMessage);
			connection.broadcast({ type: 'typing', content: 'draft' } as unknown as TypedP2PMessage);
			await vi.advanceTimersByTimeAsync(0);
			expect(sent()).toBe(afterHandshake);
			expect(session.sealMessage).not.toHaveBeenCalled();
			expect(session.sealDraft).not.toHaveBeenCalled();
			expect(session.grantWireFor).not.toHaveBeenCalled();
			expect(connection.openMediaChannel(hello.deviceId, 'media-x')).toBeNull();
		});

		test('key grants from a device that is not let in are ignored', async () => {
			connection.setAdmission(() => false);
			const pc = await join();
			await verify(pc);
			session.openMessage.mockResolvedValueOnce({ type: 'rekey-grant' });
			pc.channels[0].onmessage?.({ data: '{}' });
			await vi.advanceTimersByTimeAsync(0);
			expect(session.handleRekeyGrant).not.toHaveBeenCalled();
		});

		test('admission notices still reach a waiting device, without a key grant', async () => {
			connection.setAdmission(() => false);
			session.generation = { g: 2, gid: 'generation-2' };
			const pc = await join();
			await verify(pc);
			await connection.sendAdmission(hello.deviceId, { type: 'admission', state: 'pending' });
			expect(session.sealAdmission).toHaveBeenCalledWith({ type: 'admission', state: 'pending' });
			expect(pc.channels[0].send).toHaveBeenCalledWith('{"hs":true}');
			expect(session.grantWireFor).not.toHaveBeenCalled();
		});

		test('once let in, the device gets its grant before the next message', async () => {
			let admitted = false;
			connection.setAdmission(() => admitted);
			session.generation = { g: 2, gid: 'generation-2' };
			const pc = await join();
			await verify(pc);
			admitted = true;
			connection.broadcast({ type: 'chat', content: 'welcome' } as unknown as TypedP2PMessage);
			await vi.advanceTimersByTimeAsync(0);
			expect(session.grantWireFor).toHaveBeenCalled();
		});
	});

	test('stale channel messages are ignored, including decryption already in progress', async () => {
		const message = vi.fn();
		connection.onMessage(message);
		const old = await join();
		await verify(old);
		let finish!: (body: { type: string; text: string }) => void;
		session.openMessage.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		old.channels[0].onmessage?.({ data: '{}' });
		old.channels[0].close();
		await join();
		finish({ type: 'chat', text: 'late' });
		old.channels[1].onmessage?.({ data: '{}' });
		await vi.advanceTimersByTimeAsync(0);
		expect(message).not.toHaveBeenCalled();
		expect(session.openMessage).toHaveBeenCalledTimes(1);
	});

	test('negotiation and candidate authentication finishing after replacement sends nothing', async () => {
		const old = await join();
		let finish!: (auth: string) => void;
		const pendingAuth = new Promise<string>((resolve) => (finish = resolve));
		session.signalingAuth.mockReturnValue(pendingAuth);
		const negotiation = old.onnegotiationneeded?.();
		const candidate = old.onicecandidate?.({ candidate: { toJSON: () => ({}) } });
		await join();
		socket.send.mockClear();
		finish('auth');
		await Promise.all([negotiation, candidate]);
		await vi.advanceTimersByTimeAsync(100);
		expect(socket.send).not.toHaveBeenCalled();
	});

	async function rejoin(pc: FakePeerConnection) {
		pc.restartIce.mockImplementation(() => void pc.onnegotiationneeded?.());
		pc.setLocalDescription.mockImplementation(async () => {
			pc.signalingState = 'have-local-offer';
		});
		pc.setRemoteDescription.mockImplementation(async () => {
			pc.signalingState = 'stable';
		});
		socket.close();
		const repair = connection.reconnectSignaling();
		socket = FakeSocket.instance;
		socket.onopen?.();
		await socket.receive({ type: 'room-joined', yourId: 'replacement', peers: ['remote'] });
		await vi.advanceTimersByTimeAsync(100);
		await repair;
	}

	const answer = {
		type: 'answer',
		fromId: 'remote',
		data: {
			auth: { deviceId: 'remote-device', hmac: 'valid' },
			description: { type: 'answer', sdp: '' }
		}
	};

	test('a disconnected PC with a still-open chat is replaced on rejoin', async () => {
		const pc = await join();
		await verify(pc);
		pc.connectionState = 'disconnected';
		pc.onconnectionstatechange?.();
		expect(pc.channels[0].readyState).toBe('open');
		await rejoin(pc);
		expect(pc.connectionState).toBe('closed');
		expect(pc.restartIce).not.toHaveBeenCalled();
		expect(FakePeerConnection.instances).toHaveLength(2);
	});

	test.each(['rejected', 'timeout'])(
		'a retained offer gets one fresh pair on %s',
		async (failure) => {
			const pc = await join();
			await verify(pc);
			await rejoin(pc);
			expect(pc.signalingState).toBe('have-local-offer');
			if (failure === 'rejected') {
				pc.setRemoteDescription.mockRejectedValueOnce(new Error('remote transport replaced'));
				await socket.receive(answer);
			} else await vi.advanceTimersByTimeAsync(15000);
			expect(pc.connectionState).toBe('closed');
			expect(FakePeerConnection.instances).toHaveLength(2);
			const fresh = FakePeerConnection.instances[1];
			await verify(fresh);
			await vi.advanceTimersByTimeAsync(30000);
			expect(FakePeerConnection.instances).toHaveLength(2);
			expect(connection.getDirectPeers()).toEqual(['remote-device']);
		}
	);

	test('another signaling loss cancels the retained offer deadline', async () => {
		const pc = await join();
		await verify(pc);
		await rejoin(pc);
		socket.close();
		await vi.advanceTimersByTimeAsync(30000);
		expect(connection.getDirectPeers()).toEqual(['remote-device']);
		expect(FakePeerConnection.instances).toEqual([pc]);
	});

	test('a retained pair offers under the new signaling identity', async () => {
		const pc = await join();
		await verify(pc);
		await rejoin(pc);
		expect(session.signalingAuth).toHaveBeenCalledWith('replacement');
		expect(socket.send.mock.calls.map(([wire]) => JSON.parse(wire))).toContainEqual(
			expect.objectContaining({ type: 'offer', targetId: 'remote' })
		);
		await socket.receive(answer);
		await vi.advanceTimersByTimeAsync(30000);
		expect(FakePeerConnection.instances).toEqual([pc]);
		expect(connection.getDirectPeers()).toEqual(['remote-device']);
	});

	test('callbacks on a rekeyed live peer use its current clientId', async () => {
		const pc = await join();
		await verify(pc);
		await socket.receive({ type: 'peer-left', clientId: 'remote' });
		await socket.receive({
			type: 'offer',
			fromId: 'remote-reconnected',
			data: {
				auth: { deviceId: 'remote-device', hmac: 'valid' },
				description: { type: 'offer', sdp: '' }
			}
		});
		pc.connectionState = 'disconnected';
		pc.onconnectionstatechange?.();
		expect(connection.getDirectPeers()).toEqual(['remote-device']);
		socket.send.mockClear();
		await pc.onnegotiationneeded?.();
		await pc.onicecandidate?.({ candidate: { toJSON: () => ({}) } });
		await vi.advanceTimersByTimeAsync(100);
		expect(socket.send.mock.calls.map(([wire]) => JSON.parse(wire).targetId)).toEqual([
			'remote-reconnected',
			'remote-reconnected'
		]);
		pc.close();
		pc.onconnectionstatechange?.();
		expect(connection.getDirectPeers()).toEqual([]);
	});

	test('an answer pending remote description is discarded after peer replacement', async () => {
		const old = await join();
		let finish!: () => void;
		old.setRemoteDescription.mockImplementationOnce(
			() => new Promise<void>((resolve) => (finish = resolve))
		);
		await socket.receive({
			type: 'offer',
			fromId: 'remote',
			data: {
				auth: { deviceId: 'remote-device', hmac: 'valid' },
				description: { type: 'offer', sdp: '' }
			}
		});
		socket.close();
		const reconnecting = connection.reconnectSignaling();
		socket = FakeSocket.instance;
		socket.onopen?.();
		socket.joined();
		await reconnecting;
		await join();
		socket.send.mockClear();
		finish();
		await vi.advanceTimersByTimeAsync(100);
		expect(socket.send).not.toHaveBeenCalled();
		expect(old.setLocalDescription).not.toHaveBeenCalled();
	});

	test('replacement cancels an already scheduled ICE restart', async () => {
		const old = await join();
		old.connectionState = 'failed';
		old.onconnectionstatechange?.();
		await join();
		await vi.advanceTimersByTimeAsync(1000);
		expect(old.restartIce).not.toHaveBeenCalled();
	});

	test('an outbound hello finishing after replacement is not sent to its old channel', async () => {
		const old = await join();
		let finish!: (wire: string) => void;
		session.makeHello.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		old.channels[0].onopen?.();
		await vi.advanceTimersByTimeAsync(0);
		await join();
		finish('{}');
		await vi.advanceTimersByTimeAsync(0);
		expect(old.channels[0].send).not.toHaveBeenCalled();
	});

	test('a reliable media offer waits for the preceding hello verification', async () => {
		const pc = await join();
		const message = vi.fn();
		connection.onMessage(message);
		let finish!: (value: typeof hello) => void;
		session.acceptHello.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		pc.channels[0].onmessage?.({ data: '{"t":"hs"}' });
		await vi.advanceTimersByTimeAsync(0);
		pc.channels[0].onmessage?.({ data: '{"t":"msg","g":1}' });
		await vi.advanceTimersByTimeAsync(0);
		finish(hello);
		await vi.advanceTimersByTimeAsync(0);
		expect(session.acceptHello).toHaveBeenCalledTimes(1);
		expect(message).toHaveBeenCalledExactlyOnceWith(
			{ type: 'chat', text: 'hello' },
			'remote-device'
		);
	});

	test('a reliable media offer waits for the preceding grant adoption', async () => {
		const pc = await join();
		await verify(pc);
		const message = vi.fn();
		connection.onMessage(message);
		let adopted = false;
		let finish!: () => void;
		session.handleRekeyGrant.mockImplementationOnce(
			() =>
				new Promise<string>(
					(resolve) =>
						(finish = () => {
							adopted = true;
							resolve('adopted');
						})
				)
		);
		session.openMessage.mockImplementation(async (envelope?: { t: string }) => {
			if (envelope?.t === 'hs') return { type: 'rekey-grant', text: '' };
			if (!adopted) throw new Error('unknown generation 2 from remote-device');
			return { type: 'media-offer', text: 'attachment' };
		});
		session.canReadGeneration.mockImplementation(() => adopted);
		pc.channels[0].onmessage?.({ data: '{"t":"hs"}' });
		await vi.advanceTimersByTimeAsync(0);
		pc.channels[0].onmessage?.({ data: '{"t":"msg","g":2}' });
		await vi.advanceTimersByTimeAsync(0);
		finish();
		await vi.advanceTimersByTimeAsync(0);
		expect(message).toHaveBeenCalledExactlyOnceWith(
			{ type: 'media-offer', text: 'attachment' },
			'remote-device'
		);
		expect(session.makeRekeyRequestWire).not.toHaveBeenCalled();
	});

	test('after adopting a generation, send its grant before a media offer to that peer', async () => {
		const pc = await join();
		await verify(pc);
		pc.channels[0].send.mockClear();
		session.generation = { g: 2, gid: 'generation-2' };
		let finish!: (wire: string) => void;
		session.grantWireFor.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		connection.sendToPeer('remote-device', { type: 'media-offer' } as TypedP2PMessage);
		await vi.advanceTimersByTimeAsync(0);
		expect(pc.channels[0].send).not.toHaveBeenCalled();
		finish('{"type":"rekey-grant"}');
		await vi.advanceTimersByTimeAsync(0);
		expect(pc.channels[0].send.mock.calls.map(([wire]) => JSON.parse(wire).type)).toEqual([
			'rekey-grant',
			'media-offer'
		]);
	});

	test('concurrent reliable sends keep sealing and transmission in the same order', async () => {
		const pc = await join();
		await verify(pc);
		pc.channels[0].send.mockClear();
		let finish!: (wire: string) => void;
		session.sealMessage.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		connection.sendToPeer('remote-device', { type: 'media-offer' } as TypedP2PMessage);
		await vi.advanceTimersByTimeAsync(0);
		connection.sendToPeer('remote-device', { type: 'media-abort' } as TypedP2PMessage);
		await vi.advanceTimersByTimeAsync(0);
		expect(pc.channels[0].send).not.toHaveBeenCalled();
		finish('{"type":"media-offer"}');
		await vi.advanceTimersByTimeAsync(0);
		expect(pc.channels[0].send.mock.calls.map(([wire]) => JSON.parse(wire).type)).toEqual([
			'media-offer',
			'media-abort'
		]);
	});

	test('minting blocks reliable media until the grant is sent, while drafts remain independent', async () => {
		const pc = await join();
		await verify(pc);
		pc.channels[0].send.mockClear();
		session.mintGeneration.mockImplementation(async () => {
			session.generation = { g: 2, gid: 'generation-2' };
		});
		let finish!: (wire: string) => void;
		session.grantWireFor.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		const mint = connection.mintAndBroadcastGrant();
		await vi.advanceTimersByTimeAsync(0);
		connection.sendToPeer('remote-device', { type: 'media-offer' } as TypedP2PMessage);
		connection.sendToPeer('remote-device', { type: 'typing' } as TypedP2PMessage);
		await vi.advanceTimersByTimeAsync(0);
		expect(pc.channels[0].send).not.toHaveBeenCalled();
		expect(pc.channels[1].send).toHaveBeenCalledExactlyOnceWith('{"type":"typing"}');
		finish('{"type":"rekey-grant"}');
		await mint;
		await vi.advanceTimersByTimeAsync(0);
		expect(pc.channels[0].send.mock.calls.map(([wire]) => JSON.parse(wire).type)).toEqual([
			'rekey-grant',
			'media-offer'
		]);
	});

	test('disconnect cancels a pending grant and reliable bodies queued behind it', async () => {
		const pc = await join();
		await verify(pc);
		pc.channels[0].send.mockClear();
		let finish!: (wire: string) => void;
		session.grantWireFor.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		const grant = connection.broadcastGrant();
		await vi.advanceTimersByTimeAsync(0);
		connection.sendToPeer('remote-device', { type: 'media-offer' } as TypedP2PMessage);
		connection.disconnect();
		finish('{"type":"rekey-grant"}');
		await grant;
		await vi.advanceTimersByTimeAsync(0);
		expect(pc.channels[0].send).not.toHaveBeenCalled();
		expect(session.sealMessage).not.toHaveBeenCalled();
	});

	test('receive queue has a count limit and drops pending work on teardown', async () => {
		const pc = await join();
		await verify(pc);
		const message = vi.fn();
		connection.onMessage(message);
		let finish!: (body: { type: string; text: string }) => void;
		session.openMessage.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		pc.channels[0].onmessage?.({ data: '{}' });
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			for (let i = 0; i < 513; i++) pc.channels[0].onmessage?.({ data: '{}' });
			expect(connection.getDirectPeers()).toEqual([]);
			expect(pc.connectionState).toBe('closed');
			finish({ type: 'media-offer', text: 'late' });
			await vi.advanceTimersByTimeAsync(0);
			expect(session.openMessage).toHaveBeenCalledTimes(1);
			expect(message).not.toHaveBeenCalled();
		} finally {
			warning.mockRestore();
		}
	});

	test('receive queue rejects an oversized frame before crypto work', async () => {
		const pc = await join();
		await verify(pc);
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			pc.channels[0].onmessage?.({ data: 'x'.repeat(32 * 1024 * 1024 + 1) });
			expect(pc.connectionState).toBe('closed');
			expect(session.openMessage).not.toHaveBeenCalled();
		} finally {
			warning.mockRestore();
		}
	});

	test('a failed recipient does not prevent broadcast delivery to healthy peers', async () => {
		await socket.receive({ type: 'room-joined', yourId: 'local', peers: ['first', 'second'] });
		const [first, second] = FakePeerConnection.instances;
		session.acceptHello.mockResolvedValueOnce({ ...hello, deviceId: 'first-device' });
		await verify(first);
		session.acceptHello.mockResolvedValueOnce({ ...hello, deviceId: 'second-device' });
		await verify(second);
		second.channels[0].send.mockClear();
		first.channels[0].send.mockImplementationOnce(() => {
			throw new Error('send buffer full');
		});
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			connection.broadcast({ type: 'chat' } as TypedP2PMessage);
			await vi.advanceTimersByTimeAsync(0);
			expect(second.channels[0].send).toHaveBeenCalledExactlyOnceWith('{"type":"chat"}');
		} finally {
			warning.mockRestore();
		}
	});

	test('awaiting reliable sends preserves every page of a 500-page history', async () => {
		const pc = await join();
		await verify(pc);
		pc.channels[0].send.mockClear();
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			for (let page = 0; page < 500; page++) {
				await connection.sendToPeer('remote-device', {
					type: 'sync-response',
					roomId: 'room',
					messages: [],
					timestamp: page
				});
			}
			await vi.advanceTimersByTimeAsync(0);
			expect(pc.channels[0].send).toHaveBeenCalledTimes(500);
			expect(warning).not.toHaveBeenCalled();
		} finally {
			warning.mockRestore();
		}
	});

	test('real crypto consumes a delayed grant before its media body and still rejects replay', async () => {
		vi.useRealTimers();
		vi.stubGlobal('indexedDB', new IDBFactory());
		const key = createRoomKey();
		const sender = await CryptoSession.create('real-crypto', key);
		const receiver = await CryptoSession.create('real-crypto', key);
		const binding = { label: 'hello-v4' as const, fields: ['', ''] };
		await sender.acceptHello(await receiver.makeHello('Receiver', binding), binding);
		connection.disconnect();
		connection = new P2PConnection(receiver, {}, () => 'Receiver');
		const connecting = connection.connect();
		socket = FakeSocket.instance;
		socket.onopen?.();
		socket.joined();
		await connecting;
		socket.onmessage?.({
			data: JSON.stringify({ type: 'room-joined', yourId: 'local', peers: ['remote'] })
		});
		await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(1));
		const pc = FakePeerConnection.instances.at(-1)!;
		const connected = vi.fn();
		connection.onPeerConnected(connected);
		pc.channels[0].onmessage?.({ data: await sender.makeHello('Sender', binding) });
		await vi.waitFor(() => expect(connected).toHaveBeenCalled());
		await sender.mintGeneration();
		const grant = await sender.grantWireFor(receiver.deviceId, 0);
		const wire = await sender.sealMessage({ type: 'media-offer', transferId: 'real-transfer' });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const adopt = receiver.handleRekeyGrant.bind(receiver);
		vi.spyOn(receiver, 'handleRekeyGrant').mockImplementationOnce(async (body) => {
			await gate;
			return adopt(body);
		});
		const message = vi.fn();
		connection.onMessage(message);
		pc.channels[0].onmessage?.({ data: grant });
		pc.channels[0].onmessage?.({ data: wire });
		await vi.waitFor(() => expect(receiver.handleRekeyGrant).toHaveBeenCalled());
		expect(message).not.toHaveBeenCalled();
		release();
		await vi.waitFor(() => expect(message).toHaveBeenCalledTimes(1));
		expect(message).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'media-offer', transferId: 'real-transfer' }),
			sender.deviceId
		);
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			pc.channels[0].onmessage?.({ data: wire });
			await vi.waitFor(() => expect(warning).toHaveBeenCalled());
			expect(String(warning.mock.calls[0][1])).toMatch(/replayed envelope/);
			expect(message).toHaveBeenCalledTimes(1);
		} finally {
			warning.mockRestore();
		}
	});

	test('a slow receiver retains a full 500-page history burst until crypto catches up', async () => {
		const pc = await join();
		await verify(pc);
		const message = vi.fn();
		connection.onMessage(message);
		let finish!: (body: { type: string; text: string }) => void;
		session.openMessage.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		pc.channels[0].onmessage?.({ data: '{}' });
		const page = JSON.stringify({ t: 'msg', g: 1, c: 'x'.repeat(48 * 1024) });
		for (let i = 0; i < 500; i++) pc.channels[0].onmessage?.({ data: page });
		expect(connection.getDirectPeers()).toEqual(['remote-device']);
		finish({ type: 'sync-response', text: 'first page' });
		await vi.advanceTimersByTimeAsync(0);
		expect(message).toHaveBeenCalledTimes(501);
	});

	test.each(['closed', 'send error'])(
		'eligible chat still uses a verified relay when direct has %s',
		async (failure) => {
			const pc = await join();
			await verify(pc);
			await socket.receive({ type: 'relay', fromId: 'remote', data: { hello: '{}' } });
			socket.send.mockClear();
			if (failure === 'closed') pc.channels[0].close();
			else
				pc.channels[0].send.mockImplementationOnce(() => {
					throw new Error('send buffer full');
				});
			const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				await connection.sendToPeer('remote-device', { type: 'chat' } as TypedP2PMessage);
				expect(socket.send).toHaveBeenCalledTimes(1);
				expect(JSON.parse(socket.send.mock.calls[0][0])).toMatchObject({
					type: 'relay',
					targetId: 'remote'
				});
			} finally {
				warning.mockRestore();
			}
		}
	);

	test('direct send failure never relays a media offer', async () => {
		const pc = await join();
		await verify(pc);
		await socket.receive({ type: 'relay', fromId: 'remote', data: { hello: '{}' } });
		socket.send.mockClear();
		pc.channels[0].send.mockImplementationOnce(() => {
			throw new Error('send buffer full');
		});
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			await connection.sendToPeer('remote-device', { type: 'media-offer' } as TypedP2PMessage);
			expect(socket.send).not.toHaveBeenCalled();
		} finally {
			warning.mockRestore();
		}
	});

	test('a candidate cannot overtake authentication of the preceding offer', async () => {
		let finish!: (valid: boolean) => void;
		session.verifySignalingAuth.mockImplementationOnce(
			() => new Promise((resolve) => (finish = resolve))
		);
		const auth = { deviceId: 'remote-device', hmac: 'valid' };
		await socket.receive({
			type: 'offer',
			fromId: 'remote',
			data: { auth, description: { type: 'offer', sdp: '' } }
		});
		await socket.receive({
			type: 'ice-candidate',
			fromId: 'remote',
			data: { auth, candidate: { candidate: 'host-candidate' } }
		});
		finish(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(FakePeerConnection.instances).toHaveLength(1);
		expect(FakePeerConnection.instances[0].addIceCandidate).toHaveBeenCalledExactlyOnceWith({
			candidate: 'host-candidate'
		});
	});

	test('same-device tabs have complementary roles when their local offers collide', async () => {
		const left = await join();
		left.signalingState = 'have-local-offer';
		const other = new P2PConnection(session as unknown as CryptoSession, {}, () => 'Other tab');
		const opening = other.connect();
		const otherSocket = FakeSocket.instance;
		otherSocket.onopen?.();
		otherSocket.joined();
		await opening;
		try {
			await otherSocket.receive({ type: 'room-joined', yourId: 'remote', peers: ['local'] });
			const right = FakePeerConnection.instances.at(-1)!;
			right.signalingState = 'have-local-offer';
			const data = {
				auth: { deviceId: session.deviceId, hmac: 'valid' },
				description: { type: 'offer', sdp: '' }
			};
			await socket.receive({ type: 'offer', fromId: 'remote', data });
			await otherSocket.receive({ type: 'offer', fromId: 'local', data });
			expect(
				left.setRemoteDescription.mock.calls.length + right.setRemoteDescription.mock.calls.length
			).toBe(1);
			expect(session.verifySignalingAuth).toHaveBeenCalledTimes(2);
		} finally {
			other.disconnect();
		}
	});

	test('disconnect cancels authentication and signaling queued behind it', async () => {
		let finish!: (valid: boolean) => void;
		session.verifySignalingAuth.mockImplementationOnce(
			() => new Promise((resolve) => (finish = resolve))
		);
		const data = {
			auth: { deviceId: 'remote-device', hmac: 'valid' },
			description: { type: 'offer', sdp: '' }
		};
		await socket.receive({ type: 'offer', fromId: 'remote', data });
		await socket.receive({ type: 'offer', fromId: 'another', data });
		connection.disconnect();
		finish(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(FakePeerConnection.instances).toHaveLength(0);
		expect(session.verifySignalingAuth).toHaveBeenCalledTimes(1);
	});

	test('authentication from an obsolete socket cannot act on a newly joined peer', async () => {
		let finish!: (valid: boolean) => void;
		session.verifySignalingAuth.mockImplementationOnce(
			() => new Promise((resolve) => (finish = resolve))
		);
		await socket.receive({
			type: 'offer',
			fromId: 'remote',
			data: {
				auth: { deviceId: 'remote-device', hmac: 'valid' },
				description: { type: 'offer', sdp: '' }
			}
		});
		socket.close();
		const reconnecting = connection.reconnectSignaling();
		socket = FakeSocket.instance;
		socket.onopen?.();
		socket.joined();
		await reconnecting;
		const replacement = await join();
		finish(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(FakePeerConnection.instances).toHaveLength(1);
		expect(replacement.setRemoteDescription).not.toHaveBeenCalled();
	});

	test('queued candidates still require authentication', async () => {
		const pc = await join();
		const data = {
			auth: { deviceId: 'remote-device', hmac: 'valid' },
			candidate: { candidate: 'host-candidate' }
		};
		session.verifySignalingAuth.mockResolvedValueOnce(false);
		await socket.receive({ type: 'ice-candidate', fromId: 'remote', data });
		expect(pc.addIceCandidate).not.toHaveBeenCalled();
		await socket.receive({ type: 'ice-candidate', fromId: 'remote', data });
		expect(pc.addIceCandidate).toHaveBeenCalledExactlyOnceWith(data.candidate);
		expect(session.verifySignalingAuth).toHaveBeenCalledTimes(2);
	});

	test('signaling overflow closes its socket without disrupting an established direct peer', async () => {
		const pc = await join();
		await verify(pc);
		let finish!: (valid: boolean) => void;
		session.verifySignalingAuth.mockImplementationOnce(
			() => new Promise((resolve) => (finish = resolve))
		);
		const data = {
			auth: { deviceId: 'new-device', hmac: 'valid' },
			description: { type: 'offer', sdp: '' }
		};
		await socket.receive({ type: 'offer', fromId: 'new-remote', data });
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			for (let i = 0; i < 128; i++)
				socket.onmessage?.({ data: JSON.stringify({ type: 'offer', fromId: 'new-remote', data }) });
			expect(connection.isWebSocketConnected()).toBe(false);
			expect(connection.getDirectPeers()).toEqual(['remote-device']);
			finish(true);
			await vi.advanceTimersByTimeAsync(0);
			expect(FakePeerConnection.instances).toHaveLength(1);
		} finally {
			warning.mockRestore();
		}
	});

	test.each(['signaling', 'transport'])(
		'a departed peer is removed even with chat open (%s lost first)',
		async (first) => {
			const pc = await join();
			await verify(pc);
			const disconnected = vi.fn();
			connection.onPeerDisconnected(disconnected);
			const leave = () => socket.receive({ type: 'peer-left', clientId: 'remote' });
			const loseTransport = () => {
				pc.connectionState = 'disconnected';
				pc.onconnectionstatechange?.();
			};
			if (first === 'signaling') await leave();
			else loseTransport();
			expect(disconnected).not.toHaveBeenCalled();
			expect(pc.channels[0].readyState).toBe('open');
			if (first === 'signaling') loseTransport();
			else await leave();
			expect(connection.getDirectPeers()).toEqual([]);
			expect(disconnected).toHaveBeenCalledExactlyOnceWith('remote-device');
		}
	);

	test('signaling loss keeps a verified channel until chat closes', async () => {
		const pc = await join();
		await verify(pc);
		const disconnected = vi.fn();
		connection.onPeerDisconnected(disconnected);
		await socket.receive({ type: 'peer-left', clientId: 'remote' });
		socket.close();
		const repair = connection.reconnectSignaling();
		socket = FakeSocket.instance;
		socket.onopen?.();
		socket.joined();
		await repair;
		expect(pc.connectionState).toBe('connected');
		expect(connection.getDirectPeers()).toEqual(['remote-device']);
		expect(disconnected).not.toHaveBeenCalled();
		pc.channels[0].close();
		pc.channels[0].onclose?.();
		expect(disconnected).toHaveBeenCalledExactlyOnceWith('remote-device');
	});

	test('outgoing candidate authentication cannot put ICE ahead of its local offer', async () => {
		const pc = await join();
		socket.send.mockClear();
		let finish!: (auth: string) => void;
		session.signalingAuth.mockImplementationOnce(
			() => new Promise((resolve) => (finish = resolve))
		);
		const offer = pc.onnegotiationneeded?.();
		await vi.advanceTimersByTimeAsync(0);
		const candidate = pc.onicecandidate?.({
			candidate: { toJSON: () => ({ candidate: 'host-candidate' }) }
		});
		await vi.advanceTimersByTimeAsync(0);
		finish('auth');
		await Promise.all([offer, candidate]);
		await vi.advanceTimersByTimeAsync(100);
		expect(socket.send.mock.calls.map(([wire]) => JSON.parse(wire).type)).toEqual([
			'offer',
			'ice-candidate'
		]);
	});

	test('different device IDs keep their original collision ordering', async () => {
		session.deviceId = 'z-device';
		const pc = await join();
		pc.signalingState = 'have-local-offer';
		await socket.receive({
			type: 'offer',
			fromId: 'remote',
			data: {
				auth: { deviceId: 'a-device', hmac: 'valid' },
				description: { type: 'offer', sdp: '' }
			}
		});
		// Our clientId sorts first, but the distinct deviceId remains the authority.
		expect(pc.setRemoteDescription).not.toHaveBeenCalled();
		expect(session.verifySignalingAuth).toHaveBeenCalledExactlyOnceWith(
			'a-device',
			'remote',
			'valid'
		);
	});

	test('a rejected offer cannot create a peer or poison later authenticated signaling', async () => {
		session.verifySignalingAuth.mockResolvedValueOnce(false);
		const offer = {
			type: 'offer',
			fromId: 'remote',
			data: {
				auth: { deviceId: 'remote-device', hmac: 'valid' },
				description: { type: 'offer', sdp: '' }
			}
		};
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			await socket.receive(offer);
			expect(FakePeerConnection.instances).toHaveLength(0);
			await socket.receive(offer);
			expect(FakePeerConnection.instances).toHaveLength(1);
			expect(FakePeerConnection.instances[0].setRemoteDescription).toHaveBeenCalledTimes(1);
		} finally {
			warning.mockRestore();
		}
	});

	test('oversized signaling is rejected before authentication', async () => {
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			socket.onmessage?.({ data: 'x'.repeat(2 * 1024 * 1024 + 1) });
			await vi.advanceTimersByTimeAsync(0);
			expect(connection.isWebSocketConnected()).toBe(false);
			expect(session.verifySignalingAuth).not.toHaveBeenCalled();
		} finally {
			warning.mockRestore();
		}
	});
});
