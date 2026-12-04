import { describe, expect, it } from 'vitest';
import { autoOuts } from './autoclose';

const course = [
	{ id: 1, kind: 'start' },
	{ id: 2, kind: 'checkpoint' },
	{ id: 3, kind: 'checkpoint' },
	{ id: 4, kind: 'checkpoint' },
	{ id: 5, kind: 'finish' }
];
const s = (h: number, m: number, sec = 0) => ((h * 60 + m) * 60 + sec) * 1000;

describe('autoOuts', () => {
	it('closes a checkpoint 1 s before the IN at the next one', () => {
		expect(autoOuts(course, [{ station_id: 2, read_at_ms: s(8, 0) }, { station_id: 3, read_at_ms: s(8, 10) }])).toEqual([{ station_id: 2, read_at_ms: s(8, 9, 59) }]);
	});
	it('leaves a checkpoint that has a real OUT', () => {
		expect(autoOuts(course, [{ station_id: 2, read_at_ms: s(8, 0) }, { station_id: 2, read_at_ms: s(8, 5), out: true }, { station_id: 3, read_at_ms: s(8, 10) }])).toEqual([]);
	});
	it('nothing while there is no later arrival, or it is under 1 s after the IN', () => {
		expect(autoOuts(course, [{ station_id: 2, read_at_ms: s(8, 0) }])).toEqual([]);
		expect(autoOuts(course, [{ station_id: 2, read_at_ms: 5000 }, { station_id: 3, read_at_ms: 5500 }])).toEqual([]);
	});
	it('a skipped checkpoint: closes at the arrival further on', () => {
		expect(autoOuts(course, [{ station_id: 2, read_at_ms: s(8, 0) }, { station_id: 4, read_at_ms: s(8, 20) }])).toEqual([{ station_id: 2, read_at_ms: s(8, 19, 59) }]);
	});
	it('never closes the start or the finish; the finish arrival closes the last checkpoint', () => {
		const got = autoOuts(course, [{ station_id: 1, read_at_ms: s(7, 0) }, { station_id: 4, read_at_ms: s(8, 0) }, { station_id: 5, read_at_ms: s(8, 30) }]);
		expect(got).toEqual([{ station_id: 4, read_at_ms: s(8, 29, 59) }]);
	});
	it('uses the event gap; none when the gap reaches back to the IN', () => {
		const reads = [{ station_id: 2, read_at_ms: s(8, 0) }, { station_id: 3, read_at_ms: s(8, 10) }];
		expect(autoOuts(course, reads, 60000)).toEqual([{ station_id: 2, read_at_ms: s(8, 9) }]);
		expect(autoOuts(course, reads, 600000)).toEqual([]);
	});
	it('a WAIT at the next station counts as the arrival', () => {
		expect(autoOuts(course, [{ station_id: 2, read_at_ms: s(8, 0) }, { station_id: 3, read_at_ms: s(8, 10) }, { station_id: 3, read_at_ms: s(8, 12) }])).toEqual([{ station_id: 2, read_at_ms: s(8, 9, 59) }]);
	});
});
