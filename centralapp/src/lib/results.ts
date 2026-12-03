// Pure ranking logic: no DB, so it is unit-tested. The server feeds it rows.
import { DEFAULT_BRACKETS, DEFAULT_CONFIG, resolveOptions, type CategoryOptions } from './awardcfg';
import { buildProgress, resolveCourse, type CourseStation, type Person, type ProgressRow } from './progress';
import { WAIT_DEFAULTS, waitCredit, type WaitCfg } from './marshal';

export type { CourseStation, ProgressRow } from './progress';

export { DEFAULT_BRACKETS, parseBrackets, type Bracket } from './awardcfg';

export type Mode = 'gun' | 'own';
export type P = {
	id: number;
	bib: string;
	name: string;
	category_id: number | null;
	batch_id?: number | null;
	gender?: string;
	age?: number | null;
	extra?: Record<string, string>;
	photo?: number | null; // when the winner photo was last changed (ms), null = none
	finishOverride?: number | null; // admin-corrected finish clock time (epoch ms); replaces the finish reads
	penaltyMs?: number; // time penalty set by the organizer, added to the total time
	waitMs?: number; // wait time set by the organizer (held on course), taken off the total time
	members?: { id: number; name: string; gender?: string; age?: number | null }[]; // relay/duo: the runners of this team
};
export type S = { id: number; name: string; kind: string; ord: number };
// out: a marshal OUT tap (the runner checked out of the station). Timing never uses it; it only gives the time spent there
// wait: a marshal WAIT tap (the runner queued at the station); it is their arrival there, and the IN after it ends the wait
export type R = { pid: number; station_id: number; read_at_ms: number; device_id?: string; source?: string; out?: boolean; wait?: boolean };
export type Split = { station: string; elapsed: number; dwell?: number }; // dwell: ms from IN to OUT at that checkpoint
export type Row = {
	rank: number | null;
	bib: string;
	name: string;
	time: number | null;
	finishAt: number | null;
	splits: Split[];
	gender: string;
	age: number | null;
	extra: Record<string, string>;
	photo: number | null;
	overridden?: boolean;
	penalty?: number; // ms already included in `time`
	wait?: number; // ms already taken off `time`
	members?: { name: string }[]; // relay/duo: the team's runners (the team finishes on its first finish read)
};
export type Winner = { place: number; bib: string; name: string; time: number; detail?: string; photo?: number | null; members?: { name: string }[] };
export type Award = { key: string; name: string; winners: Winner[] };
export type Cat = {
	id: number;
	name: string;
	rows: Row[];
	started: number;
	total: number;
	awards: Award[];
	places: number;
	course: CourseStation[]; // the stations this category passes, in order
	progress: ProgressRow[]; // everyone in the category and how far they have got
	gunMs: number | null; // when the category's clock started (null = not started yet)
	gunManual: boolean; // true when the organizer pressed Start on the live board
	rankBy: 'elapsed' | 'chip' | 'finish'; // how the order was decided
	provisional?: boolean; // some of the category is not released yet: released runners show times but no places
	held?: number; // finishers kept off the public board until the organizer releases them
	badStart: number; // finish read or override is at or before the start time, so no time: the start was probably corrected wrongly
	noStart: number; // crossed the finish but cannot be timed: no start read and no gun for their group
	underway: boolean; // someone already has a counted checkpoint or finish read, so the clock can no longer be started
	readGuns: Record<string, number>; // clocks nobody started ('c<id>' category, 'b<id>' batch): running from the first Start read
	recent?: { bib: string; name: string }[]; // the latest across the finish line, newest first (live board's Latest finishers)
};

const DEFAULT_OPTIONS = (catId: number) => resolveOptions({ places: 3, brackets: DEFAULT_BRACKETS, exclusive: false }, DEFAULT_CONFIG, catId);

/** A runner's gender for the awards. A team (duo, relay) with both men and women is mixed ('X'); a team of one gender
 *  takes it; otherwise the gender on the participant row. */
export function teamGender(p: Pick<P, 'gender' | 'members'>): string {
	const g = new Set((p.members ?? []).map((m) => m.gender).filter((x) => x === 'M' || x === 'F'));
	if (g.size === 2) return 'X';
	// members' genders win over the team row's (a team row can carry a stale or wrong gender)
	return g.size === 1 ? [...g][0]! : p.gender || '';
}
export const genderLabel = (g: string) => (g === 'X' ? 'Mixed' : g);
/** A runner's age for the age groups. A team (duo, relay) uses the average of its members' ages, in whole years
 *  (rounded down, like a birthday not reached yet), so it lands in exactly one bracket. If any member's age is
 *  missing, the age on the team row is used instead. */
export function teamAge(p: Pick<P, 'age' | 'members'>): number | null {
	const ages = (p.members ?? []).map((m) => m.age);
	if (ages.length && ages.every((a): a is number => typeof a === 'number' && Number.isFinite(a))) return Math.floor(ages.reduce((s, a) => s + a, 0) / ages.length);
	return p.age ?? null;
}
/** A team's division for the boards ('Men', 'Women', 'Mix'); a solo runner or a team with no member genders has none. */
export function divisionOf(p: Pick<P, 'gender' | 'members'>): string | undefined {
	if (!p.members?.length) return undefined;
	return ({ M: 'Men', F: 'Women', X: 'Mix' } as Record<string, string>)[teamGender(p)];
}
/** "DUO - MIX" for a team with a division, else the category name. */
export const categoryLabel = (category: string, division?: string) => (division ? `${category} - ${division}` : category);

/** `rows` are the category's finishers, already ranked. Which awards exist is decided by `o` (the organizer's ticks). */
export function buildAwards(rows: Row[], o: CategoryOptions): Award[] {
	const win = (r: Row, place: number, detail?: string): Winner => ({ place, bib: r.bib, name: r.name, time: r.time!, photo: r.photo, ...(detail ? { detail } : {}), ...(r.members?.length ? { members: r.members } : {}) });
	const top = (list: Row[], n = o.places): Winner[] => list.slice(0, n).map((r, i) => win(r, i + 1));
	// "exclusive": an Overall, Men, Women or Mixed winner keeps that prize only; age-group, youngest/oldest and custom
	// awards go to the next runner or team. Men/Women/Mixed themselves skip only the Overall podium.
	const podium = new Set(o.overall ? rows.slice(0, o.places).map((r) => r.bib) : []);
	const free = (list: Row[]) => (o.exclusive ? list.filter((r) => !podium.has(r.bib)) : list);
	const out: Award[] = [];

	if (o.overall && rows.length) out.push({ key: 'overall', name: 'Overall', winners: top(rows) });
	for (const [g, label, on] of [['M', 'Men Overall', o.men], ['F', 'Women Overall', o.women], ['X', 'Mixed Overall', o.mixed]] as const) {
		if (!on) continue;
		const list = rows.filter((r) => r.gender === g);
		// a single-gender category would just repeat Overall, unless the organizer wants it shown anyway or there is no Overall
		if (list.length && (o.showSingleGender || !o.overall || list.length < rows.length) && free(list).length) out.push({ key: g, name: label, winners: top(free(list)) });
	}
	for (const a of out) for (const w of a.winners) podium.add(w.bib);

	const anyGender = rows.some((r) => r.gender);
	for (const gr of o.groups) {
		const inAge = (r: Row) => r.age !== null && r.age >= gr.min && r.age <= gr.max;
		const add = (key: string, name: string, list: Row[]) => {
			list = free(list);
			if (list.length) out.push({ key, name, winners: top(list) });
		};
		if (gr.men) add(`M:${gr.label}`, `Men ${gr.label}`, rows.filter((r) => r.gender === 'M' && inAge(r)));
		if (gr.women) add(`F:${gr.label}`, `Women ${gr.label}`, rows.filter((r) => r.gender === 'F' && inAge(r)));
		if (gr.mixed) add(`X:${gr.label}`, `Mixed ${gr.label}`, rows.filter((r) => r.gender === 'X' && inAge(r)));
		// everyone in the bracket: when asked for, or (legacy) when nobody in the category has a gender
		if (gr.all === true || (gr.all === undefined && !anyGender)) add(`A:${gr.label}`, gr.label, rows.filter(inAge));
	}

	const aged = free(rows).filter((r) => r.age !== null);
	if (o.youngest && aged.length) {
		const r = [...aged].sort((a, b) => a.age! - b.age! || a.time! - b.time!)[0];
		out.push({ key: 'youngest', name: 'Youngest finisher', winners: [win(r, 1, `age ${r.age}`)] });
	}
	if (o.oldest && aged.length) {
		const r = [...aged].sort((a, b) => b.age! - a.age! || a.time! - b.time!)[0];
		out.push({ key: 'oldest', name: 'Oldest finisher', winners: [win(r, 1, `age ${r.age}`)] });
	}

	for (const c of o.customs) {
		const want = c.value.toLowerCase();
		const list = free(rows).filter(
			(r) =>
				(!c.gender || r.gender === c.gender) &&
				(c.ageMin === null || (r.age !== null && r.age >= c.ageMin)) &&
				(c.ageMax === null || (r.age !== null && r.age <= c.ageMax)) &&
				(!c.field || (r.extra[c.field] ?? '').trim().toLowerCase() === want)
		);
		if (list.length) out.push({ key: `custom:${c.id}`, name: c.name, winners: top(list, c.places) });
	}
	return out;
}

/**
 * gun: everyone in a category is timed from the gun start the organizer set for it (categories.gun_ms), else from the category's first start read.
 * An organizer-set gun start also stands in for a runner with no start read of their own.
 * own: each runner is timed from their own first start read; no start read => unranked.
 * Finish = first finish read after the start; checkpoint splits are first read per station after the start.
 * finishOut (Finish has IN and OUT): the finish is the first Finish OUT instead, so the time at the finish counts, and
 * the Finish IN becomes one more split.
 */
export function computeResults(
	cats: { id: number; name: string; gun_ms?: number | null; out_ms?: number | null; rank_by?: string }[],
	ps: P[],
	stations: S[],
	reads: R[],
	mode: Mode,
	optionsFor: (categoryId: number) => CategoryOptions = DEFAULT_OPTIONS,
	/** station ids a category passes, in order; nothing configured = every station (start, checkpoints, finish) */
	courseFor: (categoryId: number) => number[] | null | undefined = () => null,
	/** a runner in a batch is timed from the batch's own gun start; null gun_ms = batch not started */
	batches: { id: number; gun_ms: number | null; out_ms?: number | null }[] = [],
	/** the marshal WAIT rule (Settings): how much of a WAIT→IN gap is taken off the total */
	waitCfg: WaitCfg = WAIT_DEFAULTS,
	finishOut = false,
	/** Start has IN and OUT: the time at the start runs from the runner's start (the IN) to their Start OUT tap, else their wave's OUT */
	startOut = false
): Cat[] {
	const kind = new Map(stations.map((s) => [s.id, s]));
	const byP = new Map<number, R[]>(); // every read but the OUTs: all the timing below works on these
	const outP = new Map<number, R[]>();
	for (const r of reads) {
		const m = r.out ? outP : byP;
		(m.get(r.pid) ?? m.set(r.pid, []).get(r.pid)!).push(r);
	}

	const firstStart = (pid: number) => {
		const t = (byP.get(pid) ?? []).filter((r) => kind.get(r.station_id)?.kind === 'start').map((r) => r.read_at_ms);
		return t.length ? Math.min(...t) : null;
	};
	const ownStart = new Map(ps.map((p) => [p.id, firstStart(p.id)]));
	// the clock group of a runner: their batch if they have one, else their category
	const groupOf = (p: P) => (p.batch_id ? `b${p.batch_id}` : `c${p.category_id ?? 0}`);
	const gun = new Map<string, number>();
	for (const p of ps) {
		const s = ownStart.get(p.id);
		const g = groupOf(p);
		if (s !== null && s !== undefined && (!gun.has(g) || s < gun.get(g)!)) gun.set(g, s);
	}

	const manual = new Map<string, number>(); // set by hand: wins over the reads
	for (const c of cats) if (c.gun_ms !== null && c.gun_ms !== undefined) manual.set(`c${c.id}`, Number(c.gun_ms));
	for (const b of batches) if (b.gun_ms !== null && b.gun_ms !== undefined) manual.set(`b${b.id}`, Number(b.gun_ms));
	for (const [g, ms] of manual) gun.set(g, ms);
	const startOf = (p: P) => ownStart.get(p.id) ?? manual.get(groupOf(p)) ?? null;

	const list = [...cats, ...(ps.some((p) => p.category_id === null) ? [{ id: 0, name: 'No category' }] : [])];
	return list
		.map((cat) => {
			const members = ps.filter((p) => (p.category_id ?? 0) === cat.id);
			const course = resolveCourse(stations, courseFor(cat.id));
			const inCourse = new Set(course.map((s) => s.id));
			const track = new Map<string, Pick<Person, 'start' | 'first' | 'by' | 'src' | 'dwell' | 'waits'>>(); // per runner, for the progress view
			let noStart = 0;
			let badStart = 0;
			const crossed = new Set<string>(); // has a finish read (or override), whatever the start says
			const rows: Row[] = members.map((p) => {
				const start = mode === 'own' || cat.rank_by === 'chip' ? startOf(p) : gun.get(groupOf(p)) ?? null;
				// a finisher with no usable start is dropped from the ranking silently, so count them for the warning
				const all = byP.get(p.id) ?? [];
				const isFinish = (r: R) => kind.get(r.station_id)?.kind === 'finish';
				// the reads that finish a runner: the Finish OUTs when the finish has IN and OUT, else the Finish INs
				const finReads = (finishOut ? (outP.get(p.id) ?? []) : all).filter(isFinish);
				if (start === null && finReads.length) noStart++;
				// the finish is the first finish read after the start: a pass over the finish mat before the start (warm-up, a shared
				// start/finish arch) must not hide the real finish. Every finish read still marks the runner as having crossed.
				// a team (duo, relay, any size) is one bib: its first finish read finishes the whole team, whichever member it was.
				// Stations read a shared team tag only once, so waiting for every member would leave the team without a time.
				const finishOf = (rs: R[]) => ({ at: rs.length ? Math.min(...rs.map((r) => r.read_at_ms)) : null });
				const afterStart = finishOf(start === null ? finReads : finReads.filter((r) => r.read_at_ms > start));
				const anyTime = finishOf(finReads); // whatever the start says
				const rawFinish = p.finishOverride ?? afterStart.at;
				if (p.finishOverride != null || anyTime.at !== null) crossed.add(p.bib);
				// an override needs a usable start, same as a real finish read
				const timed = start !== null && rawFinish !== null && rawFinish > start;
				// crossed, but only before the start: the start was probably corrected wrongly
				if (start !== null && !timed && (p.finishOverride ?? anyTime.at) !== null) badStart++;
				const finishAt = timed ? rawFinish : null;
				const penalty = Math.max(0, Number(p.penaltyMs) || 0);
				// marshal WAITs: per station, the first WAIT read is the arrival (a read like any other, so the split), and the first
				// other read at or after it is the IN that ended the wait. What the rule counts of the gap comes off the total,
				// on top of the wait the organizer set by hand
				const waitAt = new Map<number, number>();
				for (const r of all) if (r.wait) waitAt.set(r.station_id, Math.min(waitAt.get(r.station_id) ?? Infinity, r.read_at_ms));
				const inAt = new Map<number, number>(); // where the runner went in: dwell (time at the CP) runs from here
				for (const r of all) if (!r.wait && r.read_at_ms >= (waitAt.get(r.station_id) ?? -Infinity)) inAt.set(r.station_id, Math.min(inAt.get(r.station_id) ?? Infinity, r.read_at_ms));
				const waits = new Map<number, number>();
				for (const [id, w] of waitAt) {
					const credit = inAt.has(id) ? waitCredit(w, inAt.get(id)!, waitCfg) : 0;
					if (credit) waits.set(id, credit);
				}
				const wait = Math.max(0, Number(p.waitMs) || 0) + [...waits.values()].reduce((a, b) => a + b, 0);
				const first = new Map<number, number>();
				const by = new Map<number, string>();
				const src = new Map<number, string>(); // how that same first read got in: rfid, marshal, station_manual, admin_manual
				for (const r of all) {
					if (r.read_at_ms < (first.get(r.station_id) ?? Infinity)) {
						if (r.device_id) by.set(r.station_id, r.device_id);
						if (r.source) src.set(r.station_id, r.source);
					}
					first.set(r.station_id, Math.min(first.get(r.station_id) ?? Infinity, r.read_at_ms));
				}
				// an override is the finish: the progress view shows it in the finish column, not a missing read ("Verifying")
				if (p.finishOverride != null)
					for (const [id, s] of kind)
						if (s.kind === 'finish') {
							first.set(id, p.finishOverride);
							by.set(id, 'Override');
							src.set(id, 'override');
						}
				// time spent at a station (start, checkpoint or finish): its first OUT after the IN (after a WAIT, the IN that ended it, not the arrival)
				const dwell = new Map<number, number>();
				for (const r of outP.get(p.id) ?? []) {
					const at = inAt.get(r.station_id) ?? first.get(r.station_id);
					if (at !== undefined && r.read_at_ms >= at) dwell.set(r.station_id, Math.min(dwell.get(r.station_id) ?? Infinity, r.read_at_ms - at));
				}
				const startSt = course.find((s) => s.kind === 'start');
				if (startOut && startSt && start !== null) {
					const tap = (outP.get(p.id) ?? []).filter((r) => r.station_id === startSt.id && r.read_at_ms >= start).map((r) => r.read_at_ms);
					const groupOut = p.batch_id ? batches.find((b) => b.id === p.batch_id)?.out_ms : (cat as { out_ms?: number | null }).out_ms;
					const out = tap.length ? Math.min(...tap) : groupOut != null && Number(groupOut) >= start ? Number(groupOut) : null;
					if (out !== null) dwell.set(startSt.id, out - start);
				}
				track.set(p.bib, { start, first, by, src, dwell, waits });
				const seen = new Map<number, number>();
				for (const r of all)
					if (start !== null && r.read_at_ms > start && (kind.get(r.station_id)?.kind === 'checkpoint' || (finishOut && isFinish(r))) && inCourse.has(r.station_id)) seen.set(r.station_id, Math.min(seen.get(r.station_id) ?? Infinity, r.read_at_ms));
				const splits = [...seen]
					.map(([id, at]) => ({ station: kind.get(id)!.name, ord: kind.get(id)!.ord, elapsed: at - start!, dwell: at === first.get(id) ? dwell.get(id) : undefined }))
					.sort((a, b) => a.ord - b.ord)
					.map(({ station, elapsed, dwell }) => ({ station, elapsed, ...(dwell !== undefined ? { dwell } : {}) }));
				return {
					rank: null,
					bib: p.bib,
					name: p.name,
					time: finishAt !== null ? Math.max(0, finishAt - start! + penalty - wait) : null,
					finishAt,
					splits,
					gender: teamGender(p),
					age: teamAge(p),
					extra: p.extra ?? {},
					photo: p.photo ?? null,
					overridden: p.finishOverride != null,
					...(penalty ? { penalty } : {}),
					...(wait ? { wait } : {}),
					...(p.members?.length ? { members: p.members.map((m) => ({ name: m.name })) } : {})
				};
			});
			const rankBy = 'rank_by' in cat ? cat.rank_by : undefined;
			const byFinish = rankBy === 'finish'; // first across the line, whatever their start
			const done = rows.filter((r) => r.time !== null).sort((a, b) => (byFinish ? a.finishAt! + (a.penalty ?? 0) - (a.wait ?? 0) - b.finishAt! - (b.penalty ?? 0) + (b.wait ?? 0) : a.time! - b.time!) || a.bib.localeCompare(b.bib, undefined, { numeric: true }));
			done.forEach((r, i) => (r.rank = i + 1));
			const started = members.filter((p) => startOf(p) !== null).length;
			const o = optionsFor(cat.id);
			const rankOf = new Map(done.map((r) => [r.bib, r.rank]));
			const timeOf = new Map(done.map((r) => [r.bib, r.time]));
			const progress = buildProgress(
				course,
				members.map((p) => ({ bib: p.bib, name: p.name, start: track.get(p.bib)!.start, first: track.get(p.bib)!.first, by: track.get(p.bib)!.by, src: track.get(p.bib)!.src, dwell: track.get(p.bib)!.dwell, waits: track.get(p.bib)!.waits, finished: rankOf.has(p.bib) || crossed.has(p.bib), rank: rankOf.get(p.bib) ?? null, time: timeOf.get(p.bib) ?? null, division: divisionOf(p), penalty: Math.max(0, Number(p.penaltyMs) || 0), wait: Math.max(0, Number(p.waitMs) || 0) + [...(track.get(p.bib)!.waits?.values() ?? [])].reduce((a, b) => a + b, 0) }))
			);
			return { id: cat.id, name: cat.name, rows: done, started, total: members.length, awards: buildAwards(done, o), places: o.places, course, progress, noStart, badStart, gunMs: gun.get(`c${cat.id}`) ?? null, gunManual: manual.has(`c${cat.id}`), rankBy: (rankBy === 'chip' || rankBy === 'finish' ? rankBy : 'elapsed') as 'elapsed' | 'chip' | 'finish', underway: members.some((p) => (byP.get(p.id) ?? []).some((r) => kind.get(r.station_id)?.kind !== 'start')), readGuns: Object.fromEntries([...new Set(members.map(groupOf))].filter((g) => !manual.has(g) && gun.has(g)).map((g) => [g, gun.get(g)!])) };
		})
		.filter((c) => c.total > 0);
}

/** Race time as H:MM:SS, always with hours: "0:06:36" can't be misread as 6 hours 36 minutes the way "6:36" was. */
export function fmt(ms: number) {
	const s = Math.floor(ms / 1000);
	const h = Math.floor(s / 3600);
	return `${h}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
