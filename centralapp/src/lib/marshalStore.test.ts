import { describe, expect, it } from 'vitest';
import { exportRows, mineKeyOf, parseImport, type Queued } from './marshalStore';

const t = (o: Partial<Queued> = {}): Queued => ({ bib: '12', tag: 'BIB-12', read_at_ms: 1000, station: 'CP1', voided: false, by: 'Ana', ...o });
const file = (reads: unknown[], slug = 'ev') => JSON.stringify({ v: 1, slug, exported_at: 1, reads });

describe('exportRows', () => {
	it('lists a tap once even if it is in both queue and mine, in its latest state', () => {
		const sent = t();
		const undone = t({ voided: true });
		const rows = exportRows([sent, undone], { [mineKeyOf(undone)]: undone }, 'M-1');
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ voided: true, device_id: 'Ana' });
	});
	it('keeps IN and OUT of one runner apart, and falls back to the device id', () => {
		const rows = exportRows([t({ by: '' }), t({ by: '', out: true, read_at_ms: 2000 })], {}, 'M-1');
		expect(rows.map((r) => [r.out, r.device_id])).toEqual([[false, 'M-1'], [true, 'M-1']]);
	});
	it('an imported tap goes out under the device that made it', () => expect(exportRows([t({ by: undefined, dev: 'M-9' })], {}, 'M-1')[0].device_id).toBe('M-9'));
});

describe('parseImport', () => {
	const row = { tag: 'BIB-5', bib: '5', station: 'CP1', read_at_ms: 5000, voided: false, out: false, wait: false, device_id: 'M-9' };
	it('takes new taps and keeps the original device id', () => {
		const r = parseImport(file([row]), 'ev', [], {}, 'M-1');
		expect(r.rows).toHaveLength(1);
		expect(r.rows?.[0].dev).toBe('M-9');
	});
	it('skips what the phone already has (importing the same file twice adds nothing)', () => {
		const have = t({ tag: 'BIB-5', bib: '5', read_at_ms: 5000 });
		const r = parseImport(file([row]), 'ev', [have], {}, 'M-1');
		expect(r.rows).toHaveLength(0);
		expect(r.same).toBe(1);
	});
	it('refuses another event, a bad file and bad rows', () => {
		expect(parseImport(file([row], 'other'), 'ev', [], {}, 'M-1').error).toMatch(/different event/);
		expect(parseImport('nope', 'ev', [], {}, 'M-1').rows).toBeNull();
		const r = parseImport(file([row, { ...row, tag: '' }, { ...row, read_at_ms: 1.5 }, null]), 'ev', [], {}, 'M-1');
		expect([r.rows?.length, r.bad]).toEqual([1, 3]);
	});
});
