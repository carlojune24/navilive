import { patchesSince, subscribePatches, boardState } from '$lib/server/boardfeed';
import { authEvent } from '$lib/server/station';

/**
 * Sends each marshal phone what changed on the board, as it happens: one `data:` line of JSON per patch (see lib/boardDelta.ts).
 * A phone that reconnects sends the cursor of the last patch it has (Last-Event-ID) and gets only the ones it missed; if that is too
 * old, or from before a restart, it is told to fetch the full board (`{"k":"resync"}`).
 * Read with fetch rather than EventSource so the event key travels in the Authorization header, not the URL (which nginx logs).
 */
export const GET = async ({ params, request }) => {
	const e = await authEvent(params.slug, request);
	const enc = new TextEncoder();
	const cursor = request.headers.get('last-event-id');
	let off = () => {};
	let beat: ReturnType<typeof setInterval>;
	let closed = false;
	const stop = () => ((closed = true), off(), clearInterval(beat));
	const stream = new ReadableStream({
		async start(ctl) {
			const send = (s: string) => {
				try {
					ctl.enqueue(enc.encode(s));
				} catch {
					/* closed */
				}
			};
			send(': open\n\n');
			beat = setInterval(() => send(': hb\n\n'), 15000);
			request.signal.addEventListener('abort', stop);
			try {
				await boardState(e.id); // the feed is current before anything is replayed
			} catch {
				return send('data: {"k":"resync"}\n\n'); // the phone fetches the board itself, and retries
			}
			if (closed) return;
			// replay and subscribe in one tick: a patch can neither be missed nor sent twice
			const missed = patchesSince(e.id, cursor);
			if (!missed) send('data: {"k":"resync"}\n\n');
			else for (const p of missed) send(`data: ${JSON.stringify({ k: 'patch', ...p })}\n\n`);
			off = subscribePatches(e.id, (p) => send(`data: ${JSON.stringify({ k: 'patch', ...p })}\n\n`));
		},
		cancel: stop
	});
	return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
};
