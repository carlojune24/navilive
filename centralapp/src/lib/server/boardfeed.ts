import { q } from './db';
import { changeVersion, subscribe } from './live';
import { coalesce } from '$lib/coalesce';
import { diffSnap, type Patch, type Snap } from '$lib/boardDelta';
import { parseWaitCfg } from '$lib/marshal';

/**
 * Per event, the last marshal board and the patches between boards. Every change notification recomputes the board once,
 * diffs it against the last one and hands each connected phone the small patch; /board (the full board) is only for a
 * phone that opens, falls too far behind, or runs its safety poll. One computation serves every phone.
 */
type Feed = {
	epoch: number; // a restart starts a new epoch, so a phone from before it asks for the full board
	seq: number;
	snap: Snap | null;
	version: number;
	at: number;
	buf: Patch[]; // the last KEEP patches, for a phone that reconnects
	subs: Set<(p: Patch) => void>;
	tail: Promise<unknown>;
	stop?: () => void;
};
const KEEP = 300;
// shortcut: feeds of finished events stay in memory (about 1 MB each); drop them on idle if many events ever run at once
const feeds = new Map<number, Feed>();

const feedOf = (id: number) => feeds.get(id) ?? (feeds.set(id, { epoch: Date.now(), seq: 0, snap: null, version: -1, at: 0, buf: [], subs: new Set(), tail: Promise.resolve() }), feeds.get(id)!);

function refresh(id: number, f: Feed) {
	const run = f.tail.then(async () => {
		// a change notification makes the board stale at once; 1.5 s is the most it is ever reused
		if (f.snap && f.version === changeVersion() && Date.now() - f.at < 1500) return;
		const version = changeVersion();
		const next = await compute(id);
		const body = f.snap && diffSnap(f.snap, next);
		f.snap = next;
		f.version = version;
		f.at = Date.now();
		if (body) {
			const patch: Patch = { e: f.epoch, from: f.seq, id: ++f.seq, ...body };
			f.buf.push(patch);
			if (f.buf.length > KEEP) f.buf.shift();
			f.subs.forEach((s) => s(patch));
		}
	});
	f.tail = run.catch(() => {});
	return run;
}

/** The full board and the cursor it is current to (the phone then asks for patches after it). */
export async function boardState(id: number) {
	const f = feedOf(id);
	await refresh(id, f);
	return { snap: f.snap!, cursor: `${f.epoch}.${f.seq}` }; // read in one tick: board and cursor always match
}

/** Patches after `cursor`, or null when it is another run or too old (the phone fetches the full board). */
export function patchesSince(id: number, cursor: string | null) {
	const f = feedOf(id);
	const m = /^(\d+)\.(\d+)$/.exec(cursor ?? '');
	if (!m || +m[1] !== f.epoch || +m[2] > f.seq) return null;
	const n = +m[2];
	if (n === f.seq) return [];
	return f.buf.length && f.buf[0].id <= n + 1 ? f.buf.filter((p) => p.id > n) : null;
}

/** Live patches for one phone. While anyone listens, every change notification recomputes the board (coalesced). */
export function subscribePatches(id: number, send: (p: Patch) => void) {
	const f = feedOf(id);
	f.subs.add(send);
	if (!f.stop) {
		const burst = coalesce(() => void refresh(id, f).catch(() => {}), 200);
		const off = subscribe((eventId) => eventId === id && burst.ping());
		f.stop = () => (off(), burst.stop());
	}
	return () => {
		f.subs.delete(send);
		if (!f.subs.size) (f.stop?.(), (f.stop = undefined));
	};
}

/** Everything the marshal tagging page needs, in one trip. bigints are cast to float8 so they arrive as numbers. */
async function compute(eventId: number): Promise<Snap> {
	const [stations, categories, batches, participants, tagged, courses, waitRow, evRow] = await Promise.all([
		// name stays what the stations send (taps post it back); label is only shown
		q('select id, name, label, kind, ord from stations where event_id=$1 order by ord, id', [eventId]),
		q('select id, name, gun_ms::float8 as gun_ms, out_ms::float8 as out_ms from categories where event_id=$1 and archived_at is null order by sort, name', [eventId]),
		q('select b.id, b.name, b.category_id, b.shared, b.gun_ms::float8 as gun_ms, b.out_ms::float8 as out_ms from batches b join categories c on c.id=b.category_id where c.event_id=$1 order by (case when b.name ~ \'^[0-9]{1,9}$\' then b.name::int end), b.name, b.id', [eventId]),
		// members: a team's runners (duo, relay), shown on the marshal's card
		q(
			`select p.bib, p.name, p.tag, p.category_id, p.batch_id,
			 (select coalesce(json_agg(tm.name order by tm.leg, tm.id), '[]'::json) from team_members tm where tm.participant_id=p.id) as members
			 from participants p where p.event_id=$1 order by p.bib`,
			[eventId]
		),
		// one row per bib per station: drives both "already tagged here" and the incoming/missed badges.
		// at = arrival (first read that is not a marshal OUT, a WAIT included), out_at = first OUT,
		// wait_at = first marshal WAIT, in_at = first read that is neither (the IN that ends a wait); any can be null
		q(
			`select r.bib, r.station_id, (min(r.read_at_ms) filter (where not r.is_out))::float8 as at, (min(r.read_at_ms) filter (where r.is_out))::float8 as out_at,
			        (min(r.read_at_ms) filter (where r.is_wait))::float8 as wait_at, (min(r.read_at_ms) filter (where not r.is_out and not r.is_wait))::float8 as in_at from reads r
			 where r.event_id=$1 and not r.voided and r.station_id is not null and r.bib is not null
			 group by r.bib, r.station_id`,
			[eventId]
		),
		// a category that skips a station: without this the marshal there flags its runners as missed
		q('select cc.category_id, cc.station_id from category_courses cc join categories c on c.id=cc.category_id where c.event_id=$1 order by cc.category_id, cc.ord', [eventId]),
		// the WAIT rule from Settings, so the phones count down the same lock and grace the results apply
		q<{ value: string }>("select value from app_settings where key='marshal_wait'"),
		q<{ start_in_out: boolean }>('select start_in_out from events where id=$1', [eventId])
	]);
	return { stations, categories, batches, participants, tagged, courses, waitCfg: parseWaitCfg(waitRow[0]?.value ?? null), startInOut: !!evRow[0]?.start_in_out } as Snap;
}
