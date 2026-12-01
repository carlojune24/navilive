import { error } from '@sveltejs/kit';
import { loadWall } from '$lib/server/wall';

// The checkpoints display screen (a second TV): the same runner as the finish wall display, with the checkpoints they went through.
export const load = async ({ params }) => {
	const w = await loadWall(params.slug);
	if (!w) error(404, 'Event not found');
	return { slug: params.slug, ...w };
};
