/**
 * Rate-limits a "something changed" ping for one SSE stream: the first call sends at once, every call within `ms`
 * after it collapses into one trailing send. A burst of taps (or heartbeats) then costs each listener one refetch
 * per `ms` instead of one per change. `stop` clears the pending timer when the stream closes.
 */
export function coalesce(send: () => void, ms: number) {
	let wait: ReturnType<typeof setTimeout> | undefined;
	let pending = false;
	const ping = () => {
		if (wait) return void (pending = true);
		send();
		wait = setTimeout(() => {
			wait = undefined;
			if (pending) (pending = false), ping();
		}, ms);
	};
	return { ping, stop: () => clearTimeout(wait) };
}
