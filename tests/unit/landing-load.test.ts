import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';

const loaded = vi.hoisted(() => vi.fn());
const admissionLoaded = vi.hoisted(() => vi.fn());
vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/p2p/admission', async (original) => {
	admissionLoaded();
	return original();
});
vi.mock('@noble/post-quantum/hybrid.js', async (original) => {
	loaded();
	return original();
});

test('opening the device identity needs no hybrid KEM until a room requests it', async () => {
	await import('$lib/stores/lock');
	const { getOrCreateIdentity, getOrCreateKemIdentity } = await import('$lib/crypto/keystore');
	await getOrCreateIdentity();
	expect(admissionLoaded).not.toHaveBeenCalled();
	expect(loaded).not.toHaveBeenCalled();
	expect((await getOrCreateKemIdentity()).publicKey).toHaveLength(1216);
	expect(loaded).toHaveBeenCalledOnce();
	await import('$lib/p2p/admission');
	expect(admissionLoaded).toHaveBeenCalledOnce();
});
