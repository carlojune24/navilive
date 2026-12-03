/**
 * What the marshal tagging page shows, derived from /board. Pure, so the page itself holds no rules.
 * Tagging is open at any station, because a missed checkpoint is exactly the case manual tagging exists
 * for. The one exception, enforced by the page: a runner with a finish read is done and is not tagged
 * at an earlier station.
 */

export type Tag = { bib: string; station_id: number; at: number };
export type Person = { bib: string; name: string; tag: string; category_id: number | null; batch_id: number | null; members?: string[] }; // members: a team's runners
export type Batch = { id: number; name: string; category_id: number; gun_ms: number | null; out_ms?: number | null; shared?: boolean }; // shared: made by a schedule import, the same number in every category is one wave

export type RunnerState =
	| 'tagged' // already read here
	| 'missed' // read at a later station but never here, so they are gone
	| 'incoming' // read at the station just before this one
	| 'waiting'; // no sign of them yet

export type BatchState =
	| 'not-started' // no gun yet
	| 'live' // started, and someone in it still has to come through here
	| 'done'; // everyone in it has been read here

/** The stations a runner is handed to, in order: their course without Start (no marshal stands there; the gun is its hand-off). */
export function route(course: number[], isStart: (stationId: number) => boolean) {
	return course.filter((id) => !isStart(id));
}

/**
 * Whether it is this station's turn for a runner: the first station once the gun has fired, every later one once the
 * station before it (on this runner's own route) has tapped them OUT. `outs` is bib -> (station id -> OUT time).
 * `startReleased`: the organizer sent the whole wave on from a Start that has IN and OUT, so it counts as the Start OUT
 * of every runner in it (the route then begins with the Start station).
 */
export function upNext(bib: string, stationId: number, r: number[], outs: Map<string, Map<number, number>>, gunFired: boolean, startReleased = false) {
	const i = r.indexOf(stationId);
	if (i === -1) return false;
	return i === 0 ? gunFired : !!outs.get(bib)?.has(r[i - 1]) || (i === 1 && startReleased);
}

/**
 * Whether a runner's group has been sent on to the first station. Without IN and OUT at the Start that is the gun itself;
 * with them the gun is the IN and the group is sent on by its OUT.
 */
export const released = (startInOut: boolean, g: { gun_ms?: number | null; out_ms?: number | null } | null | undefined) => (startInOut ? g?.out_ms : g?.gun_ms) != null;

/** OUTs a board has that the one before did not: (bib, station) rows whose out_at went from none to a time. */
export function outsGained(prev: { bib: string; station_id: number; out_at?: number | null }[], next: { bib: string; station_id: number; out_at?: number | null }[]) {
	const had = new Set(prev.filter((t) => t.out_at != null).map((t) => `${t.bib}|${t.station_id}`));
	return next.filter((t) => t.out_at != null && !had.has(`${t.bib}|${t.station_id}`)).map((t) => ({ bib: t.bib, station_id: t.station_id }));
}

/** bib -> (station id -> earliest read), from the flat rows /board returns. */
export function seenBy(tagged: Tag[]) {
	const m = new Map<string, Map<number, number>>();
	for (const t of tagged) {
		let s = m.get(t.bib);
		if (!s) m.set(t.bib, (s = new Map()));
		s.set(t.station_id, Math.min(s.get(t.station_id) ?? Infinity, t.at));
	}
	return m;
}

/**
 * `course` is the station ids this runner passes, in order: the category's own course when it has one,
 * otherwise every station by `ord`.
 */
export function runnerState(bib: string, seen: Map<string, Map<number, number>>, stationId: number, course: number[]): RunnerState {
	const mine = seen.get(bib);
	if (!mine) return 'waiting';
	if (mine.has(stationId)) return 'tagged';
	const here = course.indexOf(stationId);
	if (here === -1) return 'waiting';
	// past us already: whoever is marshalling here never caught them
	if (course.slice(here + 1).some((id) => mine.has(id))) return 'missed';
	if (here > 0 && mine.has(course[here - 1])) return 'incoming';
	return 'waiting';
}

/**
 * A tap here can no longer be undone once the runner has moved on: a read at a later station of their course,
 * or a finish read at another station. The organizer can still void it on the Reads page.
 */
export function undoLocked(bib: string, seen: Map<string, Map<number, number>>, stationId: number, course: number[], finishIds: number[]): boolean {
	const mine = seen.get(bib);
	if (!mine) return false;
	if (finishIds.some((id) => id !== stationId && mine.has(id))) return true;
	const here = course.indexOf(stationId);
	return here !== -1 && course.slice(here + 1).some((id) => mine.has(id));
}

export function taggedCount(members: Person[], seen: Map<string, Map<number, number>>, stationId: number) {
	return members.filter((p) => seen.get(p.bib)?.has(stationId)).length;
}

export function batchState(batch: Batch, members: Person[], seen: Map<string, Map<number, number>>, stationId: number): BatchState {
	if (batch.gun_ms === null || batch.gun_ms === undefined) return 'not-started';
	// an empty batch is never "done" — there is nobody to have come through
	if (members.length > 0 && taggedCount(members, seen, stationId) === members.length) return 'done';
	return 'live';
}

/** The gun times of a poll, to compare against the next one. */
export function gunsOf(batches: Batch[]) {
	return new Map(batches.map((b) => [b.id, b.gun_ms ?? null]));
}

/**
 * Batches whose gun has just been fired, found by comparing a poll against the one before it.
 * `prev === null` is the first poll of a session: a marshal who opens the page mid-race is told
 * about nothing, because every wave already running would announce itself at once. A batch seen
 * here for the first time counts as not new for the same reason.
 */
export function newlyStarted(prev: Map<number, number | null> | null, batches: Batch[]): Batch[] {
	if (!prev) return [];
	return batches.filter((b) => b.gun_ms !== null && b.gun_ms !== undefined && prev.has(b.id) && prev.get(b.id) === null);
}

export type LocalTap = { bib: string; station: string; read_at_ms: number; voided: boolean };

/**
 * Lays this device's own taps over the board, so a tap shows instantly instead of waiting for the
 * next poll. A board read newer than the local tap wins: otherwise an undo would mask the runner
 * for good, and a marshal who undid a mis-tap would never see the real read that came later.
 * shortcut: an undo still masks a read made BEFORE the local tap (another device catching the same
 * runner first). Give /board a device_id per read if that ever matters.
 * Mutates and returns `seen`, which is freshly built per poll.
 */
export function applyLocal(seen: Map<string, Map<number, number>>, taps: LocalTap[], stationId: number, stationName: string) {
	for (const t of taps) {
		if (t.station !== stationName) continue; // a tap made at another station must not bleed into this one
		const at = seen.get(t.bib)?.get(stationId);
		if (at !== undefined && at > t.read_at_ms) continue;
		let s = seen.get(t.bib);
		if (!s) seen.set(t.bib, (s = new Map()));
		if (t.voided) s.delete(stationId);
		else s.set(stationId, t.read_at_ms);
	}
	return seen;
}

/** When the last runner of a batch came through this station, or null while any are still out. */
export function lastThrough(members: Person[], seen: Map<string, Map<number, number>>, stationId: number) {
	let last = null;
	for (const p of members) {
		const at = seen.get(p.bib)?.get(stationId);
		if (at === undefined) return null; // someone is still on course
		if (last === null || at > last) last = at;
	}
	return last;
}

/**
 * The time a marshal tap is recorded under: the server's own clock when the tap arrives promptly.
 * A tap that waited in an offline queue (or claims to be from the future) keeps the phone's corrected
 * time, since the server cannot know when it really happened. shortcut: fixed 30 s window, widen it if
 * marshals on slow links see their taps keep the phone time.
 */
export const stampFor = (clientMs: number, serverNow: number) => (serverNow - clientMs <= 30_000 && clientMs - serverNow <= 60_000 ? serverNow : clientMs);

/**
 * One shift for a whole marshal upload: the newest tap is stamped as `stampFor` would, and every other tap in the
 * batch moves by the same amount. Stamping each read separately gave an offline queue (IN, then OUT 6 s later) the
 * same server time for both, which collides on the reads identity key and loses the time spent at the station.
 */
export function stampShift(clientMs: number[], serverNow: number) {
	if (!clientMs.length) return 0;
	const newest = Math.max(...clientMs);
	return stampFor(newest, serverNow) - newest;
}

/**
 * The "I am alive" message a marshal phone sends, in the station laptops' heartbeat format, so the admin monitor
 * lists each phone (who, which station, taps still waiting to send, clock offset) with no new endpoint.
 */
export function marshalBeat(o: { deviceId: string; name: string; station: { name: string; kind: string } | null; pending: number; lastTapMs: number | null; nowMs: number }) {
	return {
		laptop_id: o.deviceId,
		laptop_name: o.name || 'Marshal phone',
		app_version: 'marshal',
		now_ms: o.nowMs,
		pending: o.pending,
		last_error: '',
		stations: o.station ? [{ name: o.station.name, kind: o.station.kind, readers_total: 0, readers_online: 0, last_read_ms: o.lastTapMs, pending: o.pending }] : []
	};
}

/**
 * How a marshal's WAIT turns into time taken off the total (Admin → Settings → Marshal wait time). After the WAIT tap
 * the card is locked for lockS (no double tap), then a graceS countdown runs: an IN within lock + grace is no wait at all.
 * Past that, 'after' counts only the time beyond lock + grace; 'all' counts it from the WAIT tap.
 */
export type WaitCfg = { lockS: number; graceS: number; count: 'after' | 'all' };
export const WAIT_DEFAULTS: WaitCfg = { lockS: 5, graceS: 10, count: 'after' };

/** The stored setting (JSON text or an object), with the defaults for anything missing or out of range. */
export function parseWaitCfg(raw: unknown): WaitCfg {
	let o: Record<string, unknown> = {};
	try {
		o = typeof raw === 'string' ? JSON.parse(raw) : raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
	} catch {
		/* bad JSON: defaults */
	}
	const secs = (v: unknown, max: number, d: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : d);
	return { lockS: secs(o.lockS, 60, WAIT_DEFAULTS.lockS), graceS: secs(o.graceS, 300, WAIT_DEFAULTS.graceS), count: o.count === 'all' ? 'all' : 'after' };
}

/** ms of wait credited between a WAIT tap and the IN that followed it. */
export function waitCredit(waitAt: number, inAt: number, cfg: WaitCfg) {
	const waited = inAt - waitAt;
	const free = (cfg.lockS + cfg.graceS) * 1000;
	if (!(waited > free)) return 0;
	return cfg.count === 'all' ? waited : waited - free;
}
