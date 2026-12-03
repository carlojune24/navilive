import { describe, expect, it } from 'vitest';
import { applyLocal, batchState, released, outsGained, route, upNext, gunsOf, lastThrough, newlyStarted, runnerState, seenBy, stampFor, stampShift, marshalBeat, parseWaitCfg, waitCredit, taggedCount, undoLocked, type Batch, type Person, type Tag } from './marshal';
import { defaultCourse } from './progress';
import { parseHeartbeat } from './heartbeat';

const course = [1, 2, 3]; // Start, CP1, Finish
const p = (bib: string, batch_id: number | null = 7): Person => ({ bib, name: `R${bib}`, tag: '', category_id: 10, batch_id });
const members = [p('101'), p('102'), p('103')];

describe('runnerState', () => {
	it('no reads at all is waiting', () => {
		expect(runnerState('101', seenBy([]), 2, course)).toBe('waiting');
	});
	it('a read here is tagged', () => {
		const seen = seenBy([{ bib: '101', station_id: 2, at: 500 }]);
		expect(runnerState('101', seen, 2, course)).toBe('tagged');
	});
	it('a read at the station before is incoming', () => {
		const seen = seenBy([{ bib: '101', station_id: 1, at: 500 }]);
		expect(runnerState('101', seen, 2, course)).toBe('incoming');
	});
	it('a read at a later station but none here is missed, not tagged', () => {
		const seen = seenBy([{ bib: '101', station_id: 1, at: 500 }, { bib: '101', station_id: 3, at: 900 }]);
		expect(runnerState('101', seen, 2, course)).toBe('missed');
	});
	it('being tagged here wins over a later read, so a late catch-up still reads as tagged', () => {
		const seen = seenBy([{ bib: '101', station_id: 2, at: 700 }, { bib: '101', station_id: 3, at: 900 }]);
		expect(runnerState('101', seen, 2, course)).toBe('tagged');
	});
	it('the first station on the course is never incoming', () => {
		const seen = seenBy([{ bib: '101', station_id: 2, at: 500 }]);
		expect(runnerState('101', seen, 1, course)).toBe('missed');
	});
	it('a station off this runner course leaves them waiting', () => {
		const seen = seenBy([{ bib: '101', station_id: 1, at: 500 }]);
		expect(runnerState('101', seen, 99, course)).toBe('waiting');
	});
});

describe('seenBy', () => {
	it('keeps the earliest read per station', () => {
		const rows: Tag[] = [{ bib: '101', station_id: 2, at: 900 }, { bib: '101', station_id: 2, at: 400 }];
		expect(seenBy(rows).get('101')!.get(2)).toBe(400);
	});
});

describe('batchState', () => {
	const seenNone = seenBy([]);
	const b = (gun_ms: number | null): Batch => ({ id: 7, name: '1', category_id: 10, gun_ms });
	it('no gun means not started', () => {
		expect(batchState(b(null), members, seenNone, 2)).toBe('not-started');
	});
	it('started with people still to come is live', () => {
		expect(batchState(b(1000), members, seenBy([{ bib: '101', station_id: 2, at: 1 }]), 2)).toBe('live');
	});
	it('started and everyone read here is done', () => {
		const all = seenBy(members.map((m) => ({ bib: m.bib, station_id: 2, at: 1 })));
		expect(batchState(b(1000), members, all, 2)).toBe('done');
	});
	it('an empty started batch is live, not done', () => {
		expect(batchState(b(1000), [], seenNone, 2)).toBe('live');
	});
	it('reads at another station do not finish this one', () => {
		const all = seenBy(members.map((m) => ({ bib: m.bib, station_id: 1, at: 1 })));
		expect(batchState(b(1000), members, all, 2)).toBe('live');
	});
});

describe('taggedCount', () => {
	it('counts only reads at this station', () => {
		const seen = seenBy([{ bib: '101', station_id: 2, at: 1 }, { bib: '102', station_id: 1, at: 1 }]);
		expect(taggedCount(members, seen, 2)).toBe(1);
	});
});

describe('newlyStarted', () => {
	const bt = (id: number, gun_ms: number | null): Batch => ({ id, name: String(id), category_id: 10, gun_ms });
	it('the first poll of a session announces nothing, however many waves are already running', () => {
		expect(newlyStarted(null, [bt(1, 5000), bt(2, null)])).toEqual([]);
	});
	it('a gun going from unset to set announces', () => {
		const prev = gunsOf([bt(1, null), bt(2, null)]);
		expect(newlyStarted(prev, [bt(1, 5000), bt(2, null)]).map((b) => b.id)).toEqual([1]);
	});
	it('an unchanged gun does not announce again', () => {
		expect(newlyStarted(gunsOf([bt(1, 5000)]), [bt(1, 5000)])).toEqual([]);
	});
	it('a corrected gun time does not announce: the wave already went', () => {
		expect(newlyStarted(gunsOf([bt(1, 5000)]), [bt(1, 7000)])).toEqual([]);
	});
	it('a batch first seen already started does not announce', () => {
		expect(newlyStarted(gunsOf([bt(1, null)]), [bt(1, null), bt(2, 5000)])).toEqual([]);
	});
	it('two batches fired together both announce', () => {
		const prev = gunsOf([bt(1, null), bt(2, null)]);
		expect(newlyStarted(prev, [bt(1, 5000), bt(2, 5000)]).map((b) => b.id)).toEqual([1, 2]);
	});
	it('an undone gun can be fired again and announces', () => {
		expect(newlyStarted(gunsOf([bt(1, null)]), [bt(1, 9000)]).map((b) => b.id)).toEqual([1]);
	});
});

describe('applyLocal', () => {
	const tap = (bib: string, read_at_ms: number, voided = false, station = 'CP1') => ({ bib, station, read_at_ms, voided });
	it('an unsynced tap shows at once', () => {
		const m = applyLocal(seenBy([]), [tap('101', 500)], 2, 'CP1');
		expect(m.get('101')!.get(2)).toBe(500);
	});
	it('a tap made at another station does not bleed into this one', () => {
		const m = applyLocal(seenBy([]), [tap('101', 500, false, 'CP2')], 2, 'CP1');
		expect(m.get('101')).toBe(undefined);
	});
	it('an undo hides this device own tap', () => {
		const m = applyLocal(seenBy([{ bib: '101', station_id: 2, at: 500 }]), [tap('101', 500, true)], 2, 'CP1');
		expect(m.get('101')!.has(2)).toBe(false);
	});
	it('a later read from another device survives an undo, so a re-tagged runner is not lost', () => {
		const m = applyLocal(seenBy([{ bib: '101', station_id: 2, at: 900 }]), [tap('101', 500, true)], 2, 'CP1');
		expect(m.get('101')!.get(2)).toBe(900);
	});
	it('a later read also wins over a stale local tap', () => {
		const m = applyLocal(seenBy([{ bib: '101', station_id: 2, at: 900 }]), [tap('101', 500)], 2, 'CP1');
		expect(m.get('101')!.get(2)).toBe(900);
	});
});

describe('lastThrough', () => {
	it('is null while anyone is still out', () => {
		const seen = seenBy([{ bib: '101', station_id: 2, at: 500 }]);
		expect(lastThrough(members, seen, 2)).toBe(null);
	});
	it('is the latest arrival once everyone is in', () => {
		const seen = seenBy(members.map((m, i) => ({ bib: m.bib, station_id: 2, at: 500 + i * 100 })));
		expect(lastThrough(members, seen, 2)).toBe(700);
	});
	it('an empty batch has nobody to wait for', () => {
		expect(lastThrough([], seenBy([]), 2)).toBe(null);
	});
	it('a read at another station does not count as through here', () => {
		const seen = seenBy(members.map((m) => ({ bib: m.bib, station_id: 3, at: 500 })));
		expect(lastThrough(members, seen, 2)).toBe(null);
	});
});

describe('stampFor', () => {
	it('uses the server clock for a prompt tap', () => expect(stampFor(100_000, 101_500)).toBe(101_500));
	it('keeps the phone time for a tap that waited offline', () => expect(stampFor(100_000, 200_000)).toBe(100_000));
	it('keeps the phone time when it claims to be far in the future', () => expect(stampFor(300_000, 100_000)).toBe(300_000));
});

describe('undoLocked', () => {
	// course: start 1, CP 2, CP 3, finish 4
	const course = [1, 2, 3, 4];
	const at = (stations: number[]) => seenBy(stations.map((id) => ({ bib: '7', station_id: id, at: id * 100 })));
	it('free while the runner has no later read', () => {
		expect(undoLocked('7', at([1, 2]), 2, course, [4])).toBe(false);
		expect(undoLocked('8', at([1, 2]), 2, course, [4])).toBe(false);
	});
	it('locked once they reach a later checkpoint or the finish', () => {
		expect(undoLocked('7', at([1, 2, 3]), 2, course, [4])).toBe(true);
		expect(undoLocked('7', at([1, 2, 4]), 2, course, [4])).toBe(true);
	});
	it('a finish read anywhere locks a checkpoint off the course; the finish marshal may still undo their own tap', () => {
		expect(undoLocked('7', at([2, 4]), 9, course, [4])).toBe(true);
		expect(undoLocked('7', at([1, 4]), 4, course, [4])).toBe(false);
	});
});

describe('finish added before a checkpoint (ord: Start, Finish, CP1)', () => {
	const st = [
		{ id: 1, kind: 'start', ord: 0 },
		{ id: 2, kind: 'finish', ord: 1 },
		{ id: 3, kind: 'checkpoint', ord: 2 }
	];
	const c = defaultCourse(st).map((s) => s.id); // [1, 3, 2]
	it('a runner read at the finish is missed at the checkpoint, not incoming', () => {
		const seen = seenBy([{ bib: '101', station_id: 1, at: 1 }, { bib: '101', station_id: 2, at: 9 }]);
		expect(runnerState('101', seen, 3, c)).toBe('missed');
	});
	it('a runner only read at the start is incoming at the checkpoint, and one read at the checkpoint is incoming at the finish', () => {
		expect(runnerState('102', seenBy([{ bib: '102', station_id: 1, at: 1 }]), 3, c)).toBe('incoming');
		expect(runnerState('103', seenBy([{ bib: '103', station_id: 3, at: 5 }]), 2, c)).toBe('incoming');
	});
});

describe('stampShift', () => {
	it('a prompt single tap gets the server time, as stampFor gives', () => expect(100_000 + stampShift([100_000], 101_500)).toBe(101_500));
	it('an IN and an OUT sent together keep their spacing', () => {
		const shift = stampShift([100_000, 106_000], 107_000);
		expect([100_000 + shift, 106_000 + shift]).toEqual([101_000, 107_000]);
	});
	it('a batch that waited offline keeps the phone times', () => expect(stampShift([100_000, 106_000], 500_000)).toBe(0));
	it('nothing to stamp', () => expect(stampShift([], 1)).toBe(0));
});

describe('IN and OUT overlays', () => {
	it('applyLocal on the IN taps and on the OUT taps keeps them apart', () => {
		const taps = [
			{ bib: '101', station: 'CP1', read_at_ms: 1000, voided: false, out: false },
			{ bib: '101', station: 'CP1', read_at_ms: 9000, voided: false, out: true }
		];
		const ins = applyLocal(seenBy([]), taps.filter((t) => !t.out), 2, 'CP1');
		const outs = applyLocal(seenBy([]), taps.filter((t) => t.out), 2, 'CP1');
		expect(ins.get('101')?.get(2)).toBe(1000);
		expect(outs.get('101')?.get(2)).toBe(9000);
	});
});

describe('marshalBeat', () => {
	it('is a heartbeat the server accepts, with the phone, its station and what it still has to send', () => {
		const b = parseHeartbeat(marshalBeat({ deviceId: 'M-1a2b', name: 'Ana Cruz', station: { name: 'CP1', kind: 'checkpoint' }, pending: 3, lastTapMs: 1_700_000_000_000, nowMs: 1_700_000_001_000 }));
		expect(b).toMatchObject({ laptopId: 'M-1a2b', laptopName: 'Ana Cruz', appVersion: 'marshal', pending: 3 });
		expect(b?.stations).toEqual([expect.objectContaining({ name: 'CP1', pending: 3, lastReadMs: 1_700_000_000_000 })]);
	});
	it('before a station is picked it reports no station', () => {
		expect(parseHeartbeat(marshalBeat({ deviceId: 'M-1', name: 'Ana Cruz', station: null, pending: 0, lastTapMs: null, nowMs: 1 }))?.stations).toEqual([]);
	});
});

describe('marshal wait', () => {
	it('parseWaitCfg: defaults for anything missing or out of range', () => {
		expect(parseWaitCfg(null)).toEqual({ lockS: 5, graceS: 10, count: 'after' });
		expect(parseWaitCfg('not json')).toEqual({ lockS: 5, graceS: 10, count: 'after' });
		expect(parseWaitCfg('{"lockS":3,"graceS":20,"count":"all"}')).toEqual({ lockS: 3, graceS: 20, count: 'all' });
		expect(parseWaitCfg({ lockS: -1, graceS: 9999, count: 'x' })).toEqual({ lockS: 5, graceS: 10, count: 'after' });
	});
	it("waitCredit 'after': only the time past lock + grace", () => {
		const cfg = { lockS: 5, graceS: 10, count: 'after' as const };
		expect(waitCredit(0, 40_000, cfg)).toBe(25_000);
		expect(waitCredit(0, 12_000, cfg)).toBe(0);
		expect(waitCredit(0, 15_000, cfg)).toBe(0);
	});
	it("waitCredit 'all': the whole wait once past lock + grace", () => {
		const cfg = { lockS: 5, graceS: 10, count: 'all' as const };
		expect(waitCredit(0, 40_000, cfg)).toBe(40_000);
		expect(waitCredit(0, 15_000, cfg)).toBe(0);
	});
});

describe('hand-off along the course', () => {
	const r = route([1, 2, 3, 4], (id) => id === 1); // 1 = Start, then CP1, CP2, Finish
	const outs = (...o: [string, number][]) => new Map(o.map(([bib, st]) => [bib, new Map([[st, 1]])]));
	it('route drops Start, so the first station is the one after it', () => {
		expect(r).toEqual([2, 3, 4]);
	});
	it('the first station is up next as soon as the gun fires, not before', () => {
		expect(upNext('A', 2, r, outs(), true)).toBe(true);
		expect(upNext('A', 2, r, outs(), false)).toBe(false);
	});
	it('a later station waits for the OUT at the station before it', () => {
		expect(upNext('A', 3, r, outs(), true)).toBe(false); // gun fired, but CP1 has not sent them
		expect(upNext('A', 3, r, outs(['A', 2]), true)).toBe(true);
		expect(upNext('A', 4, r, outs(['A', 2]), true)).toBe(false); // CP2 has not sent them yet
		expect(upNext('A', 4, r, outs(['A', 3]), true)).toBe(true);
		expect(upNext('B', 3, r, outs(['A', 2]), true)).toBe(false); // someone else's OUT
	});
	it('a category that skips a station hands off to the one after it', () => {
		const skip = route([1, 2, 4], (id) => id === 1);
		expect(upNext('A', 4, skip, outs(['A', 2]), true)).toBe(true);
		expect(upNext('A', 3, skip, outs(['A', 2]), true)).toBe(false); // not on this course
	});
	it('a station not on the route is never up next', () => {
		expect(upNext('A', 1, r, outs(), true)).toBe(false);
	});
	it('outsGained finds only OUTs that are new', () => {
		const before = [{ bib: 'A', station_id: 2, out_at: 10 }, { bib: 'B', station_id: 2, out_at: null }, { bib: 'C', station_id: 2 }];
		const after = [{ bib: 'A', station_id: 2, out_at: 10 }, { bib: 'B', station_id: 2, out_at: 20 }, { bib: 'C', station_id: 2 }, { bib: 'D', station_id: 3, out_at: 30 }];
		expect(outsGained(before, after)).toEqual([{ bib: 'B', station_id: 2 }, { bib: 'D', station_id: 3 }]);
		expect(outsGained(after, after)).toEqual([]);
		expect(outsGained(after, before)).toEqual([]);
	});
});

describe('released (Start with or without IN and OUT)', () => {
	it('without IN/OUT the gun sends a group on', () => {
		expect(released(false, { gun_ms: 5, out_ms: null })).toBe(true);
		expect(released(false, { gun_ms: null })).toBe(false);
	});
	it('with IN/OUT only the OUT does', () => {
		expect(released(true, { gun_ms: 5, out_ms: null })).toBe(false);
		expect(released(true, { gun_ms: 5, out_ms: 9 })).toBe(true);
		expect(released(true, undefined)).toBe(false);
	});
});

describe('upNext with a Start that has IN and OUT', () => {
	const r = [1, 2, 3]; // Start, CP1, CP2
	const o = (...x: [string, number][]) => new Map(x.map(([b, st]) => [b, new Map([[st, 9]])]));
	it('the Start follows the gun', () => {
		expect(upNext('A', 1, r, o(), true)).toBe(true);
		expect(upNext('A', 1, r, o(), false)).toBe(false);
	});
	it('the first station follows the runner Start OUT or the wave being sent on', () => {
		expect(upNext('A', 2, r, o(), true)).toBe(false);
		expect(upNext('A', 2, r, o(['A', 1]), true)).toBe(true);
		expect(upNext('B', 2, r, o(['A', 1]), true)).toBe(false); // someone else's OUT
		expect(upNext('A', 2, r, o(), true, true)).toBe(true);
	});
	it('a later station ignores the wave release', () => {
		expect(upNext('A', 3, r, o(), true, true)).toBe(false);
		expect(upNext('A', 3, r, o(['A', 2]), true)).toBe(true);
	});
});
