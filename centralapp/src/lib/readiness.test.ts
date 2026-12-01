import { describe, expect, it } from 'vitest';
import { readiness, type ReadyInput } from './readiness';

const NOW = 1_000_000;
const ready: ReadyInput = {
	published: true,
	stations: [{ name: 'Start', kind: 'start' }, { name: 'Finish', kind: 'finish' }],
	laptops: [{ laptop_name: 'L1', last_seen_ms: NOW - 1000, clock_skew_ms: 100, payload: { stations: [{ name: 'start' }, { name: 'Finish' }], pending: 0, lastError: '' } }],
	categories: [{ name: '5K', gun_ms: null, release: 'checkpoints', n: 2 }],
	participants: [{ bib: '1', tag: 'T1', category_id: 1 }, { bib: '2', tag: 'T2', category_id: 1 }],
	readsTotal: 0,
	firstReadMs: null
};
const problems = (d: Partial<ReadyInput>) => readiness({ ...ready, ...d }, NOW).filter((c) => c.level !== 'ok');

describe('readiness', () => {
	it('a ready event has no problems, only what the board shows', () => {
		expect(readiness(ready, NOW)).toEqual([{ level: 'ok', text: '5K: the public board shows checkpoints only, finishes held back.', tab: 'progress' }]);
	});
	it('missing start or finish, draft event and no participants fail', () => {
		const p = problems({ stations: [{ name: 'CP1', kind: 'checkpoint' }], published: false, participants: [] });
		expect(p.filter((c) => c.level === 'fail').map((c) => c.tab)).toEqual(['stations', 'stations', 'connect', 'participants']);
	});
	it('a station without an online laptop is a warning, matched by name ignoring case', () => {
		expect(problems({ laptops: [{ ...ready.laptops[0], last_seen_ms: NOW - 60_000 }] })[0].text).toMatch(/No station laptop online for Start, Finish/);
	});
	it('a wrong clock fails; unsent reads and a sync error warn', () => {
		const p = problems({ laptops: [{ ...ready.laptops[0], clock_skew_ms: -5000, payload: { ...ready.laptops[0].payload, pending: 3, lastError: 'timeout' } }] });
		expect(p.map((c) => c.level)).toEqual(['fail', 'warn', 'warn']);
		expect(p[0].text).toMatch(/off by 5.0 s/);
	});
	it('reads over 12 hours old look like test reads; a race under way does not', () => {
		expect(problems({ readsTotal: 4, firstReadMs: NOW - 13 * 3600_000 })[0].tab).toBe('reads');
		expect(problems({ readsTotal: 4, firstReadMs: NOW - 2 * 3600_000 })).toEqual([]);
	});
	it('runners with no category or no tag, and empty categories, warn', () => {
		const p = problems({ participants: [{ bib: '1', tag: '', category_id: null }], categories: [...ready.categories, { name: '10K', gun_ms: null, release: 'released', n: 0 }] });
		expect(p.map((c) => c.text)).toEqual([
			'1 participant has no category, so they get no result: 1.',
			'1 participant has no tag and can only be tagged by hand: 1.',
			'No participants in 10K.'
		]);
	});
});
