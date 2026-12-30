import { json } from '@sveltejs/kit';

export function GET({ url }: { url: URL }) {
	if (url.origin !== 'https://mindline.chat') return new Response(null, { status: 404 });

	return json([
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
}
