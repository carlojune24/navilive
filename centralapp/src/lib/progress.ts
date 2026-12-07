// Who has reached which station, per category, and who skipped one. Pure, so it is unit-tested.

export type CourseStation = { id: number; name: string; kind: string };
export type ProgressState = 'not-started' | 'on-course' | 'finished';
export type ProgressRow = {
	bib: string;
	name: string;
	state: ProgressState;
	rank: number | null;
	time: number | null; // official elapsed time once finished, null until then
	start: number | null; // the start the race time is measured from (gun or own), null if unknown
	at: (number | null)[]; // first arrival (ms, clock time) at each course station, null = not reached yet
	by: (string | null)[]; // who tagged that first read (marshal name or laptop), per course station
	src: (string | null)[]; // how that read got in (rfid, marshal, station_manual, admin_manual, override), per course station
	dwell?: (number | null)[]; // time from IN to OUT, per course station; only when the runner has an OUT tap
	waits?: (number | null)[]; // marshal wait taken off the total, per course station; only when the runner waited somewhere
	last: string | null; // the furthest station reached
	missed: string[]; // course stations with no read although the runner has a read at a later one
	division?: string; // teams only: Men, Women or Mix, from the members' genders
	penalty?: number; // time penalty (ms), included in `time`
	wait?: number; // wait time (ms), already taken off `time`
};

const KIND_RANK: Record<string, number> = { start: 0, checkpoint: 1, finish: 2 };

/** The course when nothing is configured: start stations, then checkpoints in the order they were added, then finish. */
export function defaultCourse<T extends { id: number; kind: string; ord?: number }>(stations: T[]): T[] {
	return [...stations].sort((a, b) => (KIND_RANK[a.kind] ?? 1) - (KIND_RANK[b.kind] ?? 1) || (a.ord ?? 0) - (b.ord ?? 0) || a.id - b.id);
}

/** A configured course (list of station ids in order) turned into stations; unknown ids are dropped. null/empty = the default. */
export function resolveCourse(stations: CourseStation[], ids: number[] | null | undefined): CourseStation[] {
	const ordered = defaultCourse(stations as (CourseStation & { ord?: number })[]);
	if (!ids || !ids.length) return ordered;
	const byId = new Map(stations.map((s) => [s.id, s]));
	const picked = ids.map((id) => byId.get(id)).filter((s): s is CourseStation => !!s);
	return picked.length ? picked : ordered;
}

export type Person = {
	bib: string;
	name: string;
	start: number | null;
	finished: boolean;
	rank: number | null;
	time: number | null;
	first: Map<number, number>; // station id -> first valid read (ms)
	by?: Map<number, string>; // station id -> device id of that read
	src?: Map<number, string>; // station id -> how that read got in
	dwell?: Map<number, number>; // station id -> ms from IN to OUT (marshal OUT taps)
	waits?: Map<number, number>; // station id -> ms of marshal wait credited there
	division?: string;
	penalty?: number;
	wait?: number;
};

export function buildProgress(course: CourseStation[], people: Person[]): ProgressRow[] {
	const rows = people.map((p): ProgressRow => {
		const at = course.map((s) => p.first.get(s.id) ?? null);
		let furthest = -1;
		at.forEach((t, i) => t !== null && (furthest = i));
		// a finished runner is judged against the whole course, even if the finish station is not on a custom course
		const upTo = p.finished ? course.length - 1 : furthest;
		const missed = course.filter((s, i) => i < upTo && at[i] === null && !(s.kind === 'start' && p.start !== null)).map((s) => s.name);
		const state: ProgressState = p.finished ? 'finished' : furthest >= 0 || p.start !== null ? 'on-course' : 'not-started';
		return { bib: p.bib, name: p.name, state, rank: p.rank, time: p.time, start: p.start, at, by: course.map((s) => p.by?.get(s.id) ?? null), src: course.map((s) => p.src?.get(s.id) ?? null), last: furthest >= 0 ? course[furthest].name : null, missed, ...(p.dwell?.size ? { dwell: course.map((s) => p.dwell!.get(s.id) ?? null) } : {}), ...(p.waits?.size ? { waits: course.map((s) => p.waits!.get(s.id) ?? null) } : {}), ...(p.division ? { division: p.division } : {}), ...(p.penalty ? { penalty: p.penalty } : {}), ...(p.wait ? { wait: p.wait } : {}) };
	});
	const order = (r: ProgressRow) => (r.state === 'finished' ? 0 : r.state === 'on-course' ? 1 : 2);
	const furthestIndex = (r: ProgressRow) => r.at.reduce<number>((m, t, i) => (t !== null ? i : m), -1);
	const arrival = (r: ProgressRow) => r.at[furthestIndex(r)] ?? Infinity;
	return rows.sort((a, b) => {
		if (order(a) !== order(b)) return order(a) - order(b);
		if (a.state === 'finished') return (a.rank ?? 1e9) - (b.rank ?? 1e9);
		if (a.state === 'on-course') return furthestIndex(b) - furthestIndex(a) || arrival(a) - arrival(b) || a.bib.localeCompare(b.bib, undefined, { numeric: true });
		return a.bib.localeCompare(b.bib, undefined, { numeric: true });
	});
}

/** A station's split (ms). The start: the start run, race start to the start's check out (its dwell already runs from r.start).
 *  Any other station: its check in minus the last earlier check in (the start counts as r.start, what the race time runs from). */
export function stationSplit(course: CourseStation[], r: Pick<ProgressRow, 'at' | 'start' | 'dwell'>, i: number): number | null {
	const isStart = (j: number) => course[j].kind === 'start';
	if (isStart(i)) return r.dwell?.[i] ?? null;
	const t = r.at[i];
	if (t === null) return null;
	for (let j = i - 1; j >= 0; j--) {
		const from = isStart(j) ? (r.start ?? r.at[j]) : r.at[j];
		if (from !== null) return Math.max(0, t - from);
	}
	return r.start === null ? null : Math.max(0, t - r.start);
}

export type OutRow ={ bib: string; name: string; category: string; last: string; lastAt: number; raceMs: number | null };

/**
 * For the sweeper: who is still out there. `out` = seen on course but not finished, longest silent first.
 * `noRead` = not one read since their start (a gun start makes everyone "on course"), so most likely never ran.
 */
export function stillOut(cats: { name: string; course: CourseStation[]; progress: ProgressRow[] }[]) {
	const out: OutRow[] = [];
	const noRead: { bib: string; name: string; category: string }[] = [];
	for (const c of cats) {
		const anyStarted = c.progress.some((r) => r.state !== 'not-started');
		for (const r of c.progress) {
			if (r.state === 'finished') continue;
			const i = r.at.reduce<number>((m, t, k) => (t !== null ? k : m), -1);
			if (i >= 0 && c.course[i]?.kind !== 'start') {
				out.push({ bib: r.bib, name: r.name, category: c.name, last: c.course[i].name, lastAt: r.at[i]!, raceMs: r.start !== null ? r.at[i]! - r.start : null });
			} else if (r.state === 'on-course' || anyStarted) noRead.push({ bib: r.bib, name: r.name, category: c.name });
		}
	}
	out.sort((a, b) => a.lastAt - b.lastAt);
	return { out, noRead };
}
