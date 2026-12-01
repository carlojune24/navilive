import { coalesce } from '$lib/coalesce';
import { subscribe } from '$lib/server/live';
import { authEvent } from '$lib/server/station';

/**
 * Pings the marshal page the instant anything changes (a read, a void, a gun), so it refetches /board at once.
 * Read with fetch rather than EventSource so the event key travels in the Authorization header, not the URL (which nginx logs).
 */
export const GET = async ({ params, request }) => {
	const e = await authEvent(params.slug, request);
	const enc = new TextEncoder();
	let off = () => {};
	let beat: ReturnType<typeof setInterval>;
	let burst: ReturnType<typeof coalesce> | undefined;
	const stop = () => (off(), clearInterval(beat), burst?.stop());
	const stream = new ReadableStream({
		start(ctl) {
			const send = (s: string) => {
				try {
					ctl.enqueue(enc.encode(s));
				} catch {
					/* closed */
				}
			};
			send(': open\n\n');
			// a wave of taps is a burst of pings: one refetch per phone per 250 ms, the first one at once
			burst = coalesce(() => send('data: update\n\n'), 250);
			off = subscribe((id) => id === e.id && burst!.ping());
			beat = setInterval(() => send(': hb\n\n'), 15000);
			request.signal.addEventListener('abort', stop);
		},
		cancel: stop
	});
	return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
};
