import { beforeEach, describe, expect, test, vi } from 'vitest';
import { get } from 'svelte/store';
import { createDeviceIdentity, type DeviceIdentity } from '$lib/crypto/identity';
import {
	founderRoomId,
	signRosterOp,
	signVoucher,
	type RosterAction,
	type RosterLink
} from '$lib/p2p/roster';
import { AdmissionController, admission, NEW_ROOM_KEY } from '$lib/p2p/admission';

vi.mock('$app/environment', () => ({ browser: true }));

const memory = new Map<string, string>();
vi.stubGlobal('localStorage', {
	getItem: (k: string) => memory.get(k) ?? null,
	setItem: (k: string, v: string) => memory.set(k, String(v)),
	removeItem: (k: string) => memory.delete(k),
	clear: () => memory.clear()
});
const session = new Map<string, string>();
vi.stubGlobal('sessionStorage', {
	getItem: (k: string) => session.get(k) ?? null,
	setItem: (k: string, v: string) => session.set(k, String(v)),
	removeItem: (k: string) => session.delete(k)
});

let founder: DeviceIdentity;
let bob: DeviceIdentity;
let mallory: DeviceIdentity;
let roomId: string;
let salt: string;

function controller(self: DeviceIdentity, connected: string[] = []) {
	const conn = {
		sendAdmission: vi.fn(async () => {}),
		sendToPeer: vi.fn(async () => {}),
		broadcast: vi.fn(() => 1),
		getConnectedPeers: vi.fn(() => connected)
	};
	const hooks = { onAdmitted: vi.fn(), onSelfAdmitted: vi.fn(), rekey: vi.fn() };
	const ctl = new AdmissionController({
		roomId,
		deviceId: self.deviceId,
		sign: (fields: RosterLink & { device: string; action: RosterAction; salt?: string }) =>
			signRosterOp(self, roomId, fields),
		vouch: (fields: { device: string; basis: number; epoch: number }) =>
			signVoucher(self, roomId, fields),
		conn,
		...hooks
	});
	return { ctl, conn, hooks };
}

type Notice = { type: string; state: string; roster: unknown[] };
const lastNotice = (conn: { sendAdmission: { mock: { calls: unknown[][] } } }) =>
	conn.sendAdmission.mock.calls.at(-1) as unknown as [string, Notice];

beforeEach(async () => {
	founder ??= await createDeviceIdentity();
	bob ??= await createDeviceIdentity();
	mallory ??= await createDeviceIdentity();
	({ roomId, salt } = await founderRoomId(founder.spki));
	memory.clear();
	session.clear();
});

async function foundedByFounder() {
	session.set(NEW_ROOM_KEY, JSON.stringify({ roomId, salt }));
	const made = controller(founder);
	await made.ctl.load();
	return made;
}

type RosterMessage = { type: 'roster'; ops: unknown[]; vouchers?: unknown[] };
const lastRoster = (conn: { broadcast: { mock: { calls: unknown[][] } } }) =>
	conn.broadcast.mock.calls.at(-1)![0] as RosterMessage;

/** The founder hosts, Bob is a member, and members may let people in. */
async function roomWhereMembersAdmit() {
	const host = await foundedByFounder();
	await host.ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct');
	await host.ctl.admit(bob.deviceId);
	await host.ctl.setMembersAdmit(true);
	const hostChain = lastRoster(host.conn);
	memory.clear(); // Bob is another device with its own storage
	const member = controller(bob);
	await member.ctl.load();
	await member.ctl.handleMessage(hostChain, founder.deviceId);
	return { host, member };
}

describe('members letting people in', () => {
	test('a member lets a waiting device in, and the host confirms it into the roster', async () => {
		const { host, member } = await roomWhereMembersAdmit();
		const carol = await createDeviceIdentity();
		expect(await member.ctl.onVerifiedPeer(carol.deviceId, 'Carol', 'direct')).toBe(false);
		expect(get(admission).pending.has(carol.deviceId)).toBe(true);

		await member.ctl.admit(carol.deviceId);
		expect(member.ctl.isAdmitted(carol.deviceId)).toBe(true);
		expect(lastNotice(member.conn)[1].state).toBe('admitted');
		expect(member.hooks.rekey).toHaveBeenCalled();
		const vouched = lastRoster(member.conn);
		expect(vouched.vouchers).toHaveLength(1);

		// Carol reaches the host too; the host hears of the voucher and writes
		// her into the chain itself.
		await host.ctl.onVerifiedPeer(carol.deviceId, 'Carol', 'direct');
		await host.ctl.handleMessage(vouched, bob.deviceId);
		expect(host.ctl.isAdmitted(carol.deviceId)).toBe(true);
		const confirmed = lastRoster(host.conn).ops as { device: string; action: string }[];
		expect(confirmed.at(-1)).toMatchObject({ device: carol.deviceId, action: 'admit' });
	});

	test('the host confirms only devices that are actually here, not made-up ids', async () => {
		const { host, member } = await roomWhereMembersAdmit();
		const ghost = await createDeviceIdentity();
		await member.ctl.onVerifiedPeer(ghost.deviceId, 'Ghost', 'direct');
		await member.ctl.admit(ghost.deviceId);
		const before = lastRoster(host.conn).ops.length;
		// The host has never seen this device: it stays a voucher, not a chain entry.
		await host.ctl.handleMessage(lastRoster(member.conn), bob.deviceId);
		expect(host.ctl.isAdmitted(ghost.deviceId)).toBe(true);
		expect(lastRoster(host.conn).ops.length).toBe(before);
	});

	test('without the host allowing it, a member cannot let anyone in', async () => {
		const host = await foundedByFounder();
		await host.ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct');
		await host.ctl.admit(bob.deviceId);
		const chain = lastRoster(host.conn);
		memory.clear();
		const member = controller(bob);
		await member.ctl.load();
		await member.ctl.handleMessage(chain, founder.deviceId);
		const carol = await createDeviceIdentity();
		await member.ctl.onVerifiedPeer(carol.deviceId, 'Carol', 'direct');
		expect(get(admission).pending.has(carol.deviceId)).toBe(false);
		await expect(member.ctl.admit(carol.deviceId)).rejects.toThrow();
		expect(member.ctl.isAdmitted(carol.deviceId)).toBe(false);
	});

	test('when the host turns it off, unconfirmed admissions end and keys rotate', async () => {
		const { host, member } = await roomWhereMembersAdmit();
		const carol = await createDeviceIdentity();
		await member.ctl.onVerifiedPeer(carol.deviceId, 'Carol', 'direct');
		await member.ctl.admit(carol.deviceId);
		member.hooks.rekey.mockClear();
		// The host never saw the voucher before turning member admission off.
		await host.ctl.setMembersAdmit(false);
		await member.ctl.handleMessage(lastRoster(host.conn), founder.deviceId);
		expect(member.ctl.isAdmitted(carol.deviceId)).toBe(false);
		expect(member.hooks.rekey).toHaveBeenCalled();
	});
});

describe('admission controller', () => {
	test('a room this device created starts approving with it as the only member', async () => {
		const { ctl } = await foundedByFounder();
		expect(ctl.isAdmitted(founder.deviceId)).toBe(true);
		expect(ctl.isAdmitted(bob.deviceId)).toBe(false);
		expect(get(admission).approving).toBe(true);
		expect(get(admission).self).toBe('in');
	});

	test('a legacy room (no founder anchor) stays open and sends no notices', async () => {
		roomId = 'legacy-room-1';
		const { ctl, conn } = controller(founder);
		await ctl.load();
		expect(await ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct')).toBe(true);
		expect(conn.sendAdmission).not.toHaveBeenCalled();
	});

	test('a verified name refresh only changes an existing waiting request', async () => {
		const { ctl, conn, hooks } = await foundedByFounder();
		await ctl.onVerifiedPeer(bob.deviceId, 'Anonymous', 'direct');
		ctl.renameWaitingPeer(bob.deviceId, ' Robin ');
		expect(get(admission).pending.get(bob.deviceId)).toEqual({
			name: 'Robin',
			transport: 'direct'
		});
		expect(ctl.isAdmitted(bob.deviceId)).toBe(false);
		expect(hooks.onAdmitted).not.toHaveBeenCalled();
		expect(conn.sendAdmission).toHaveBeenCalledTimes(1);
		ctl.onPeerGone(bob.deviceId);
		ctl.renameWaitingPeer(bob.deviceId, 'Bob');
		expect(get(admission).pending.size).toBe(0);
	});

	test('a newcomer waits; letting them in tells them with the roster and rotates keys', async () => {
		const { ctl, conn, hooks } = await foundedByFounder();
		expect(await ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct')).toBe(false);
		expect(get(admission).pending.get(bob.deviceId)?.name).toBe('Bob');
		expect(lastNotice(conn)[1].state).toBe('pending');

		await ctl.admit(bob.deviceId);
		expect(ctl.isAdmitted(bob.deviceId)).toBe(true);
		expect(get(admission).pending.has(bob.deviceId)).toBe(false);
		expect(lastNotice(conn)[1].state).toBe('admitted');
		expect(conn.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'roster' }));
		expect(hooks.onAdmitted).toHaveBeenCalledWith(bob.deviceId, 'direct');
		expect(hooks.rekey).toHaveBeenCalled();

		const again = controller(founder).ctl;
		await again.load();
		expect(again.isAdmitted(bob.deviceId)).toBe(true);
	});

	test('the joining side is let in only by a roster anchored to the founder', async () => {
		const host = await foundedByFounder();
		await host.ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct');
		memory.clear(); // the joiner is another device with its own storage
		const joiner = controller(bob);
		await joiner.ctl.load();
		expect(joiner.ctl.isAdmitted(founder.deviceId)).toBe(false);

		// A stranger's own "roster" admitting Bob proves nothing.
		const founding = await signRosterOp(mallory, roomId, {
			seq: 0,
			prev: '',
			device: '*',
			action: 'approve',
			salt
		});
		const fake = [founding];
		await joiner.ctl.handleMessage(
			{ type: 'admission', state: 'admitted', roster: fake },
			mallory.deviceId
		);
		expect(get(admission).self).not.toBe('in');
		expect(joiner.ctl.isAdmitted(mallory.deviceId)).toBe(false);

		await joiner.ctl.handleMessage(lastNotice(host.conn)[1], founder.deviceId);
		expect(get(admission).self).toBe('waiting');
		await host.ctl.admit(bob.deviceId);
		await joiner.ctl.handleMessage(lastNotice(host.conn)[1], founder.deviceId);
		expect(get(admission).self).toBe('in');
		expect(joiner.ctl.isAdmitted(founder.deviceId)).toBe(true);
		expect(joiner.hooks.onSelfAdmitted).toHaveBeenCalledWith(founder.deviceId);
	});

	test.each(['before', 'after'])(
		'a guest welcomes the host only on approval when hello arrives %s the pending roster',
		async (order) => {
			const host = await foundedByFounder();
			await host.ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct');
			memory.clear();
			const guest = controller(bob, [founder.deviceId]);
			await guest.ctl.load();
			const pending = () => guest.ctl.handleMessage(lastNotice(host.conn)[1], founder.deviceId);
			if (order === 'after') {
				await pending();
				// A full guest queue must not crowd out an already admitted host.
				for (let i = 0; i < 20; i++)
					await guest.ctl.onVerifiedPeer(`waiting-${i}`, 'Waiting', 'direct');
			}
			expect(await guest.ctl.onVerifiedPeer(founder.deviceId, 'Host', 'direct')).toBe(false);
			if (order === 'before') await pending();
			expect(guest.hooks.onAdmitted).not.toHaveBeenCalled();

			await host.ctl.admit(bob.deviceId);
			await guest.ctl.handleMessage(lastRoster(host.conn), founder.deviceId);
			expect(guest.hooks.onAdmitted).toHaveBeenCalledWith(founder.deviceId, 'direct');
			await guest.ctl.handleMessage(lastNotice(host.conn)[1], founder.deviceId);
			expect(guest.hooks.onAdmitted).toHaveBeenCalledTimes(1);

			await host.ctl.remove(bob.deviceId);
			await guest.ctl.handleMessage(lastNotice(host.conn)[1], founder.deviceId);
			expect(get(admission).self).toBe('removed');
			expect(guest.hooks.onAdmitted).toHaveBeenCalledTimes(1);
		}
	);

	test('removing a member tells them, and forces a new key', async () => {
		const { ctl, conn, hooks } = await foundedByFounder();
		await ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct');
		await ctl.admit(bob.deviceId);
		hooks.rekey.mockClear();
		await ctl.remove(bob.deviceId);
		expect(ctl.isAdmitted(bob.deviceId)).toBe(false);
		expect(lastNotice(conn)[1].state).toBe('removed');
		expect(hooks.rekey).toHaveBeenCalled();
	});

	test('a removal learned from another member also forces a new key', async () => {
		const host = await foundedByFounder();
		await host.ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct');
		await host.ctl.admit(bob.deviceId);
		memory.clear(); // another device with its own storage
		const carol = await createDeviceIdentity();
		await host.ctl.onVerifiedPeer(carol.deviceId, 'Carol', 'direct');
		await host.ctl.admit(carol.deviceId);
		const other = controller(bob, [carol.deviceId]);
		await other.ctl.load();
		await other.ctl.handleMessage(lastNotice(host.conn)[1], founder.deviceId);
		await host.ctl.remove(carol.deviceId);
		other.hooks.rekey.mockClear();
		const broadcast = host.conn.broadcast.mock.calls.at(-1) as unknown as [{ ops: unknown[] }];
		await other.ctl.handleMessage({ type: 'roster', ops: broadcast[0].ops }, founder.deviceId);
		expect(other.hooks.rekey).toHaveBeenCalled();
		// Re-sending the same chain changes nothing and mints nothing.
		other.hooks.rekey.mockClear();
		await other.ctl.handleMessage({ type: 'roster', ops: broadcast[0].ops }, founder.deviceId);
		expect(other.hooks.rekey).not.toHaveBeenCalled();
	});

	test('notices from non-members cannot mark this device denied or removed', async () => {
		const host = await foundedByFounder();
		await host.ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct');
		await host.ctl.admit(bob.deviceId);
		memory.clear(); // the joiner is another device with its own storage
		const joiner = controller(bob);
		await joiner.ctl.load();
		await joiner.ctl.handleMessage(lastNotice(host.conn)[1], founder.deviceId);
		await joiner.ctl.handleMessage(
			{ type: 'admission', state: 'removed', roster: [] },
			mallory.deviceId
		);
		await joiner.ctl.handleMessage(
			{ type: 'admission', state: 'denied', roster: [] },
			mallory.deviceId
		);
		expect(get(admission).self).toBe('in');
	});

	test('a turned-away device stays dismissed for the session, and waiting prompts are capped', async () => {
		const { ctl } = await foundedByFounder();
		await ctl.onVerifiedPeer(mallory.deviceId, 'Mallory', 'direct');
		await ctl.deny(mallory.deviceId);
		ctl.onPeerGone(mallory.deviceId);
		await ctl.onVerifiedPeer(mallory.deviceId, 'Mallory', 'direct');
		expect(get(admission).pending.has(mallory.deviceId)).toBe(false);

		for (let i = 0; i < 12; i++) {
			const d = await createDeviceIdentity();
			await ctl.onVerifiedPeer(d.deviceId, `Guest ${i}`, 'direct');
		}
		expect(get(admission).pending.size).toBeLessThanOrEqual(5);
	});

	test('a peer flooding notices is throttled', async () => {
		const host = await foundedByFounder();
		await host.ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct');
		memory.clear();
		const joiner = controller(bob);
		await joiner.ctl.load();
		for (let i = 0; i < 30; i++) {
			await joiner.ctl.handleMessage(
				{ type: 'admission', state: 'pending', roster: [] },
				mallory.deviceId
			);
		}
		// Mallory's budget is spent; the host's notice still gets through.
		await joiner.ctl.handleMessage(lastNotice(host.conn)[1], founder.deviceId);
		expect(get(admission).self).toBe('waiting');
		expect(joiner.ctl.throttled(mallory.deviceId)).toBe(true);
		expect(joiner.ctl.throttled(founder.deviceId)).toBe(false);
	});

	test('members are sent the chain on connect, over any transport', async () => {
		const { ctl, conn } = await foundedByFounder();
		await ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'direct');
		await ctl.admit(bob.deviceId);
		await ctl.onVerifiedPeer(bob.deviceId, 'Bob', 'relay');
		expect(conn.sendToPeer).toHaveBeenCalledWith(
			bob.deviceId,
			expect.objectContaining({ type: 'roster' })
		);
	});

	test('the host can open the room and close it again', async () => {
		const { ctl, conn } = await foundedByFounder();
		await ctl.setApproving(false);
		expect(get(admission).approving).toBe(false);
		expect(ctl.isAdmitted(bob.deviceId)).toBe(true);
		await ctl.setApproving(true);
		expect(get(admission).approving).toBe(true);
		expect(ctl.isAdmitted(bob.deviceId)).toBe(false);
		expect(conn.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'roster' }));
	});
});
