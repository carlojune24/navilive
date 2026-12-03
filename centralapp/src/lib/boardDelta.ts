import type { Batch, Person } from './marshal';

/**
 * The marshal board as small patches. The server diffs each fresh board against the one before it and sends the
 * difference; a phone applies it instead of refetching everything. Only well-understood slices are patched by key
 * (people, taps); the small ordered ones (stations, categories, batches, courses, wait rule) are replaced whole.
 */
export type Tagged = { bib: string; station_id: number; at: number | null; out_at: number | null; wait_at?: number | null; in_at?: number | null };
export type Snap = { stations: unknown[]; categories: unknown[]; batches: Batch[]; participants: Person[]; tagged: Tagged[]; courses: unknown[]; waitCfg?: unknown; startInOut?: boolean; cursor?: string };
const WHOLE = ['stations', 'categories', 'batches', 'courses', 'waitCfg', 'startInOut'] as const;
type Whole = Partial<Pick<Snap, (typeof WHOLE)[number]>>;

export type PatchBody = {
	whole?: Whole;
	p?: Person[]; // people to add or replace
	pd?: string[]; // bibs removed
	t?: Tagged[]; // taps to add or replace
	td?: string[]; // `bib|station` keys removed (a void)
	rel?: Record<number, string[]>; // batches released by this patch -> their final bibs
};
/** e = the server's epoch (changes on restart), from -> id = the step this patch takes the phone through. */
export type Patch = PatchBody & { e: number; from: number; id: number };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const tkey = (t: { bib: string; station_id: number }) => `${t.bib}|${t.station_id}`;
const released = (m: Map<number, Batch>, id: number | null) => id !== null && (m.get(id)?.gun_ms ?? null) !== null;

/** What changed from `prev` to `next`, or null. A move between two UNRELEASED batches is held back: it rides the release. */
export function diffSnap(prev: Snap, next: Snap): PatchBody | null {
	const out: PatchBody = {};
	for (const k of WHOLE) if (!same(prev[k], next[k])) ((out.whole ??= {}) as Record<string, unknown>)[k] = next[k];

	const pb = new Map(prev.batches.map((b) => [b.id, b]));
	const nb = new Map(next.batches.map((b) => [b.id, b]));
	const fired = new Set(next.batches.filter((b) => (b.gun_ms ?? null) !== null && (pb.get(b.id)?.gun_ms ?? null) === null).map((b) => b.id));
	if (fired.size) out.rel = Object.fromEntries([...fired].map((id) => [id, next.participants.filter((p) => p.batch_id === id).map((p) => p.bib)]));

	const before = new Map(prev.participants.map((p) => [p.bib, p]));
	const now = new Set<string>();
	const up: Person[] = [];
	for (const p of next.participants) {
		now.add(p.bib);
		const o = before.get(p.bib);
		if (p.batch_id !== null && fired.has(p.batch_id)) up.push(p); // the released wave's final team list, in full
		else if (!o || !same(o, p)) {
			const onlyBatch = o && o.batch_id !== p.batch_id && same({ ...o, batch_id: 0 }, { ...p, batch_id: 0 });
			if (!(onlyBatch && !released(pb, o.batch_id) && !released(nb, p.batch_id))) up.push(p);
		}
	}
	if (up.length) out.p = up;
	const gone = prev.participants.filter((p) => !now.has(p.bib)).map((p) => p.bib);
	if (gone.length) out.pd = gone;

	const had = new Map(prev.tagged.map((t) => [tkey(t), t]));
	const has = new Set<string>();
	const tUp: Tagged[] = [];
	for (const t of next.tagged) {
		has.add(tkey(t));
		const o = had.get(tkey(t));
		if (!o || !same(o, t)) tUp.push(t);
	}
	if (tUp.length) out.t = tUp;
	const tGone = [...had.keys()].filter((k) => !has.has(k));
	if (tGone.length) out.td = tGone;

	return Object.keys(out).length ? out : null;
}

/** Lays a patch over a board. A phone still on an unreleased move gets it straight from the release's team list. */
export function applyPatch<B extends Snap>(b: B, p: Patch): B {
	const n: B = { ...b, ...p.whole, cursor: `${p.e}.${p.id}` };
	if (p.p || p.pd || p.rel) {
		const gone = new Set(p.pd);
		const up = new Map((p.p ?? []).map((x) => [x.bib, x]));
		const rel = p.rel ? new Map(Object.entries(p.rel).map(([id, bibs]) => [Number(id), new Set(bibs)])) : null;
		const placed = new Set<string>();
		const list: Person[] = [];
		for (const x of b.participants) {
			if (gone.has(x.bib)) continue;
			placed.add(x.bib);
			let y = up.get(x.bib) ?? x;
			const keep = y.batch_id !== null ? rel?.get(y.batch_id) : undefined;
			if (keep && !keep.has(y.bib)) y = { ...y, batch_id: null }; // was moved out of this wave before its gun
			list.push(y);
		}
		// shortcut: a new person lands at the end, not in bib order, until the next full board (reconnect or the safety poll)
		for (const x of up.values()) if (!placed.has(x.bib)) list.push(x);
		n.participants = list;
	}
	if (p.t || p.td) {
		const m = new Map(b.tagged.map((t) => [tkey(t), t]));
		p.td?.forEach((k) => m.delete(k));
		p.t?.forEach((t) => m.set(tkey(t), t));
		n.tagged = [...m.values()];
	}
	return n;
}

const parse = (c?: string) => {
	const m = /^(\d+)\.(\d+)$/.exec(c ?? '');
	return m ? { e: +m[1], n: +m[2] } : null;
};
/** apply = the next step; skip = already had it; resync = a gap or another server run, fetch the full board. */
export function patchVerdict(cursor: string | undefined, p: Patch): 'apply' | 'skip' | 'resync' {
	const c = parse(cursor);
	if (!c || c.e !== p.e) return 'resync';
	if (p.id <= c.n) return 'skip';
	return p.from === c.n ? 'apply' : 'resync';
}
/** A full board that a newer patch already overtook must not roll the phone back. */
export function boardIsStale(cursor: string | undefined, incoming: string | undefined) {
	const a = parse(cursor);
	const b = parse(incoming);
	return !!a && !!b && a.e === b.e && b.n < a.n;
}

/** What a marshal should be told: only moves in or out of a wave that has already started. */
export function changeNotes(prev: Snap, next: Snap, p: Patch, who: (x: Person) => string): string[] {
	const pb = new Map(prev.batches.map((b) => [b.id, b]));
	const nb = new Map(next.batches.map((b) => [b.id, b]));
	const live = (id: number | null) => id !== null && ((nb.get(id) ?? pb.get(id))?.gun_ms ?? null) !== null;
	const label = (id: number) => `Wave ${(nb.get(id) ?? pb.get(id))?.name ?? id}`;
	const before = new Map(prev.participants.map((x) => [x.bib, x]));
	const fired = new Set(Object.values(p.rel ?? {}).flat()); // the release toast already says it
	const out: string[] = [];
	for (const x of p.p ?? []) {
		if (fired.has(x.bib)) continue;
		const from = before.get(x.bib)?.batch_id ?? null;
		if (from === x.batch_id || !(live(from) || live(x.batch_id))) continue;
		out.push(from === null ? `${who(x)} added to ${label(x.batch_id!)}` : x.batch_id === null ? `${who(x)} removed from ${label(from)}` : `${who(x)} moved ${label(from)} → ${label(x.batch_id)}`);
	}
	for (const bib of p.pd ?? []) {
		const o = before.get(bib);
		if (o && live(o.batch_id)) out.push(`${who(o)} removed from ${label(o.batch_id!)}`);
	}
	return out;
}
