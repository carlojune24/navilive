// Marshal patch stream: phones get what changed on the board, only for started batches, and resume after a drop.
import { group, check, note, login, act, api, sql, createEvent, file, results, db, BASE } from './lib.mjs';
import { applyPatch } from '../src/lib/boardDelta.ts';

await login('qa-admin-pass-123');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = await createEvent('QA Patch Stream');
const P = `/admin/${ev.slug}`;
const KEY = ev.api_key;
await act(P, 'addStation', { name: 'CP1', kind: 'checkpoint' });
await act(P, 'addCategory', { name: 'DUO' });
const [cat] = await sql('select id from categories where event_id=$1', [ev.id]);
let csv = 'bib,name,tag\n';
for (let i = 0; i < 12; i++) csv += `${100 + i},Team ${i},T${100 + i}\n`;
await act(P, 'importCsv', { category: String(cat.id), file: file('d.csv', csv) });
const people = await sql('select id, bib from participants where event_id=$1 order by bib::int', [ev.id]);
const idOf = Object.fromEntries(people.map((p) => [p.bib, String(p.id)]));
for (const [a, b] of [[0, 3], [3, 6], [6, 9]]) await act(P, 'createBatch', { category: cat.id, ids: people.slice(a, b).map((p) => String(p.id)) });
const bat = Object.fromEntries((await sql('select id, name from batches where category_id=$1', [cat.id])).map((b) => [b.name, b.id]));

const fresh = async () => (await api('GET', `/api/events/${ev.slug}/board`, { key: KEY })).json;
const tap = (bib, at = Date.now()) => api('POST', `/api/events/${ev.slug}/reads`, { key: KEY, body: { reads: [{ tag: `BIB-${bib}`, bib, station: 'CP1', read_at_ms: at, device_id: `Marshal ${bib}`, server_time: true }] } });

/** A phone: the stream with an optional resume cursor; frames land in `got` with the time they arrived. */
function phone(cursor) {
	const got = [];
	const ctl = new AbortController();
	const ready = (async () => {
		const res = await fetch(`${BASE}/api/events/${ev.slug}/board/stream`, { headers: { authorization: `Bearer ${KEY}`, ...(cursor ? { 'last-event-id': cursor } : {}) }, signal: ctl.signal });
		const rd = res.body.getReader();
		let buf = '';
		(async () => {
			try {
				for (;;) {
					const { done, value } = await rd.read();
					if (done) break;
					buf += new TextDecoder().decode(value);
					for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
						const f = buf.slice(0, i);
						buf = buf.slice(i + 2);
						if (f.startsWith('data: ')) got.push({ at: performance.now(), ...JSON.parse(f.slice(6)), bytes: f.length });
					}
				}
			} catch {}
		})();
	})();
	return { got, ready, close: () => ctl.abort() };
}

group('Marshal patch stream');
const board0 = await fresh();
check('the full board carries a cursor', /^\d+\.\d+$/.test(board0.cursor ?? ''), String(board0.cursor));
const boardKB = Math.round(JSON.stringify(board0).length / 1024);
let mine = structuredClone(board0); // a phone's board, kept only by applying patches
const apply = (frames) => { for (const f of frames) mine = applyPatch(mine, f); };
const a = phone(board0.cursor);
await a.ready;
await sleep(400);
check('a fresh stream with a current cursor gets no patch and no resync', a.got.length === 0, JSON.stringify(a.got));

// 1. a move between two unreleased batches is not sent
await act(P, 'assignBatch', { category: cat.id, batch: bat['2'], bibs: '100', move: '1' });
await sleep(900);
check('moving a team between two UNRELEASED batches sends the phones nothing', a.got.length === 0, JSON.stringify(a.got).slice(0, 200));

// 2. a tap is a few hundred bytes, not the board
const t0 = performance.now();
await tap('104');
await sleep(900);
const tp = a.got.find((f) => f.k === 'patch' && f.t?.some?.((r) => r.bib === '104'));
check('a tap arrives as a one-row patch', !!tp && tp.t.length === 1 && !tp.p && !tp.whole, JSON.stringify(tp).slice(0, 200));
note(`tap patch ${tp?.bytes} bytes vs full board ${boardKB} KB; arrived ${Math.round((tp?.at ?? 0) - t0)} ms after the tap was posted`);
check('the tap patch is under 1 KB', !!tp && tp.bytes < 1024, String(tp?.bytes));

// 3. release: final team list (including the team moved in before the gun) + the batch slice
const before = a.got.length;
const t1 = performance.now();
await act(P, 'startGun', { id: bat['2'], kind: 'batch' });
await sleep(900);
const rel = a.got.slice(before).find((f) => f.rel);
check('releasing a batch sends its final team list', !!rel && rel.rel[bat['2']]?.includes('100') && rel.rel[bat['2']].length === 4, JSON.stringify(rel).slice(0, 300));
check('the release patch carries the batch gun', !!rel && rel.whole?.batches?.find((b) => b.id === bat['2'])?.gun_ms > 0);
note(`release patch ${rel?.bytes} bytes, ${Math.round((rel?.at ?? 0) - t1)} ms after the action`);

// 4. a team leaves a started batch: pushed at once
const before2 = a.got.length;
await act(P, 'removeFromBatch', { id: idOf['103'] });
await sleep(900);
const rm = a.got.slice(before2).find((f) => f.p?.some((x) => x.bib === '103' && x.batch_id === null));
check('taking a team out of a STARTED batch is pushed', !!rm, JSON.stringify(a.got.slice(before2)).slice(0, 300));

// 5. a phone that applies only patches ends with the same board as a fresh fetch
apply(a.got.filter((f) => f.k === 'patch'));
const truth = await fresh();
const norm = (b) => JSON.stringify({ ...b, cursor: 0, serverMs: 0, participants: [...b.participants].sort((x, y) => x.bib.localeCompare(y.bib)), tagged: [...b.tagged].sort((x, y) => `${x.bib}|${x.station_id}`.localeCompare(`${y.bib}|${y.station_id}`)) });
// the one hidden thing: team 100 moved between unreleased batches earlier; at release it is in the final list, so it matches
check('patches alone rebuild exactly the board a fresh fetch gives', norm(mine) === norm(truth), `${norm(mine).length} vs ${norm(truth).length}`);

// 6. reconnect: replay what was missed; a bad or old cursor is told to resync
a.close();
const gone = mine.cursor;
await tap('107', Date.now() - 1000);
await sleep(500);
const b = phone(gone);
await b.ready;
await sleep(500);
check('a phone that reconnects gets exactly what it missed', b.got.length === 1 && b.got[0].k === 'patch' && b.got[0].t?.some?.((r) => r.bib === '107'), JSON.stringify(b.got).slice(0, 300));
apply(b.got);
check('and ends identical to a fresh board', norm(mine) === norm(await fresh()));
b.close();
const c = phone('1.5');
await c.ready;
await sleep(400);
check('a cursor from another server run is told to fetch the full board', c.got.length === 1 && c.got[0].k === 'resync', JSON.stringify(c.got));
c.close();
const d = phone(null);
await d.ready;
await sleep(400);
check('a stream with no cursor is told to fetch the full board', d.got.length === 1 && d.got[0].k === 'resync', JSON.stringify(d.got));
d.close();

// 7. many phones all get the same patch
const cur = (await fresh()).cursor;
const crowd = Array.from({ length: 60 }, () => phone(cur));
await Promise.all(crowd.map((p) => p.ready));
await sleep(300);
const t2 = performance.now();
await tap('108');
await sleep(1200);
const lat = crowd.map((p) => p.got.find((f) => f.t?.some?.((r) => r.bib === '108'))?.at - t2).filter((x) => x > 0).sort((x, y) => x - y);
note(`60 phones: tap -> patch p50 ${Math.round(lat[Math.floor(lat.length / 2)])} ms, max ${Math.round(lat[lat.length - 1])} ms`);
check('60 open phones all receive a tap patch', lat.length === 60, `${lat.length}/60`);
check('every phone had it within 1.5 s', lat.length === 60 && lat[lat.length - 1] < 1500, `max ${Math.round(lat[lat.length - 1])}`);
crowd.forEach((p) => p.close());

const f = results.filter((r) => !r.ok);
console.log(`\nPhase 7: ${results.length - f.length}/${results.length} passed`);
await db.end();
