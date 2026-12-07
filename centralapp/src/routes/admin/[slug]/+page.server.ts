import { error, fail } from '@sveltejs/kit';
import { pool, q } from '$lib/server/db';
import { hashKey, newKey } from '$lib/server/apikey';
import { lanAddresses } from '$lib/server/network';
import { cleanTag, splitLine, parseBibs, parseCsv, parseSchedule, sheetToText, parseTeamCsv, isTeamCsv, normGender, parseAge } from '$lib/import';
import readExcel from 'read-excel-file/node';
import { parseBrackets } from '$lib/results';
import { parseConfig } from '$lib/awardcfg';
import { LEVELS } from '$lib/release';
import { MAX_PHOTO_BYTES, sniffImage } from '$lib/image';
import { loadResults } from '$lib/server/live';
import { importBibs, importRows, importTeams } from '$lib/server/participants';
import { stationOverview, MATCH } from '$lib/server/stationdata';
import { loadLaptops } from '$lib/server/monitor';
import { closeGaps, insertReads } from '$lib/server/ingest';
import { parseMarshalBackup, parseReadsFile } from '$lib/readfile';
import { buildTrack, isTrack, type RawPoint, type Track } from '$lib/gpx';
import { SERVICE_KEYS } from '$lib/services';
import { defaultCourse } from '$lib/progress';
import { parseWaitCfg } from '$lib/marshal';
import { PUBLIC_URL } from '$app/env/private';
import { clearBatch, deleteWave, importSchedule, newBatch, setWaveRelease, startBatch, startOutBatch } from '$lib/server/batches';

async function ev(slug: string) {
	const [e] = await q<{ id: number; name: string; slug: string; published: boolean; api_key: string | null; award_places: number; age_brackets: string; award_exclusive: boolean; award_config: unknown; live_start: boolean; roll_size: number; start_in_out: boolean; finish_in_out: boolean; auto_out_gap_s: number }>(
		'select id, name, slug, published, api_key, award_places, age_brackets, award_exclusive, award_config, live_start, roll_size, start_in_out, finish_in_out, auto_out_gap_s from events where slug=$1',
		[slug]
	);
	if (!e) error(404, 'Event not found');
	return e;
}

/** The category a route form is about, only if it belongs to this event. */
async function categoryOf(eventId: number, f: FormData) {
	const id = Number(f.get('category'));
	return Number.isInteger(id) && (await q('select 1 from categories where id=$1 and event_id=$2', [id, eventId])).length ? id : null;
}

async function setCourse(cat: number, ids: number[]) {
	await q('delete from category_courses where category_id=$1', [cat]);
	for (let i = 0; i < ids.length; i++) await q('insert into category_courses(category_id, station_id, ord) values($1,$2,$3)', [cat, ids[i], i]);
}

const id = async (request: Request) => Number((await request.formData()).get('id'));

export const load = async ({ params, url }) => {
	const e = await ev(params.slug);
	const [categories, archived, batches, participants, stations, reads] = await Promise.all([
		q('select c.id, c.name, c.sort, c.gun_ms, c.out_ms, c.rank_by, c.release, count(p.id)::int as n from categories c left join participants p on p.category_id=c.id where c.event_id=$1 and c.archived_at is null group by c.id order by c.sort, c.name', [e.id]),
		q('select id, name from categories where event_id=$1 and archived_at is not null order by sort, name', [e.id]),
		q('select b.id, b.category_id, b.name, b.gun_ms, b.out_ms, b.release, b.shared, count(p.id)::int as n from batches b join categories c on c.id=b.category_id left join participants p on p.batch_id=b.id where c.event_id=$1 group by b.id order by b.category_id, (case when b.name ~ \'^[0-9]+$\' then b.name::int end), b.name', [e.id]),
		q('select p.id, p.bib, p.name, p.tag, p.gender, p.age, p.category_id, p.batch_id, p.penalty_ms::float8 as penalty_ms, p.penalty_note, p.wait_ms::float8 as wait_ms, p.wait_note, p.release, c.name as category, (select (extract(epoch from ph.updated_at)*1000)::bigint from participant_photos ph where ph.participant_id=p.id) as photo, (select coalesce(json_agg(json_build_object(\'id\', m.id, \'name\', m.name, \'gender\', m.gender, \'age\', m.age, \'tag\', m.tag) order by m.leg, m.id), \'[]\') from team_members m where m.participant_id=p.id) as members from participants p left join categories c on c.id=p.category_id where p.event_id=$1 order by p.bib', [e.id]),
		q('select id, name, label, kind, ord, services from stations where event_id=$1 order by ord, id', [e.id]),
		q(
			`select r.id, r.read_at_ms, r.tag, r.device_id, r.source, r.voided, r.is_out, r.is_wait, s.name as station,
			        coalesce(r.bib, p.bib) as bib, p.name
			 from reads r left join stations s on s.id=r.station_id
			 left join participants p on ${MATCH}
			 where r.event_id=$1 order by r.read_at_ms desc, r.id desc limit 300`,
			[e.id]
		)
	]);
	const stationData = await stationOverview(e.id);
	const laptops = await loadLaptops(e.id);
	const port = process.env.PORT ?? (url.port || '3000');
	const awards = { places: e.award_places, brackets: e.age_brackets, exclusive: e.award_exclusive, config: parseConfig(e.award_config).cfg };
	// runner columns kept as extra data (team, club, city...) and their values, for custom awards
	const extraRows = await q<{ k: string; vals: string[] }>(
		`select x.k, array_agg(distinct x.v order by x.v) as vals from participants p, jsonb_each_text(p.extra) as x(k, v)
		 where p.event_id=$1 and x.v <> '' group by x.k order by x.k limit 30`,
		[e.id]
	);
	const extraFields = Object.fromEntries(extraRows.map((r) => [r.k, r.vals.slice(0, 100)]));
	// what the organizer would see on the board, even while the awards are hidden from the public
	const full = (await loadResults(e.slug, 'gun', { includeHiddenAwards: true }))?.categories ?? [];
	// clocks running from a Start-mat read because nobody pressed Start: the Starts page shows them so a stray scan is noticed
	const readGuns: Record<string, number> = Object.assign({}, ...full.map((c) => c.readGuns));
	const awardPreview = full.map((c) => ({ id: c.id, name: c.name, finished: c.rows.length, total: c.total, awards: c.awards }));
	// the ranked results and award podiums for the Results and Award list pages (print / export)
	const resultsData = full.map((c) => ({
		id: c.id, name: c.name, rankBy: c.rankBy, total: c.total, noStart: c.noStart, badStart: c.badStart,
		rows: c.rows.map((r) => ({ rank: r.rank, bib: r.bib, name: r.name, gender: r.gender, age: r.age, time: r.time, finishAt: r.finishAt, overridden: r.overridden, penalty: r.penalty, wait: r.wait })),
		awards: c.awards
	}));
	// who has reached which station, for the Progress page
	const progressData = full.map((c) => ({ id: c.id, name: c.name, total: c.total, started: c.started, finished: c.rows.length, course: c.course, progress: c.progress }));
	const courseRows = await q<{ category_id: number; station_id: number }>('select cc.category_id, cc.station_id from category_courses cc join categories c on c.id=cc.category_id where c.event_id=$1 order by cc.category_id, cc.ord', [e.id]);
	const courses: Record<string, number[]> = {};
	for (const r of courseRows) (courses[r.category_id] ??= []).push(r.station_id);
	// routes are per category; station km are per category too
	const routes: Record<number, { track: Track | null; name: string }> = {};
	for (const r of await q<{ id: number; gpx: unknown; gpx_name: string | null }>('select id, gpx, gpx_name from categories where event_id=$1', [e.id])) routes[r.id] = { track: isTrack(r.gpx) ? r.gpx : null, name: r.gpx_name ?? '' };
	const stationKm: Record<number, Record<number, number>> = {};
	for (const r of await q<{ category_id: number; station_id: number; km: number }>('select k.category_id, k.station_id, k.km::float8 as km from category_station_km k join categories c on c.id=k.category_id where c.event_id=$1', [e.id])) (stationKm[r.category_id] ??= {})[r.station_id] = r.km;
	const overrides = await q<{ bib: string; finish_ms: number; reason: string; by: string; created_ms: number; has_photo: boolean }>(
		`select p.bib, o.finish_ms::float8 as finish_ms, o.reason, o.by, (extract(epoch from o.created_at)*1000)::float8 as created_ms, o.data is not null as has_photo
		 from finish_overrides o join participants p on p.id=o.participant_id where p.event_id=$1`,
		[e.id]
	);
	// reads an admin took out (Remove wait, or a time set by hand), for the Runner report's Changes list
	const adminVoided = await q<{ bib: string; station_id: number; read_at_ms: number; is_wait: boolean; is_out: boolean; device_id: string | null; voided_ms: number | null }>(
		`select p.bib, r.station_id, r.read_at_ms::float8 as read_at_ms, r.is_wait, r.is_out, r.device_id, (extract(epoch from r.voided_at)*1000)::float8 as voided_ms from reads r join participants p on ${MATCH}
		 where r.event_id=$1 and r.voided and r.voided_by_admin order by r.read_at_ms`,
		[e.id]
	);
	const waitCfg = parseWaitCfg((await q<{ value: string }>("select value from app_settings where key='marshal_wait'"))[0]?.value ?? null);
	const stationKeys = await q<{ id: number; label: string; created_ms: number; last_used_ms: number | null; revoked: boolean }>(
		`select id, label, (extract(epoch from created_at)*1000)::float8 as created_ms, (extract(epoch from last_used_at)*1000)::float8 as last_used_ms, revoked_at is not null as revoked
		 from station_keys where event_id=$1 order by id`,
		[e.id]
	);
	const [{ require_station_keys: requireKeys }] = await q<{ require_station_keys: boolean }>('select require_station_keys from events where id=$1', [e.id]);
	return { readGuns, overrides, adminVoided, waitCfg, routes, stationKm, event: { id: e.id, name: e.name, slug: e.slug, published: e.published }, liveStart: { on: e.live_start, size: e.roll_size }, startInOut: e.start_in_out, finishInOut: e.finish_in_out, autoOutGap: e.auto_out_gap_s, awards, extraFields, awardPreview, resultsData, progressData, courses, apiKey: e.api_key, stationKeys, requireKeys, port, addresses: lanAddresses(), publicUrl: PUBLIC_URL ?? null, stationData, laptops, categories, archived, batches, participants, stations, reads };
};

// blank -> null, a whole number -> it, anything else -> undefined (refused)
const sortOf = (v: FormDataEntryValue | null) => {
	const t = String(v ?? '').trim();
	if (!t) return null;
	const n = Number(t);
	return Number.isInteger(n) && Math.abs(n) <= 100000 ? n : undefined;
};

export const actions = {
	addCategory: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const name = String(f.get('name') ?? '').trim();
		if (!name) return fail(400, { error: 'Category name required' });
		const sort = sortOf(f.get('sort'));
		if (sort === undefined) return fail(400, { error: 'Order must be a whole number' });
		// blank order = after the last category
		const added = await q('insert into categories(event_id, name, sort) values($1,$2,coalesce($3,(select coalesce(max(sort),0)+1 from categories where event_id=$1))) on conflict do nothing returning id', [e.id, name, sort]);
		if (!added.length) return { warning: `A category named "${name}" already exists. Nothing added.` };
	},
	// categories are archived, never deleted: results, reads and batches stay intact and Restore brings it back
	archiveCategory: async ({ request, params }) => {
		const e = await ev(params.slug);
		await q('update categories set archived_at=now() where id=$1 and event_id=$2', [await id(request), e.id]);
	},
	restoreCategory: async ({ request, params }) => {
		const e = await ev(params.slug);
		await q('update categories set archived_at=null where id=$1 and event_id=$2', [await id(request), e.id]);
	},
	setCategorySort: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const sort = sortOf(f.get('sort'));
		if (sort === undefined || sort === null) return fail(400, { error: 'Order must be a whole number' });
		await q('update categories set sort=$3 where id=$1 and event_id=$2', [Number(f.get('id')), e.id, sort]);
	},
	setRankBy: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const by = String(f.get('rank_by'));
		if (!['elapsed', 'chip', 'finish'].includes(by)) return fail(400, { error: 'Unknown ranking' });
		await q('update categories set rank_by=$3 where id=$1 and event_id=$2', [Number(f.get('id')), e.id, by]);
		await q("select pg_notify('reads', $1)", [String(e.id)]);
	},
	addBatch: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const cat = await categoryOf(e.id, f);
		const name = String(f.get('name') ?? '').trim();
		if (!cat || !name) return fail(400, { error: 'Wave name required' });
		// a wave made after its category started runs on the category's clock, or its runners would lose their times
		const added = await q('insert into batches(category_id, name, gun_ms) values($1,$2,(select gun_ms from categories where id=$1)) on conflict do nothing returning id', [cat, name]);
		if (!added.length) return { warning: `Wave "${name}" already exists in this category. Nothing added.` };
	},
	// Starts tab: the ticked runners of one category become the next numbered batch ("1", "2", ... shown as "Wave 1").
	createBatch: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const cat = await categoryOf(e.id, f);
		if (!cat) return fail(400, { error: 'Unknown category' });
		const ids = [...new Set(f.getAll('ids').map(Number).filter(Number.isInteger))];
		if (!ids.length) return fail(400, { error: 'Tick at least one runner' });
		const c = await pool.connect();
		try {
			await c.query('begin');
			await c.query('select 1 from categories where id=$1 for update', [cat]); // two clicks at once cannot take the same number
			// all or nothing: a runner from another category or already in a wave stops the whole batch
			const ok = await c.query('select id from participants where event_id=$1 and category_id=$2 and batch_id is null and id = any($3)', [e.id, cat, ids]);
			if (ok.rows.length !== ids.length) {
				await c.query('rollback');
				return fail(400, { error: 'Nothing created. Some ticked runners are no longer free (already in a batch). Reload and tick again.' });
			}
			const { name } = await newBatch(c, cat, ids);
			await c.query('commit');
			return { batchCreated: { name, n: ids.length } };
		} catch (err) {
			await c.query('rollback');
			throw err;
		} finally {
			c.release();
		}
	},
	// Starts tab: a pasted start schedule (Wave + Race Number) becomes the waves of every category; the same number in two categories is one wave
	importSchedule: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		// pasted text and any number of .csv/.txt/.xlsx files (every sheet of an .xlsx), all in one import
		const files = f.getAll('files').filter((x): x is File => x instanceof File && x.size > 0);
		if (files.length > 20 || files.some((x) => x.size > 5_000_000)) return fail(400, { error: 'Up to 20 files, 5 MB each.' });
		const texts: { name: string; text: string }[] = [{ name: 'Pasted text', text: String(f.get('schedule') ?? '') }];
		for (const file of files) {
			try {
				if (/\.xlsx$/i.test(file.name)) for (const s of await readExcel(Buffer.from(await file.arrayBuffer()))) texts.push({ name: `${file.name} / ${s.sheet}`, text: sheetToText(s.data) });
				else texts.push({ name: file.name, text: await file.text() });
			} catch {
				return fail(400, { error: `Could not read ${file.name}.` });
			}
		}
		const rows: { heat: number; bib: string }[] = [];
		const errors: string[] = [];
		for (const t of texts.filter((x) => x.text.trim())) {
			const r = parseSchedule(t.text);
			rows.push(...r.rows);
			errors.push(...r.errors.map((m) => `${t.name}: ${m}`));
		}
		if (!rows.length) return fail(400, { error: errors[0] ?? 'Paste the schedule or choose a file first.' });
		return { scheduleImported: { ...(await importSchedule(e.id, rows)), errors: errors.slice(0, 5) } };
	},
	// All view: put runners (by bib, any category) into a wave number; each lands in their own category's batch of it
	assignWave: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const wave = String(f.get('wave') ?? '').trim();
		if (!/^[0-9]{1,9}$/.test(wave)) return fail(400, { error: 'Unknown wave' });
		const { bibs, errors } = parseBibs(String(f.get('bibs') ?? ''));
		if (errors.length) return fail(400, { error: errors.join('; ') });
		if (!bibs.length) return fail(400, { error: 'No bib numbers found' });
		// all or nothing: a bib that is not in this event stops the whole assignment, so a typo is never half-applied
		const found = await q<{ bib: string }>('select bib from participants where event_id=$1 and category_id is not null and bib = any($2)', [e.id, bibs]);
		const missing = bibs.filter((b) => !found.some((r) => r.bib === b));
		if (missing.length) return fail(400, { error: `Nothing assigned. Not in this event (or no category): ${missing.join(', ')}` });
		const r = await importSchedule(e.id, bibs.map((bib) => ({ heat: wave, bib })), true);
		return { waveAssigned: r.runners, waveMoved: r.moved };
	},
	// All view: delete an unstarted wave in every category it is in
	deleteWave: async ({ request, params }) => {
		const e = await ev(params.slug);
		await deleteWave(e.id, await id(request));
	},
	// the live board's Start view (roll runners into batches and start them there) and how many runners one roll takes
	setLiveStart: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const size = Number(f.get('size'));
		if (!Number.isInteger(size) || size < 1 || size > 500) return fail(400, { error: 'Runners per roll must be a whole number from 1 to 500.' });
		await q('update events set live_start=$2, roll_size=$3 where id=$1', [e.id, f.get('on') === 'on', size]);
		await q("select pg_notify('reads', $1)", [String(e.id)]);
		return { liveStartSaved: true };
	},
	// "Start has IN and OUT": START is the IN, OUT releases the wave to station 1. "Finish has IN and OUT": finished at the Finish OUT
	setInOut: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		await q('update events set start_in_out=$2, finish_in_out=$3 where id=$1', [e.id, f.get('start') === 'on', f.get('finish') === 'on']);
		await q("select pg_notify('reads', $1)", [String(e.id)]);
	},
	// Auto OUT gap: seconds before the next arrival a checkpoint with an IN and no OUT is closed; existing Auto OUTs move too
	setAutoOutGap: async ({ request, params }) => {
		const e = await ev(params.slug);
		const gap = Number((await request.formData()).get('gap'));
		if (!Number.isInteger(gap) || gap < 0 || gap > 3600) return fail(400, { error: 'Auto OUT gap must be a whole number of seconds from 0 to 3600.' });
		await q('update events set auto_out_gap_s=$2 where id=$1', [e.id, gap]);
		await closeGaps(pool, e.id, (await q<{ bib: string }>('select bib from participants where event_id=$1', [e.id])).map((p) => p.bib));
		await q("select pg_notify('reads', $1)", [String(e.id)]);
		return { autoOutGapSaved: true };
	},
	// OUT pressed now: only after IN (the gun), first press only. A category OUT also releases every started wave that is not out yet.
	startOut: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const target = Number(f.get('id'));
		const ms = Date.now();
		if (f.get('kind') === 'batch') {
			if (!(await startOutBatch(e.id, target, ms))) return fail(409, { error: 'That wave has not started, or is already out' });
			return;
		}
		const [c] = await q<{ gun_ms: string | null; out_ms: string | null }>('select gun_ms, out_ms from categories where id=$1 and event_id=$2', [target, e.id]);
		if (!c) return fail(400, { error: 'Unknown category' });
		if (c.gun_ms === null || c.out_ms !== null) return fail(409, { error: 'That category has not started, or is already out' });
		await q('update categories set out_ms=$2 where id=$1', [target, ms]);
		await q('update batches set out_ms=$2 where category_id=$1 and gun_ms is not null and out_ms is null', [target, ms]);
		await q("select pg_notify('reads', $1)", [String(e.id)]);
	},
	deleteBatch: async ({ request, params }) => {
		const e = await ev(params.slug);
		await q('delete from batches where id=$1 and category_id in (select id from categories where event_id=$2)', [await id(request), e.id]);
	},
	// Put runners (by bib) into a wave of their category; "none" takes them out of any wave.
	assignBatch: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const cat = await categoryOf(e.id, f);
		const batch = Number(f.get('batch')) || null;
		if (!cat) return fail(400, { error: 'Unknown category' });
		if (batch && !(await q('select 1 from batches where id=$1 and category_id=$2', [batch, cat])).length) return fail(400, { error: 'Unknown batch' });
		const { bibs, errors } = parseBibs(String(f.get('bibs') ?? ''));
		if (errors.length) return fail(400, { error: errors.join('; ') });
		if (!bibs.length) return fail(400, { error: 'No bib numbers found' });
		// all or nothing: a bib that is not in this category stops the whole assignment, so a typo is never half-applied
		const found = await q<{ bib: string }>('select bib from participants where event_id=$1 and category_id=$2 and bib = any($3)', [e.id, cat, bibs]);
		const missing = bibs.filter((b) => !found.some((r) => r.bib === b));
		if (missing.length) return fail(400, { error: `Nothing assigned. Not in this category: ${missing.join(', ')}` });
		let moved = 0;
		if (batch) {
			const taken = await q<{ bib: string; batch: string; gun_ms: string | null }>('select p.bib, b.name as batch, b.gun_ms from participants p join batches b on b.id=p.batch_id where p.event_id=$1 and p.category_id=$2 and p.bib = any($3) and p.batch_id<>$4', [e.id, cat, bibs, batch]);
			if (taken.length && f.get('move') !== '1') return fail(400, { error: `Nothing assigned. Already in another wave (remove them there first): ${taken.map((t) => `${t.bib} in ${t.batch}`).join(', ')}` });
			// force move: between any waves, started or not; the runner takes the new batch's start time
			moved = taken.length;
		}
		await q('update participants set batch_id=$3 where event_id=$1 and category_id=$2 and bib = any($4)', [e.id, cat, batch, bibs]);
		return { batchAssigned: found.length, batchMoved: moved };
	},
	removeFromBatch: async ({ request, params }) => {
		const e = await ev(params.slug);
		await q('update participants set batch_id=null where id=$1 and event_id=$2', [await id(request), e.id]);
	},
	// Back to "not started" (a category reset also resets the waves that follow it)
	clearGun: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const target = Number(f.get('id'));
		if (f.get('kind') === 'batch') await clearBatch(e.id, target);
		else {
			const [c] = await q<{ gun_ms: string | null }>('update categories set gun_ms=null, out_ms=null where id=$1 and event_id=$2 returning (select gun_ms from categories where id=$1) as gun_ms', [target, e.id]);
			if (c?.gun_ms) await q('update batches set gun_ms=null, out_ms=null where category_id=$1 and gun_ms=$2', [target, c.gun_ms]);
		}
		await q("select pg_notify('reads', $1)", [String(e.id)]);
	},
	// ms given = the organizer typed the time (a forgotten start, may overwrite); no ms = Start pressed now (first press only).
	// A category start also starts every wave that has not started or still follows the category's old time.
	startGun: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const typed = String(f.get('ms') ?? '') !== '';
		const ms = typed ? Number(f.get('ms')) : Date.now();
		if (!Number.isFinite(ms) || ms <= 0) return fail(400, { error: 'Enter a valid start time' });
		const target = Number(f.get('id'));
		if (f.get('kind') === 'batch') {
			if (!(await startBatch(e.id, target, ms, typed))) return fail(409, { error: 'That batch has already started' });
			return;
		} else {
			const [c] = await q<{ gun_ms: string | null }>('select gun_ms from categories where id=$1 and event_id=$2', [target, e.id]);
			if (!c) return fail(400, { error: 'Unknown category' });
			if (c.gun_ms !== null && !typed) return fail(409, { error: 'That category has already started' });
			await q('update categories set gun_ms=$2 where id=$1', [target, ms]);
			await q('update batches set gun_ms=$2 where category_id=$1 and (gun_ms is null or gun_ms=$3)', [target, ms, c.gun_ms]);
		}
		await q("select pg_notify('reads', $1)", [String(e.id)]); // open boards refetch
	},
	importBibs: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const cat = Number(f.get('category'));
		if (!cat) return fail(400, { error: 'Pick a category first' });
		const ok = await q('select 1 from categories where id=$1 and event_id=$2', [cat, e.id]);
		if (!ok.length) return fail(400, { error: 'Unknown category' });
		const { bibs, errors } = parseBibs(String(f.get('bibs') ?? ''));
		if (errors.length) return fail(400, { error: errors.join('; ') });
		if (!bibs.length) return fail(400, { error: 'No bib numbers found' });
		const gender = normGender(String(f.get('gender') ?? ''));
		return { imported: await importBibs(e.id, cat, bibs, gender) };
	},
	// One runner with every field, for walk-up registrations and corrections.
	addParticipant: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const bib = String(f.get('bib') ?? '').trim();
		const ageText = String(f.get('age') ?? '').trim();
		if (!bib) return fail(400, { error: 'Bib number is required' });
		if (ageText && parseAge(ageText) === null) return fail(400, { error: 'Age must be a whole number from 1 to 120' });
		const cat = Number(f.get('category')) || null;
		if (cat && !(await q('select 1 from categories where id=$1 and event_id=$2', [cat, e.id])).length) return fail(400, { error: 'Unknown category' });
		try {
			await importRows(
				e.id,
				[{ bib, name: String(f.get('name') ?? '').trim(), category: '', tag: String(f.get('tag') ?? '').trim(), gender: normGender(String(f.get('gender') ?? '')), age: ageText ? parseAge(ageText) : null, extra: {} }],
				cat
			);
		} catch (err: any) {
			if (err.code === '23505') return fail(400, { error: err.constraint ? 'That tag is already assigned to another participant' : `${err.message}.` });
			throw err;
		}
		return { imported: 1 };
	},
	importCsv: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const file = f.get('file');
		// the category is picked in the form, so files never need category names in them
		const catRaw = String(f.get('category') ?? '');
		if (catRaw === '') return fail(400, { error: 'Choose a category for this file, or "Don\'t change categories".' });
		// Excel "CSV (Comma delimited)" saves ANSI, not UTF-8, so ñ arrives as one invalid byte; fall back to Windows-1252 instead of storing �
		const bytes = file instanceof File && file.size ? new Uint8Array(await file.arrayBuffer()) : null;
		const text = bytes ? (() => { try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); } })() : String(f.get('csv') ?? '');
		const def = Number(catRaw) || null; // "keep" -> null: existing categories are left as they are
		if (def && !(await q('select 1 from categories where id=$1 and event_id=$2', [def, e.id])).length) return fail(400, { error: 'Unknown category' });
		// the client's per-runner relay/duo listing: grouped into teams
		if (isTeamCsv(text)) {
			const { teams, errors: bad } = parseTeamCsv(text);
			if (!teams.length) return fail(400, { error: bad.join('; ') || 'No rows found' });
			try {
				const res = await importTeams(e.id, teams, def);
				return { imported: res.teams, teamsImported: res, skipped: bad };
			} catch (err: any) {
				return fail(400, { error: err.message });
			}
		}
		const { rows, errors } = parseCsv(text);
		if (!rows.length) return fail(400, { error: errors.join('; ') || 'No rows found' });
		try {
			return { imported: await importRows(e.id, rows, def), skipped: errors };
		} catch (err: any) {
			// the whole file is rolled back; the message names the tag and the bib that already has it
			if (err.code === '23505') return fail(400, { error: `Nothing imported. ${err.message}.` });
			throw err;
		}
	},
	// RFID writer export (bib,name,category,tag,encoded_at). A team bib gives its tag to every member; only existing bibs are touched.
		importTags: async ({ request, params }) => {
			const e = await ev(params.slug);
			const file = (await request.formData()).get('file');
			const lines = (file instanceof File && file.size ? await file.text() : '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
			const d = [',', ';', '\t'].reduce((best, c) => ((lines[0] ?? '').split(c).length > (lines[0] ?? '').split(best).length ? c : best));
			const head = lines.length ? splitLine(lines[0], d).map((h) => h.toLowerCase()) : [];
			const [bi, ni, ti] = ['bib', 'name', 'tag'].map((h) => head.indexOf(h));
			if (bi < 0 || ti < 0) return fail(400, { error: 'Header row needs "bib" and "tag" columns' });
			// one row per bib (a team shows once, under its team name); the tag goes to every member of that bib. Shared bibs are not renamed here.
			const notes: string[] = [];
			// all or nothing: a failure part way leaves no file half-applied
			const tx = await pool.connect();
			try {
				await tx.query('begin');
				for (const line of lines.slice(1)) {
					const c = splitLine(line, d);
					const bib = c[bi] ?? '', tag = cleanTag(c[ti] ?? '').toUpperCase();
					if (!bib || !tag) continue;
					const [p] = (await tx.query<{ id: number; team: boolean }>('select id, exists (select 1 from team_members m where m.participant_id=p.id) as team from participants p where event_id=$1 and bib=$2', [e.id, bib])).rows;
					if (!p) { notes.push(`Bib ${bib}: not a participant`); continue; }
					// a team's own tag stays blank: a read must resolve to a member, not to the team row
					await tx.query(p.team ? 'update team_members set tag=$2 where participant_id=$1' : 'update participants set tag=$2 where id=$1', [p.id, tag]);
				}
				await tx.query('commit');
			} catch (err) {
				await tx.query('rollback');
				console.error('importTags', err);
				return fail(400, { error: (err as { code?: string }).code === '23505' ? `Nothing imported. ${(err as Error).message}.` : 'Nothing imported: the tag file could not be applied. Check it and try again.' });
			} finally {
				tx.release();
			}
			// participants = one per bib (a team counts once); tags = distinct tags in use
			const [r] = await q<{ participants: number; tags: number }>(
				`select (select count(*) from participants where event_id=$1)::int as participants,
				        (select count(distinct upper(t)) from (select tag t from participants where event_id=$1 and tag<>'' union all select tag from team_members where event_id=$1 and tag<>'') x)::int as tags`,
				[e.id]
			);
			const missing = await q<{ bib: string }>(
				`select p.bib from participants p where event_id=$1 and case when exists (select 1 from team_members m where m.participant_id=p.id)
				   then exists (select 1 from team_members m where m.participant_id=p.id and m.tag='') else p.tag='' end order by p.bib`,
				[e.id]
			);
			return { tagReport: { participants: r.participants, tags: r.tags, missing: missing.map((m) => m.bib), notes } };
		},
		// A station app export file uploaded by hand (e.g. a laptop that was offline). Same insert as the live upload, so re-uploading is harmless.
	uploadReads: async ({ request, params }) => {
		const e = await ev(params.slug);
		const file = (await request.formData()).get('file');
		if (!(file instanceof File) || !file.size) return fail(400, { error: 'Choose a station app export file (.csv or .json).' });
		if (file.size > 20_000_000) return fail(400, { error: 'File is too large (max 20 MB).' });
		const text = await file.text();
		// a marshal phone's Export taps file goes in as marshal taps (keeps IN/OUT/WAIT); anything else is a station file
		const { reads, error: bad } = parseMarshalBackup(text, params.slug) ?? parseReadsFile(file.name, text);
		if (bad) return fail(400, { error: `Nothing uploaded. ${bad}` });
		const res = { received: 0, inserted: 0, updated: 0, duplicates: 0, refused: 0 };
		for (let i = 0; i < reads.length; i += 2000) {
			const r = await insertReads(e.id, reads.slice(i, i + 2000));
			for (const k of ['received', 'inserted', 'updated', 'duplicates'] as const) res[k] += r[k];
			res.refused += r.locked.length;
		}
		await q("select pg_notify('reads', $1)", [String(e.id)]); // open boards refetch
		return { readsUploaded: res };
	},
	updateParticipant: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const pid = Number(f.get('id'));
		const bib = String(f.get('bib') ?? '').trim();
		const cat = Number(f.get('category')) || null;
		if (!bib) return fail(400, { error: 'Bib number is required' });
		if (cat && !(await q('select 1 from categories where id=$1 and event_id=$2', [cat, e.id])).length) return fail(400, { error: 'Unknown category' });
		const c = await pool.connect();
		try {
			await c.query('begin');
			const old = await c.query('select bib from participants where id=$1 and event_id=$2 for update', [pid, e.id]);
			if (!old.rows[0]) {
				await c.query('rollback');
				return fail(404, { error: 'Participant not found' });
			}
			const ageText = String(f.get('age') ?? '').trim();
			if (ageText && parseAge(ageText) === null) {
				await c.query('rollback');
				return fail(400, { error: 'Age must be a whole number from 1 to 120' });
			}
			await c.query('update participants set bib=$3, name=$4, tag=$5, category_id=$6, gender=$7, age=$8, batch_id=(select id from batches where id=$9 and category_id=$6) where id=$1 and event_id=$2', [
				pid, e.id, bib, String(f.get('name') ?? '').trim(), String(f.get('tag') ?? '').trim(), cat,
				normGender(String(f.get('gender') ?? '')), ageText ? parseAge(ageText) : null, Number(f.get('batch')) || null
			]);
			// reads remember the bib they were matched to; keep them attached when the bib is renumbered
			if (old.rows[0].bib !== bib) await c.query('update reads set bib=$3 where event_id=$1 and bib=$2', [e.id, old.rows[0].bib, bib]);
				// relay/duo: each runner of the team, so a substitute can be swapped in (parallel arrays; scoped to this team)
				const [mid, mname, mgender, mage, mtag] = ['mid', 'mname', 'mgender', 'mage', 'mtag'].map((k) => f.getAll(k).map(String));
				for (let i = 0; i < mid.length; i++) {
					const mAge = (mage[i] ?? '').trim();
					if (!(mname[i] ?? '').trim()) {
						await c.query('rollback');
						return fail(400, { error: 'Each runner needs a name' });
					}
					if (mAge && parseAge(mAge) === null) {
						await c.query('rollback');
						return fail(400, { error: 'Age must be a whole number from 1 to 120' });
					}
					await c.query('update team_members set name=$3, gender=$4, age=$5, tag=$6 where id=$1 and participant_id=$2', [Number(mid[i]), pid, mname[i].trim(), normGender(mgender[i] ?? ''), mAge ? parseAge(mAge) : null, (mtag[i] ?? '').trim()]);
				}
				if (mid.length) await c.query("select pg_notify('reads', $1)", [String(e.id)]); // open boards refetch
			await c.query('commit');
		} catch (err: any) {
			await c.query('rollback');
			if (err.code === '23505' && err.constraint === 'team_members_name_key') return fail(400, { error: 'Two runners in this team have the same name' });
			// a bib clash comes from the bib constraint; a tag clash from the tag check (no constraint name)
			if (err.code === '23505') return fail(400, { error: err.constraint ? `Bib ${bib} is already used by another participant` : `${err.message}.` });
			throw err;
		} finally {
			c.release();
		}
		return { saved: true };
	},
	saveAwards: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const places = Number(f.get('places'));
		const brackets = String(f.get('brackets') ?? '').trim();
		if (!Number.isInteger(places) || places < 1 || places > 10) return fail(400, { error: 'Places must be a whole number from 1 to 10' });
		if (parseBrackets(brackets) === null) return fail(400, { error: 'Age brackets look like 19 below, 20-29, 30-39, 60+ (comma separated, low to high)' });
		let raw: unknown = {};
		try {
			raw = JSON.parse(String(f.get('config') ?? '{}'));
		} catch {
			return fail(400, { error: 'Could not read the award choices. Reload the page and try again.' });
		}
		const { cfg, errors } = parseConfig(raw);
		if (errors.length) return fail(400, { error: errors[0] });
		// only this event's categories; the reveal switch has its own button so a stale page cannot flip it
		const valid = new Set((await q<{ id: number }>('select id from categories where event_id=$1', [e.id])).map((c) => c.id));
		for (const k of Object.keys(cfg.categories)) if (!valid.has(Number(k))) delete cfg.categories[k];
		for (const c of cfg.customs) c.categoryIds = c.categoryIds.filter((id) => valid.has(id));
		cfg.reveal = parseConfig(e.award_config).cfg.reveal;
		await q('update events set award_places=$2, age_brackets=$3, award_exclusive=$4, award_config=$5 where id=$1', [e.id, places, brackets, f.get('exclusive') === 'on', JSON.stringify(cfg)]);
		await q("select pg_notify('reads', $1)", [String(e.id)]); // open boards refetch
		return { awardsSaved: true };
	},
	// hide the awards from the public board until the ceremony, or show them
	setReveal: async ({ request, params }) => {
		const e = await ev(params.slug);
		const reveal = (await request.formData()).get('reveal') === 'true';
		const { cfg } = parseConfig(e.award_config);
		cfg.reveal = reveal;
		await q('update events set award_config=$2 where id=$1', [e.id, JSON.stringify(cfg)]);
		await q("select pg_notify('reads', $1)", [String(e.id)]);
		return { revealSet: reveal };
	},
	// Winner photos. The browser shrinks them first; the server still checks size and the real file type.
	uploadPhoto: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const pid = Number(f.get('id'));
		const file = f.get('photo');
		if (!(file instanceof File) || !file.size) return fail(400, { error: 'Choose a photo.' });
		if (file.size > MAX_PHOTO_BYTES) return fail(400, { error: 'That photo is too large.' });
		const bytes = new Uint8Array(await file.arrayBuffer());
		const mime = sniffImage(bytes);
		if (!mime) return fail(400, { error: 'Use a JPG, PNG or WebP photo.' });
		if (!(await q('select 1 from participants where id=$1 and event_id=$2', [pid, e.id])).length) return fail(404, { error: 'Participant not found.' });
		await q(
			`insert into participant_photos(participant_id, mime, data) values($1,$2,$3)
			 on conflict(participant_id) do update set mime=excluded.mime, data=excluded.data, updated_at=now()`,
			[pid, mime, Buffer.from(bytes)]
		);
		await q("select pg_notify('reads', $1)", [String(e.id)]); // open boards refetch
		return { photoSaved: true };
	},
	deletePhoto: async ({ request, params }) => {
		const e = await ev(params.slug);
		const pid = Number((await request.formData()).get('id'));
		await q('delete from participant_photos where participant_id=$1 and participant_id in (select id from participants where event_id=$2)', [pid, e.id]);
		await q("select pg_notify('reads', $1)", [String(e.id)]);
		return { photoRemoved: true };
	},
	deleteParticipant: async ({ request, params }) => {
		const e = await ev(params.slug);
		await q('delete from participants where id=$1 and event_id=$2', [await id(request), e.id]);
	},
	// the GPX route of one category: the browser parses the file and sends compact points; the server builds distance and elevation itself
	saveRoute: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const cat = await categoryOf(e.id, f);
		if (!cat) return fail(400, { error: 'Pick a category for this route.' });
		let raw: unknown;
		try {
			raw = JSON.parse(String(f.get('pts') ?? ''));
		} catch {
			return fail(400, { error: 'That file could not be read as a GPX route.' });
		}
		const ok = Array.isArray(raw) && raw.length <= 8000 && raw.every((p) => Array.isArray(p) && p.length === 3 && typeof p[0] === 'number' && typeof p[1] === 'number');
		const track = ok ? buildTrack((raw as unknown[][]).map((p) => [p[0], p[1], typeof p[2] === 'number' ? p[2] : NaN] as RawPoint)) : null;
		if (!track) return fail(400, { error: 'That GPX has no usable route (it needs at least two track points).' });
		await q('update categories set gpx=$2, gpx_name=$3 where id=$1', [cat, JSON.stringify(track), String(f.get('name') ?? '').slice(0, 120)]);
		await q("select pg_notify('reads', $1)", [String(e.id)]);
		return { routeSaved: true };
	},
	clearRoute: async ({ request, params }) => {
		const e = await ev(params.slug);
		const cat = await categoryOf(e.id, await request.formData());
		if (cat) await q('update categories set gpx=null, gpx_name=null where id=$1', [cat]);
		await q("select pg_notify('reads', $1)", [String(e.id)]);
	},
	// where a station sits on one category's route (km from the start); what it offers is the same for every category
	setStationRoute: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const cat = await categoryOf(e.id, f);
		const sid = Number(f.get('id'));
		if (!cat || !(await q('select 1 from stations where id=$1 and event_id=$2', [sid, e.id])).length) return fail(400, { error: 'Unknown station or category.' });
		const raw = String(f.get('km') ?? '').trim().replace(',', '.');
		const km = raw === '' ? null : Number(raw);
		if (km !== null && (!Number.isFinite(km) || km < 0 || km > 1000)) return fail(400, { error: 'Distance must be a number of km, like 15.4' });
		const services = f.getAll('services').map(String).filter((k) => SERVICE_KEYS.includes(k));
		if (km === null) await q('delete from category_station_km where category_id=$1 and station_id=$2', [cat, sid]);
		else await q('insert into category_station_km(category_id, station_id, km) values($1,$2,$3) on conflict (category_id, station_id) do update set km=$3', [cat, sid, km]);
		await q('update stations set services=$2 where id=$1', [sid, services]);
		// "on this category" checkbox = membership in the category's course (no rows = every station)
		const all = defaultCourse(await q<{ id: number; kind: string; ord: number }>('select id, kind, ord from stations where event_id=$1', [e.id])).map((s) => s.id);
		const cur = (await q<{ station_id: number }>('select station_id from category_courses where category_id=$1 order by ord', [cat])).map((r) => r.station_id);
		const has = (cur.length ? cur : all).includes(sid);
		if (f.get('on') && !has) {
			// shortcut: re-adding resets a custom order to the default order; upgrade if organizers reorder courses a lot
			const keep = new Set([...cur, sid]);
			await setCourse(cat, all.filter((id) => keep.has(id)));
		} else if (!f.get('on') && has) {
			const next = (cur.length ? cur : all).filter((id) => id !== sid);
			if (!next.length) return fail(400, { error: 'A category needs at least one station.' });
			await setCourse(cat, next);
		}
		await q("select pg_notify('reads', $1)", [String(e.id)]);
		return { stationRouteSaved: true };
	},
	addStation: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const name = String(f.get('name') ?? '').trim();
		const kind = String(f.get('kind'));
		if (!name || !['start', 'checkpoint', 'finish'].includes(kind)) return fail(400, { error: 'Station needs a name and a kind' });
		// station uploads match names ignoring case, so "CP1" and "cp1" would be one station to them
		const [same] = await q<{ name: string }>('select name from stations where event_id=$1 and lower(name)=lower($2)', [e.id, name]);
		if (same) return { warning: `A station named "${same.name}" already exists. Nothing added.` };
		const label = String(f.get('label') ?? '').trim().slice(0, 60);
		await q('insert into stations(event_id, name, kind, ord, label) values($1,$2,$3,(select coalesce(max(ord)+1,0) from stations where event_id=$1),$4) on conflict do nothing', [e.id, name, kind, label]);
		// reads that arrived earlier under this name (station was missing or misspelled) now count
		await q('update reads r set station_id=s.id from stations s where s.event_id=$1 and s.name=$2 and r.event_id=$1 and r.station_id is null and lower(r.station_name_sent)=lower(s.name)', [e.id, name]);
	},
	// rename, change kind, or set the label the boards show beside the name ("Finish (Wall ball)")
	editStation: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const sid = Number(f.get('id'));
		const name = String(f.get('name') ?? '').trim();
		const kind = String(f.get('kind'));
		const label = String(f.get('label') ?? '').trim().slice(0, 60);
		if (!name || !['start', 'checkpoint', 'finish'].includes(kind)) return fail(400, { error: 'Station needs a name and a kind' });
		const [same] = await q<{ name: string }>('select name from stations where event_id=$1 and lower(name)=lower($2) and id<>$3', [e.id, name, sid]);
		if (same) return fail(400, { error: `A station named "${same.name}" already exists.` });
		const done = await q('update stations set name=$3, kind=$4, label=$5 where id=$1 and event_id=$2 returning id', [sid, e.id, name, kind, label]);
		if (!done.length) return fail(400, { error: 'Unknown station.' });
		// reads that arrived earlier under the new name now count
		await q('update reads set station_id=$2 where event_id=$1 and station_id is null and lower(station_name_sent)=lower($3)', [e.id, sid, name]);
		await q("select pg_notify('reads', $1)", [String(e.id)]);
		return { stationSaved: name };
	},
	// checkpoints can be put in order; start is always first and finish last
	moveStation: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const sid = Number(f.get('id'));
		const delta = f.get('dir') === 'up' ? -1 : 1;
		const cps = await q<{ id: number }>("select id from stations where event_id=$1 and kind='checkpoint' order by ord, id", [e.id]);
		const i = cps.findIndex((s) => s.id === sid);
		if (i < 0 || i + delta < 0 || i + delta >= cps.length) return;
		[cps[i], cps[i + delta]] = [cps[i + delta], cps[i]];
		for (let k = 0; k < cps.length; k++) await q('update stations set ord=$2 where id=$1', [cps[k].id, k + 1]);
	},
	// which stations each category passes, in order; null/empty = every station
	saveCourses: async ({ request, params }) => {
		const e = await ev(params.slug);
		let raw: unknown;
		try {
			raw = JSON.parse(String((await request.formData()).get('courses') ?? '{}'));
		} catch {
			return fail(400, { error: 'Could not read the course choices. Reload the page and try again.' });
		}
		if (!raw || typeof raw !== 'object') return fail(400, { error: 'Could not read the course choices.' });
		const cats = new Set((await q<{ id: number }>('select id from categories where event_id=$1', [e.id])).map((c) => c.id));
		const stations = new Set((await q<{ id: number }>('select id from stations where event_id=$1', [e.id])).map((s) => s.id));
		const plan: [number, number[]][] = [];
		for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
			const cid = Number(k);
			if (!cats.has(cid)) continue;
			const ids = Array.isArray(v) ? v.map(Number) : [];
			if (ids.some((id) => !Number.isInteger(id) || !stations.has(id)) || new Set(ids).size !== ids.length || ids.length > 50) return fail(400, { error: 'A course lists a station that does not exist, or lists one twice.' });
			plan.push([cid, ids]);
		}
		const c = await pool.connect();
		try {
			await c.query('begin');
			for (const [cid, ids] of plan) {
				await c.query('delete from category_courses where category_id=$1', [cid]);
				for (let i = 0; i < ids.length; i++) await c.query('insert into category_courses(category_id, station_id, ord) values($1,$2,$3)', [cid, ids[i], i]);
			}
			await c.query('commit');
		} catch (err) {
			await c.query('rollback');
			throw err;
		} finally {
			c.release();
		}
		await q("select pg_notify('reads', $1)", [String(e.id)]); // boards refetch
		return { coursesSaved: true };
	},
	deleteStation: async ({ request, params }) => {
		const e = await ev(params.slug);
		const sid = await id(request);
		// mid-race this would take the station's reads out of every result and the station out of every course for good
		const [{ n }] = await q<{ n: number }>('select count(*)::int n from reads where station_id=$1 and event_id=$2', [sid, e.id]);
		if (n) return fail(400, { error: `This station has ${n} reads, so it cannot be deleted. Clear the reads first (Reads page) if they were only a test.` });
		await q('delete from stations where id=$1 and event_id=$2', [sid, e.id]);
	},
	rotateKey: async ({ params }) => {
		const e = await ev(params.slug);
		const key = newKey();
		await q('update events set api_key_hash=$1, api_key=$2 where id=$3', [hashKey(key), key, e.id]);
	},
	// One key per station laptop. Only the hash is kept, so the key is shown once (in the action result) and cannot be looked up again.
	createStationKey: async ({ request, params }) => {
		const e = await ev(params.slug);
		const label = String((await request.formData()).get('label') ?? '').trim().slice(0, 60);
		if (!label) return fail(400, { error: 'Name the laptop this key is for.' });
		const key = newKey();
		await q('insert into station_keys(event_id, label, key_hash) values($1,$2,$3)', [e.id, label, hashKey(key)]);
		return { stationKey: { label, key } };
	},
	revokeStationKey: async ({ request, params }) => {
		const e = await ev(params.slug);
		await q('update station_keys set revoked_at=now() where id=$1 and event_id=$2 and revoked_at is null', [Number((await request.formData()).get('id')), e.id]);
	},
	setRequireStationKeys: async ({ request, params }) => {
		const e = await ev(params.slug);
		const on = (await request.formData()).get('on') === 'true';
		if (on && !(await q('select 1 from station_keys where event_id=$1 and revoked_at is null', [e.id])).length) return fail(400, { error: 'Make a station key first, or every laptop would be locked out.' });
		await q('update events set require_station_keys=$2 where id=$1', [e.id, on]);
	},
	// Reads are never deleted one by one: void/restore keeps an audit trail.
	voidRead: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		// voided_by_admin: the station's own value no longer overwrites this decision when it uploads the read again
		const id = Number(f.get('id'));
		const voided = f.get('voided') === 'true';
		const hit = await q('update reads set voided=$3, voided_by_admin=true, voided_at=case when $3 then now() end where id=$1 and event_id=$2 returning id', [id, e.id, voided]);
		if (hit.length) await q('insert into read_audit(event_id, read_id, action, reason) values($1,$2,$3,$4)', [e.id, id, voided ? 'void' : 'restore', String(f.get('reason') ?? '').trim().slice(0, 200)]);
		if (hit.length) await closeGaps(pool, e.id, (await q<{ bib: string }>(`select p.bib from reads r join participants p on ${MATCH} where r.id=$1 and p.event_id=$2`, [id, e.id])).map((x) => x.bib));
	},
	manualRead: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const bib = String(f.get('bib') ?? '').trim();
		const station = Number(f.get('station'));
		// the browser sends the typed time as epoch ms (see manualTime), so the server's timezone never enters into it
		const ms = String(f.get('ms') ?? '');
		const at = ms ? Number(ms) : String(f.get('time') ?? '').trim() ? NaN : Date.now();
		if (!bib || !station) return fail(400, { error: 'Bib and station are required' });
		if (!Number.isFinite(at) || at <= 0) return fail(400, { error: 'Time is not valid' });
		const [p] = await q<{ bib: string; tag: string }>('select bib, tag from participants where event_id=$1 and bib=$2', [e.id, bib]);
		if (!p) return fail(400, { error: `No participant with bib ${bib}` });
		const ok = await q('select 1 from stations where id=$1 and event_id=$2', [station, e.id]);
		if (!ok.length) return fail(400, { error: 'Unknown station' });
		const res = await q(
			// src per station: the same typed time at another station is a different read, not a duplicate
			`insert into reads(event_id, station_id, tag, bib, read_at_ms, device_id, src, source) values($1,$2,$3,$4,$5,'MANUAL-CENTRAL',$6,'admin_manual')
			 on conflict do nothing returning id`,
			[e.id, station, (p.tag || 'BIB-' + p.bib).toUpperCase(), p.bib, at, 'st' + station]
		);
		if (!res.length) return fail(400, { error: 'That exact read already exists' });
		await q("insert into read_audit(event_id, read_id, action, reason) values($1,$2,'admin_add',$3)", [e.id, res[0].id, String(f.get('reason') ?? '').trim().slice(0, 200)]);
		await closeGaps(pool, e.id, [p.bib]);
		return { manualAdded: true };
	},
	// What the public live board shows. A batch may also 'inherit' its category's level; 'all' sets every category and clears the wave overrides.
	setRelease: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const scope = String(f.get('scope'));
		const level = String(f.get('level'));
		const id = Number(f.get('id'));
		if (!(LEVELS as string[]).includes(level) && !((scope === 'batch' || scope === 'wave' || scope === 'runner') && level === 'inherit')) return fail(400, { error: 'Unknown level.' });
		if (scope === 'all') {
			await q('update categories set release=$2 where event_id=$1', [e.id, level]);
			await q('update batches set release=null where category_id in (select id from categories where event_id=$1)', [e.id]);
			await q('update participants set release=null where event_id=$1', [e.id]); // 'all' means all: one-off runner releases go too
		} else if (scope === 'category') {
			await q('update categories set release=$3 where id=$1 and event_id=$2', [id, e.id, level]);
		} else if (scope === 'wave') {
			await setWaveRelease(e.id, id, level === 'inherit' ? null : level);
		} else if (scope === 'batch') {
			await q('update batches set release=$3 where id=$1 and category_id in (select id from categories where event_id=$2)', [id, e.id, level === 'inherit' ? null : level]);
		} else if (scope === 'runner') {
			// one runner or team, released as soon as they finish, ahead of the rest of their wave
			await q('update participants set release=$3 where id=$1 and event_id=$2', [id, e.id, level === 'inherit' ? null : level]);
		} else return fail(400, { error: 'Unknown scope.' });
		await q("select pg_notify('reads', $1)", [String(e.id)]); // open boards refetch
		return { releaseSet: level };
	},
	// Fix a finish that landed a few ms late. The finish reads are kept; this time simply replaces them in the ranking.
	// The browser sends the epoch ms itself, so the server's timezone never enters into it.
	setFinishOverride: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const bib = String(f.get('bib') ?? '').trim();
		const at = Number(f.get('finish_ms'));
		const reason = String(f.get('reason') ?? '').trim().slice(0, 300);
		const by = String(f.get('by') ?? '').trim().slice(0, 80);
		const file = f.get('photo');
		if (!Number.isFinite(at) || at <= 0) return fail(400, { error: 'Finish time is not valid.' });
		if (!reason) return fail(400, { error: 'Give a reason for the override.' });
		if (!by) return fail(400, { error: 'Enter your name.' });
		// the proof photo is optional; when one is sent it is checked like any upload
		let photo: { mime: string; bytes: Uint8Array } | null = null;
		if (file instanceof File && file.size) {
			if (file.size > MAX_PHOTO_BYTES) return fail(400, { error: 'That photo is too large.' });
			const bytes = new Uint8Array(await file.arrayBuffer());
			const mime = sniffImage(bytes);
			if (!mime) return fail(400, { error: 'Use a JPG, PNG or WebP photo.' });
			photo = { mime, bytes };
		}
		const [p] = await q<{ id: number }>('select id from participants where event_id=$1 and bib=$2', [e.id, bib]);
		if (!p) return fail(404, { error: `No participant with bib ${bib}` });
		await q(
			`insert into finish_overrides(participant_id, finish_ms, reason, by, mime, data) values($1,$2,$3,$4,$5,$6)
			 on conflict(participant_id) do update set finish_ms=excluded.finish_ms, reason=excluded.reason, by=excluded.by, mime=excluded.mime, data=excluded.data, created_at=now()`,
			[p.id, Math.round(at), reason, by, photo?.mime ?? null, photo ? Buffer.from(photo.bytes) : null]
		);
		await q("select pg_notify('reads', $1)", [String(e.id)]); // open boards re-rank
		return { overrideSaved: bib };
	},
	// a station IN or OUT time set by hand: that runner's reads of that kind at the station are voided (kept, restorable) and
	// one manual read added. IN replaces the IN and WAIT reads (checkpoints only; the finish has its own override), OUT the OUT taps.
	setCheckpointTime: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const out = f.get('dir') === 'out';
		const bib = String(f.get('bib') ?? '').trim();
		const station = Number(f.get('station'));
		const at = Math.round(Number(f.get('finish_ms')));
		const by = String(f.get('by') ?? '').trim().slice(0, 80);
		if (!Number.isFinite(at) || at <= 0) return fail(400, { error: 'Time is not valid.' });
		if (!by) return fail(400, { error: 'Enter your name.' });
		const [p] = await q<{ id: number; bib: string; tag: string }>('select id, bib, tag from participants where event_id=$1 and bib=$2', [e.id, bib]);
		if (!p) return fail(404, { error: `No participant with bib ${bib}` });
		const ok = await q("select 1 from stations where id=$1 and event_id=$2 and kind = any($3)", [station, e.id, out ? ['checkpoint', 'finish'] : ['checkpoint']]);
		if (!ok.length) return fail(400, { error: 'Unknown station.' });
		const c = await pool.connect();
		try {
			await c.query('begin');
			await c.query(`update reads r set voided=true, voided_by_admin=true, voided_at=now() from participants p where p.id=$3 and r.event_id=$1 and r.station_id=$2 and r.is_out=$4 and not r.voided and ${MATCH}`, [e.id, station, p.id, out]);
			// the same time typed again: that manual read already exists, so bring it back
			await c.query(
				`insert into reads(event_id, station_id, tag, bib, read_at_ms, device_id, src, source, is_out) values($1,$2,$3,$4,$5,$6,$7,'admin_manual',$8)
				 on conflict(event_id, device_id, read_at_ms, tag, src) do update set voided=false, voided_by_admin=true`,
				[e.id, station, (p.tag || 'BIB-' + p.bib).toUpperCase(), p.bib, at, 'ADMIN ' + by, 'st' + station + (out ? 'out' : ''), out]
			);
			await closeGaps(c, e.id, [p.bib]);
			await c.query('commit');
		} catch (err) {
			await c.query('rollback');
			throw err;
		} finally {
			c.release();
		}
		await q("select pg_notify('reads', $1)", [String(e.id)]); // open boards re-rank
		return { checkpointSaved: bib };
	},
	// takes a marshal WAIT off one station: its WAIT taps are voided, so that station no longer takes time off the total.
	// voided_by_admin: the station or marshal phone uploading the tap again does not bring it back
	removeWait: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const bib = String(f.get('bib') ?? '').trim();
		const station = Number(f.get('station'));
		const [p] = await q<{ id: number }>('select id from participants where event_id=$1 and bib=$2', [e.id, bib]);
		if (!p) return fail(404, { error: `No participant with bib ${bib}` });
		const hit = await q(`update reads r set voided=true, voided_by_admin=true, voided_at=now() from participants p where p.id=$3 and r.event_id=$1 and r.station_id=$2 and r.is_wait and not r.voided and ${MATCH} returning r.id`, [e.id, station, p.id]);
		if (!hit.length) return fail(404, { error: 'No wait at that station.' });
		await closeGaps(pool, e.id, [bib]);
		await q("select pg_notify('reads', $1)", [String(e.id)]); // open boards re-rank
		return { waitRemoved: bib };
	},
	// minutes (0 clears it) for one runner or team: kind=penalty is added to the total time, kind=wait is taken off it
	setPenalty: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const wait = f.get('kind') === 'wait';
		const bib = String(f.get('bib') ?? '').trim();
		const min = Number(String(f.get('minutes') ?? '').replace(',', '.'));
		const note = String(f.get('note') ?? '').trim().slice(0, 300);
		if (!Number.isFinite(min) || min < 0 || min > 600) return fail(400, { error: `${wait ? 'Wait time' : 'Penalty'} must be 0 to 600 minutes.` });
		const sql = wait ? 'update participants set wait_ms=$3, wait_note=$4 where event_id=$1 and bib=$2 returning id' : 'update participants set penalty_ms=$3, penalty_note=$4 where event_id=$1 and bib=$2 returning id';
		const done = await q(sql, [e.id, bib, Math.round(min * 60000), min ? note : '']);
		if (!done.length) return fail(404, { error: `No participant with bib ${bib}` });
		await q("select pg_notify('reads', $1)", [String(e.id)]); // open boards re-rank
		return { penaltySaved: bib };
	},
	clearFinishOverride: async ({ request, params }) => {
		const e = await ev(params.slug);
		const bib = String((await request.formData()).get('bib') ?? '');
		await q('delete from finish_overrides where participant_id in (select id from participants where event_id=$1 and bib=$2)', [e.id, bib]);
		await q("select pg_notify('reads', $1)", [String(e.id)]);
		return { overrideCleared: bib };
	},
	// For wiping test data before the event. Station apps keep their own copies but do not re-send reads already confirmed
	// (only a read voided or restored there afterwards is sent again).
	clearReads: async ({ request, params }) => {
		const e = await ev(params.slug);
		if (String((await request.formData()).get('confirm') ?? '').trim() !== 'CLEAR') return fail(400, { error: 'Type CLEAR to confirm' });
		const r = await pool.query('delete from reads where event_id=$1', [e.id]);
		return { cleared: r.rowCount ?? 0 };
	}
};
