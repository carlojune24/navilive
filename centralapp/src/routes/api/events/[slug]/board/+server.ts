import { json } from '@sveltejs/kit';
import { boardState } from '$lib/server/boardfeed';
import { authEvent } from '$lib/server/station';

/**
 * The full marshal board, plus the cursor it is current to. A phone fetches it when it opens, when it falls too far behind
 * the patch stream, and on a slow safety poll; in between the stream sends only what changed (see lib/server/boardfeed.ts).
 * One computation serves every phone that asks together.
 */
export const GET = async ({ params, request }) => {
	const e = await authEvent(params.slug, request);
	const { snap, cursor } = await boardState(e.id);
	// per request: each phone sets its clock offset from it
	return json({ ...snap, cursor, serverMs: Date.now() });
};
