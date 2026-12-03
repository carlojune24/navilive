import { describe, expect, it } from 'vitest';
import { parseMarshalBackup, parseReadsFile } from './readfile';

const CSV = 'epoch_ms,station,bib,runner,tag,device,seq,voided,exact_time,note\n1760000000123,Checkpoint1,3,Ivan,AB12,MANUAL,1,false,true,\n1760000001000,"Check, 2",,,\'-5,R1,2,true,true,\n';

describe('parseReadsFile', () => {
	it('reads the station app CSV with the exact device, time and tag the live upload sends', () => {
		const { reads, error } = parseReadsFile('reads.csv', CSV);
		expect(error).toBeUndefined();
		expect(reads[0]).toEqual({ tag: 'AB12', bib: '3', station: 'Checkpoint1', read_at_ms: 1760000000123, device_id: 'MANUAL', voided: false, src: '' });
		expect(reads[1]).toMatchObject({ tag: '-5', station: 'Check, 2', bib: null, device_id: 'R1', voided: true }); // formula-guard quote removed
	});
	it('reads both JSON exports', () => {
		const merge = JSON.stringify({ format: 'race-tracker-reads-v1', reads: [{ device_id: 'D', tag: 'T', read_at_ms: 5, station: null, voided: 0 }] });
		const all = JSON.stringify({ reads: [{ device: 'D', tag: 'T', time_ms: 5, station: 'S', bib: '9', voided: true }] });
		expect(parseReadsFile('a.json', merge).reads[0]).toMatchObject({ device_id: 'D', tag: 'T', read_at_ms: 5, station: '', voided: false, src: '' });
		const withId = JSON.stringify({ format: 'race-tracker-reads-v1', reads: [{ device_id: 'D', boot_id: 'b7', seq: 3, tag: 'T', read_at_ms: 5 }] });
		expect(parseReadsFile('c.json', withId).reads[0].src).toBe('b7:3'); // same identity the live upload sends
		expect(parseReadsFile('b.json', all).reads[0]).toMatchObject({ device_id: 'D', bib: '9', voided: true });
	});
	it('rejects the whole file rather than guess: no device column, bad time, wrong file', () => {
		expect(parseReadsFile('x.csv', 'epoch_ms,tag\n5,A\n').error).toMatch(/device/);
		expect(parseReadsFile('x.csv', 'epoch_ms,tag,device\nsoon,A,D\n').error).toMatch(/bad read time/);
		expect(parseReadsFile('x.csv', 'name,age\nBob,3\n').error).toMatch(/epoch_ms/);
		expect(parseReadsFile('x.json', '{"runners":[]}').error).toMatch(/reads/);
	});
});

describe('parseMarshalBackup', () => {
	const file = (o: object) => JSON.stringify({ v: 1, slug: 'race', exported_at: 1, ...o });
	const tap = { tag: 'BIB-D109', bib: 'D109', station: 'STATION 1', read_at_ms: 1796261277700, voided: false, out: false, wait: true, device_id: 'carlo ca' };
	it('keeps kind and marks taps as marshal taps', () => {
		const r = parseMarshalBackup(file({ reads: [tap, { ...tap, wait: false, read_at_ms: 1796261287571 }] }), 'race')!;
		expect(r.error).toBeUndefined();
		expect(r.reads.map((x) => [x.wait, x.out, x.server_time])).toEqual([[true, false, true], [false, false, true]]);
	});
	it('rejects another event and bad rows; ignores station files', () => {
		expect(parseMarshalBackup(file({ reads: [tap] }), 'other')!.error).toMatch(/not this one/);
		expect(parseMarshalBackup(file({ reads: [{ ...tap, read_at_ms: 'x' }] }), 'race')!.error).toMatch(/Row 1/);
		expect(parseMarshalBackup('{"reads":[]}', 'race')).toBeNull();
		expect(parseMarshalBackup('epoch_ms,tag', 'race')).toBeNull();
	});
});
