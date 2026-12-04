/**
 * A checkpoint the runner went IN at but was never tapped OUT of is closed by the system: OUT = their first arrival at a
 * later station on their course, minus the gap (the event's Auto OUT gap, default 1 s). Start and finish are never closed (the Start OUT is a hand-off of its own,
 * nothing follows the finish). Pure: the server stores the result as OUT reads (source 'auto') and recomputes it on every change.
 */
export type CourseStop = { id: number; kind: string };
export type AutoRead = { station_id: number; read_at_ms: number; out?: boolean };

export function autoOuts(course: CourseStop[], reads: AutoRead[], gapMs = 1000): { station_id: number; read_at_ms: number }[] {
	const arrival = new Map<number, number>(); // first IN or WAIT per station
	const hasOut = new Set<number>();
	for (const r of reads) {
		if (r.out) hasOut.add(r.station_id);
		else arrival.set(r.station_id, Math.min(arrival.get(r.station_id) ?? Infinity, r.read_at_ms));
	}
	const outs: { station_id: number; read_at_ms: number }[] = [];
	course.forEach((s, i) => {
		const at = arrival.get(s.id);
		if (s.kind !== 'checkpoint' || at === undefined || hasOut.has(s.id)) return;
		const next = Math.min(...course.slice(i + 1).map((n) => arrival.get(n.id) ?? Infinity).filter((t) => t > at));
		if (Number.isFinite(next) && next - gapMs > at) outs.push({ station_id: s.id, read_at_ms: next - gapMs });
	});
	return outs;
}
