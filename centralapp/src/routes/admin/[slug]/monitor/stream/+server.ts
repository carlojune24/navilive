import { error } from '@sveltejs/kit';
import { coalesce } from '$lib/coalesce';
import { q } from '$lib/server/db';
import { subscribeMonitor } from '$lib/server/live';

// Server-sent events for the admin monitor: a ping whenever a station laptop or marshal phone beats or a read arrives for this event.
export const GET = async ({ params, request }) => {
	const [ev] = await q<{ id: number }>('select id from events where slug=$1', [params.slug]);
	if (!ev) error(404, 'Event not found');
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
			send('retry: 2000\n\n: open\n\n');
			// 15+ phones beating and tapping would ping several times a second: one refetch a second is plenty for a monitor
			burst = coalesce(() => send('data: update\n\n'), 1000);
			off = subscribeMonitor((id) => id === ev.id && burst!.ping());
			beat = setInterval(() => send(': hb\n\n'), 20000);
			request.signal.addEventListener('abort', stop);
		},
		cancel: stop
	});
	return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' } });
};
