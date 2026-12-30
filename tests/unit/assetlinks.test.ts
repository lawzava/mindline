import { expect, test } from 'vitest';
import { GET } from '../../src/routes/.well-known/assetlinks.json/+server';

const path = '/.well-known/assetlinks.json';

test('mindline.chat delegates only to the signed Mindline Android app', async () => {
	const response = await GET({ url: new URL(path, 'https://mindline.chat') });
	expect(response.status).toBe(200);
	expect(response.headers.get('content-type')).toBe('application/json');
	expect(await response.json()).toEqual([
		{
			relation: ['delegate_permission/common.handle_all_urls'],
			target: {
				namespace: 'android_app',
				package_name: 'de.wellick.n.apps.mindline',
				sha256_cert_fingerprints: [
					'DC:8A:6E:C5:61:30:1F:D4:36:6E:F8:70:A0:22:C6:DC:8D:54:34:4C:25:9A:FF:41:D4:F7:85:D0:EF:93:9B:71'
				]
			}
		}
	]);
});

test.each(['https://chat.example.org', 'http://mindline.chat', 'https://mindline.chat:8443'])(
	'%s does not delegate links',
	async (origin) => {
		const response = await GET({ url: new URL(path, origin) });
		expect(response.status).toBe(404);
		expect(await response.text()).toBe('');
	}
);
