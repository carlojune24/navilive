import { error } from '@sveltejs/kit';
import { q } from '$lib/server/db';

const KEY = /^rk_[A-Za-z0-9_-]{4,200}$/;

/**
 * The marshal page as a home-screen app: opened from the Home Screen it runs with no browser bars. An app added on an
 * iPhone gets its own storage, empty of the key the browser had, so the key rides in start_url (the same key-in-link the
 * organizer already sends; the page strips it from the address bar). Anything that does not look like a key is dropped.
 */
export const GET = async ({ params, url }) => {
	const [ev] = await q<{ name: string }>('select name from events where slug=$1', [params.slug]);
	if (!ev) error(404, 'Event not found');
	const k = url.searchParams.get('k') ?? '';
	const base = `/m/${encodeURIComponent(params.slug)}`;
	const manifest = {
		name: `Race Marshal · ${ev.name}`,
		short_name: 'Marshal',
		start_url: KEY.test(k) ? `${base}?k=${encodeURIComponent(k)}` : base,
		scope: base,
		display: 'fullscreen',
		display_override: ['fullscreen', 'standalone'],
		orientation: 'any',
		background_color: '#101116',
		theme_color: '#101116',
		icons: [{ src: '/marshal-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }]
	};
	return new Response(JSON.stringify(manifest), { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'no-store' } });
};
