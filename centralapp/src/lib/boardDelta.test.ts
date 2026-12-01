import { describe, expect, it } from 'vitest';
import { applyPatch, boardIsStale, changeNotes, diffSnap, patchVerdict, type Patch, type Snap, type Tagged } from './boardDelta';
import type { Batch, Person } from './marshal';

const person = (bib: string, batch_id: number | null, name = `R${bib}`): Person => ({ bib, name, tag: '', category_id: 1, batch_id });
const batch = (id: number, gun_ms: number | null): Batch => ({ id, name: String(id), category_id: 1, gun_ms });
const tap = (bib: string, station_id: number, at: number): Tagged => ({ bib, station_id, at, out_at: null, wait_at: null, in_at: null });
const snap = (o: Partial<Snap> = {}): Snap => ({ stations: [{ id: 1 }], categories: [], batches: [batch(1, 1000), batch(2, null), batch(3, null)], participants: [person('A', 1), person('B', 2), person('C', 3)], tagged: [], courses: [], waitCfg: { lockS: 5 }, ...o });
const patch = (body: object, id = 1): Patch => ({ e: 9, from: id - 1, id, ...body });
const sorted = (s: Snap) => ({ ...s, cursor: undefined, participants: [...s.participants].sort((a, b) => a.bib.localeCompare(b.bib)), tagged: [...s.tagged].sort((a, b) => `${a.bib}${a.station_id}`.localeCompare(`${b.bib}${b.station_id}`)) });
const roundTrip = (a: Snap, b: Snap) => {
	const d = diffSnap(a, b);
	return d ? applyPatch(a, patch(d)) : a;
};

describe('diffSnap / applyPatch', () => {
	it('nothing changed is no patch', () => {
		expect(diffSnap(snap(), snap())).toBeNull();
	});
	it('a tap is a one-row patch, not the board', () => {
		const d = diffSnap(snap(), snap({ tagged: [tap('A', 1, 500)] }))!;
		expect(d).toEqual({ t: [tap('A', 1, 500)] });
		expect(sorted(roundTrip(snap(), snap({ tagged: [tap('A', 1, 500)] })))).toEqual(sorted(snap({ tagged: [tap('A', 1, 500)] })));
	});
	it('a void removes the row', () => {
		const a = snap({ tagged: [tap('A', 1, 500), tap('B', 1, 600)] });
		const b = snap({ tagged: [tap('B', 1, 600)] });
		expect(diffSnap(a, b)).toEqual({ td: ['A|1'] });
		expect(sorted(roundTrip(a, b))).toEqual(sorted(b));
	});
	it('a station edit replaces just that small slice', () => {
		const b = snap({ stations: [{ id: 1, name: 'CP1' }] });
		expect(diffSnap(snap(), b)).toEqual({ whole: { stations: [{ id: 1, name: 'CP1' }] } });
		expect(sorted(roundTrip(snap(), b))).toEqual(sorted(b));
	});
	it('a team added to / removed from a started batch is pushed', () => {
		const added = snap({ participants: [...snap().participants, person('D', 1)] });
		expect(diffSnap(snap(), added)!.p).toEqual([person('D', 1)]);
		expect(sorted(roundTrip(snap(), added))).toEqual(sorted(added));
		const removed = snap({ participants: snap().participants.filter((p) => p.bib !== 'A') });
		expect(diffSnap(snap(), removed)!.pd).toEqual(['A']);
		expect(sorted(roundTrip(snap(), removed))).toEqual(sorted(removed));
	});
	it('moving a team out of a started batch is pushed', () => {
		const b = snap({ participants: [person('A', 2), person('B', 2), person('C', 3)] });
		expect(diffSnap(snap(), b)!.p).toEqual([person('A', 2)]);
	});
	it('a move between two UNRELEASED batches sends nothing', () => {
		const b = snap({ participants: [person('A', 1), person('B', 3), person('C', 3)] });
		expect(diffSnap(snap(), b)).toBeNull();
	});
	it('a new person is always pushed, even into an unreleased batch (the roster)', () => {
		const b = snap({ participants: [...snap().participants, person('Z', 2)] });
		expect(diffSnap(snap(), b)!.p).toEqual([person('Z', 2)]);
	});
	it('release carries the final team list and fixes a phone that missed the unreleased moves', () => {
		// on the phone: B and C in batch 2; the organizer then moved C out to nothing and D in, all while unreleased
		const phone = snap({ participants: [person('A', 1), person('B', 2), person('C', 2)] });
		const truth0 = snap({ participants: [person('A', 1), person('B', 2), person('C', null), person('D', 2)] });
		expect(diffSnap(phone, truth0)!.p?.map((p) => p.bib)).toEqual(['D']); // C's move out is held back; D is new, so pushed
		const before = truth0;
		const after = snap({ batches: [batch(1, 1000), batch(2, 2000), batch(3, null)], participants: truth0.participants });
		const d = diffSnap(before, after)!;
		expect(d.rel).toEqual({ 2: ['B', 'D'] });
		expect(d.p?.map((p) => p.bib).sort()).toEqual(['B', 'D']);
		// a phone that never saw the hidden moves still ends correct
		const stale = snap({ participants: [person('A', 1), person('B', 2), person('C', 2)] });
		const got = applyPatch(stale, patch(d));
		expect(got.participants.find((p) => p.bib === 'C')!.batch_id).toBeNull();
		expect(got.participants.find((p) => p.bib === 'D')!.batch_id).toBe(2);
		expect(got.batches.find((b) => b.id === 2)!.gun_ms).toBe(2000);
	});
});

describe('patchVerdict / boardIsStale', () => {
	it('applies the next step, skips an old one, resyncs on a gap or a new epoch', () => {
		expect(patchVerdict('9.4', { e: 9, from: 4, id: 5 })).toBe('apply');
		expect(patchVerdict('9.5', { e: 9, from: 4, id: 5 })).toBe('skip');
		expect(patchVerdict('9.3', { e: 9, from: 4, id: 5 })).toBe('resync');
		expect(patchVerdict('8.9', { e: 9, from: 4, id: 5 })).toBe('resync');
		expect(patchVerdict(undefined, { e: 9, from: 4, id: 5 })).toBe('resync');
	});
	it('only a full board older than the phone is stale', () => {
		expect(boardIsStale('9.5', '9.4')).toBe(true);
		expect(boardIsStale('9.5', '9.5')).toBe(false);
		expect(boardIsStale('9.5', '10.1')).toBe(false);
		expect(boardIsStale(undefined, '9.1')).toBe(false);
	});
});

describe('changeNotes', () => {
	const who = (p: Person) => p.bib;
	it('tells a move in or out of a started batch, not the unreleased shuffle', () => {
		const next = snap({ participants: [person('A', 2), person('B', 2), person('C', 3)] });
		expect(changeNotes(snap(), next, patch({ p: [person('A', 2)] }), who)).toEqual(['A moved Batch 1 → Batch 2']);
		const quiet = snap({ participants: [person('A', 1), person('B', 3), person('C', 3)] });
		expect(changeNotes(snap(), quiet, patch({ p: [person('B', 3)] }), who)).toEqual([]);
	});
	it('added and removed', () => {
		const next = snap({ participants: [person('B', 2), person('C', 3), person('D', 1)] });
		expect(changeNotes(snap(), next, patch({ p: [person('D', 1)], pd: ['A'] }), who)).toEqual(['D added to Batch 1', 'A removed from Batch 1']);
	});
	it('stays quiet about the members of a batch that just released', () => {
		const next = snap({ batches: [batch(1, 1000), batch(2, 2000), batch(3, null)], participants: [person('A', 1), person('B', 2), person('C', 3)] });
		expect(changeNotes(snap({ participants: [person('A', 1), person('B', 3), person('C', 3)] }), next, patch({ rel: { 2: ['B'] }, p: [person('B', 2)] }), who)).toEqual([]);
	});
});
