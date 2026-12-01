import { error } from '@sveltejs/kit';
import { q } from '$lib/server/db';

// Public: the Champions podium background. ?v=<time> changes with the image, so it can be cached for a year.
export const GET = async ({ params }) => {
	const rows = await q<{ mime: string; data: Buffer }>('select b.mime, b.data from event_champions_bg b join events e on e.id=b.event_id where e.slug=$1', [params.slug]);
	if (!rows[0]) error(404, 'No background');
	return new Response(new Uint8Array(rows[0].data), {
		headers: {
			'content-type': rows[0].mime,
			'cache-control': 'public, max-age=31536000, immutable',
			'x-content-type-options': 'nosniff',
			'content-security-policy': "default-src 'none'; sandbox"
		}
	});
};
