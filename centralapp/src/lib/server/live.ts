import pg from 'pg';
import { DATABASE_URL } from '$app/env/private';
import { q, STATION_SHOWN } from './db';
import { MATCH } from './stationdata';
import { computeResults, type Mode } from '$lib/results';
import { parseConfig, resolveOptions } from '$lib/awardcfg';
import { applyRelease, type Level } from '$lib/release';
import { finishLine, recentFinishers } from '$lib/recent';
import { parseWaitCfg } from '$lib/marshal';

/**
 * `includeHiddenAwards` is for the organizer (admin pages, exports). The public board gets no awards while the
 * organizer has them hidden, and `awardsHidden` tells it why.
 */
// Every open board refetches on the same ping, so one computation serves all public requests that arrive together.
// Any change notification (version) makes the next request compute afresh; 1.5 s is the most a result is ever reused.
let version = 0;
const shared = new Map<string, { version: number; at: number; p: ReturnType<typeof compute> }>();
export async function loadResults(slug: string, mode: Mode, opts: { includeHiddenAwards?: boolean } = {}) {
	if (opts.includeHiddenAwards) return compute(slug, mode, opts); // the organizer always gets a fresh one
	start(); // version only moves while the LISTEN connection runs
	const key = `${slug}|${mode}`;
	const hit = shared.get(key);
	if (hit && hit.version === version && Date.now() - hit.at < 1500) {
		const r = await hit.p;
		// clock fields are per request: a reused payload must not shift the board's race clock
		return r && { ...r, serverMs: Date.now(), lastReadAgoMs: r.lastReadAgoMs === null ? null : r.lastReadAgoMs + (Date.now() - hit.at) };
	}
	const p = compute(slug, mode, opts);
	shared.set(key, { version, at: Date.now(), p });
	p.catch(() => shared.delete(key));
	return p;
}

async function compute(slug: string, mode: Mode, opts: { includeHiddenAwards?: boolean }) {
	const [ev] = await q<{ id: number; name: string; award_places: number; age_brackets: string; award_exclusive: boolean; award_config: unknown; finish_in_out: boolean; start_in_out: boolean; backdrop: string | null; bg_v: number | null }>(
		'select id, name, award_places, age_brackets, award_exclusive, award_config, finish_in_out, start_in_out, backdrop, (select (extract(epoch from b.updated_at)*1000)::float8 from event_champions_bg b where b.event_id=events.id) as bg_v from events where slug=$1',
		[slug]
	);
	if (!ev) return null;
	const [cats, ps, stations, reads, last, courseRows, batches, waitRow] = await Promise.all([
		q('select id, name, gun_ms, out_ms, rank_by from categories where event_id=$1 and archived_at is null order by sort, name', [ev.id]),
		q(`select p.id, p.bib, p.name, p.category_id, p.batch_id, p.gender, p.age, p.extra, (select (extract(epoch from ph.updated_at)*1000)::bigint from participant_photos ph where ph.participant_id=p.id) as photo, (select o.finish_ms::float8 from finish_overrides o where o.participant_id=p.id) as "finishOverride", p.penalty_ms::float8 as "penaltyMs", p.wait_ms::float8 as "waitMs", coalesce(p.release, b.release, c.release) as release, (select coalesce(json_agg(json_build_object('id',tm.id,'name',tm.name,'gender',tm.gender,'age',tm.age) order by tm.leg, tm.id),'[]'::json) from team_members tm where tm.participant_id=p.id) as members from participants p left join batches b on b.id=p.batch_id left join categories c on c.id=p.category_id where p.event_id=$1`, [ev.id]),
		q(`select id, ${STATION_SHOWN} as name, kind, ord from stations where event_id=$1`, [ev.id]),
		// a read belongs to the participant whose bib it carries, else whose tag matches
		q(
			`select p.id as pid, r.station_id, r.read_at_ms, r.device_id, r.source, r.is_out as out, r.is_wait as wait from reads r
			 join participants p on ${MATCH}
			 where r.event_id=$1 and not r.voided and r.station_id is not null`,
			[ev.id]
		),
		q<{ ago: number | null }>("select extract(epoch from now()-max(ingested_at))*1000 as ago from reads where event_id=$1", [ev.id]),
		q<{ category_id: number; station_id: number }>('select cc.category_id, cc.station_id from category_courses cc join categories c on c.id=cc.category_id where c.event_id=$1 order by cc.category_id, cc.ord', [ev.id]),
		q<{ id: number; name: string; category_id: number; gun_ms: number | null; out_ms: number | null }>('select b.id, b.name, b.category_id, b.gun_ms, b.out_ms from batches b join categories c on c.id=b.category_id where c.event_id=$1 order by (case when b.name ~ \'^[0-9]{1,9}$\' then b.name::int end), b.name, b.id', [ev.id]),
		// the marshal WAIT rule (Settings → Marshal wait time)
		q<{ value: string }>("select value from app_settings where key='marshal_wait'")
	]);
	const courses = new Map<number, number[]>();
	for (const r of courseRows) (courses.get(r.category_id) ?? courses.set(r.category_id, []).get(r.category_id)!).push(r.station_id);
	const { cfg } = parseConfig(ev.award_config); // always usable; bad stored values fall back to defaults
	const defaults = { places: ev.award_places, brackets: ev.age_brackets, exclusive: ev.award_exclusive };
	const hidden = !cfg.reveal && !opts.includeHiddenAwards;
	let categories = computeResults(cats, ps, stations, reads, mode, (id) => resolveOptions(defaults, cfg, id), (id) => courses.get(id), batches, parseWaitCfg(waitRow[0]?.value ?? null), ev.finish_in_out, ev.start_in_out);
	// taken before the release rules hide held finish reads; 30 so a batch filter on the board still has 5 to show
	categories = categories.map((c) => ({ ...c, recent: recentFinishers(c.course, c.progress, 30) }));
	const finishers = finishLine(categories, 5); // the Finish view: any category, with the unofficial time
	// the public only sees what the organizer has released; the admin and exports see everything
	if (!opts.includeHiddenAwards) {
		const level = new Map(ps.map((p) => [p.bib as string, (p.release ?? 'checkpoints') as Level]));
		categories = applyRelease(categories, (bib) => level.get(bib) ?? 'checkpoints');
	}
	return {
		event: ev.name,
		mode,
		serverMs: Date.now(), // lets a browser with a wrong clock still run the race clock correctly
		lastReadAgoMs: last[0]?.ago === null || last[0]?.ago === undefined ? null : Math.round(Number(last[0].ago)),
		awardsHidden: !cfg.reveal && !opts.includeHiddenAwards,
		// the background picture's version when the board shows the picture, null = the looping video (in the payload so a change shows without a reload)
		bg: ev.backdrop !== 'video' && ev.bg_v ? ev.bg_v : null,
		// for the board's per-category batch toggle on the Progress view
		batches: batches.map((b) => ({ id: b.id, name: b.name, category_id: b.category_id })),
		finishLine: finishers,
		batchOf: Object.fromEntries(ps.filter((p) => p.batch_id).map((p) => [p.bib, p.batch_id as number])),
		categories: (hidden ? categories.map((c) => ({ ...c, awards: [] })) : categories).map((c) =>
			// who tagged a read and how it got in (reader, marshal, hand tap) are for the organizer only: the public board is shown on a TV or projector
			opts.includeHiddenAwards ? c : { ...c, progress: c.progress.map((r) => ({ ...r, by: r.by.map(() => null), src: r.src.map(() => null) })) }
		)
	};
}

// One Postgres LISTEN connection for the whole process; every open board gets a ping.
const subs = new Set<(eventId: number) => void>();
const hbSubs = new Set<(eventId: number) => void>(); // admin monitor: heartbeats and reads
let started = false;
function start() {
	if (started) return;
	started = true;
	const connect = async () => {
		const c = new pg.Client({ connectionString: DATABASE_URL });
		c.on('notification', (m) => {
			if (m.channel === 'reads') version++;
			(m.channel === 'hb' ? [...hbSubs] : [...subs, ...hbSubs]).forEach((f) => f(Number(m.payload)));
		});
		const retry = () => (version++, c.removeAllListeners(), setTimeout(connect, 2000)); // changes may be missed while reconnecting
		c.on('error', retry);
		c.on('end', retry);
		try {
			await c.connect();
			await c.query('listen reads');
			await c.query('listen hb');
		} catch {
			retry();
		}
	};
	connect();
}

/** Moves on every change notification (and on a reconnect): a cached payload from an older version is stale. */
export function changeVersion() {
	start();
	return version;
}

export function subscribe(f: (eventId: number) => void) {
	start();
	subs.add(f);
	return () => subs.delete(f);
}

/** Admin monitor: pinged on every heartbeat and every read of any event (filter by event id). */
export function subscribeMonitor(f: (eventId: number) => void) {
	start();
	hbSubs.add(f);
	return () => hbSubs.delete(f);
}
