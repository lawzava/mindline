import type { KemIdentity } from './identity';
import { generateKemSeed, kemKeypair } from './kem';

export { kemKeypair };

export function createKemIdentity(): KemIdentity {
	const seed = generateKemSeed();
	return { publicKey: kemKeypair(seed).publicKey, seed };
}
