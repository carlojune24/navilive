import { randomInt } from 'node:crypto';
import type pg from 'pg';
import { pool, q } from './db';

/** Puts runners into the category's next numbered batch ("1", "2", ...). Call inside a transaction that holds the category row lock. */
export async function newBatch(c: pg.PoolClient, cat: number, ids: number[]) {
	const next = await c.query("select coalesce(max(name::int), 0) + 1 as n from batches where category_id=$1 and name ~ '^[0-9]{1,9}$'", [cat]);
	const name = String(next.rows[0].n);
	// a batch made after its category started runs on the category's clock, or its runners would lose their times
	const b = await c.query('insert into batches(category_id, name, gun_ms) values($1,$2,(select gun_ms from categories where id=$1)) returning id', [cat, name]);
	await c.query('update participants set batch_id=$1 where id = any($2)', [b.rows[0].id, ids]);
	return { id: b.rows[0].id as number, name };
}

export type ScheduleResult = { waves: number; runners: number; moved: number; missing: string[]; skipped: string[] };

/**
 * Start schedule -> waves, for the whole event: each bib (found by race number) goes into its own category's wave of that number.
 * Those waves are `shared`: the same number in every category starts together (startBatch). Bibs not in the event are returned,
 * runners of an already started wave are left alone, and a wave a reschedule emptied is dropped. Safe to re-run.
 * `force` = a hand add/move into a wave: started waves are allowed too, the runner takes that wave's start time.
 */
export async function importSchedule(eventId: number, rows: { heat: number | string; bib: string }[], force = false): Promise<ScheduleResult> {
	const c = await pool.connect();
	try {
		await c.query('begin');
		const have = await c.query<{ id: number; bib: string; category_id: number | null; batch_id: number | null; gun_ms: string | null }>(
			'select p.id, p.bib, p.category_id, p.batch_id, b.gun_ms from participants p left join batches b on b.id=p.batch_id where p.event_id=$1 and p.bib = any($2)',
			[eventId, rows.map((r) => r.bib)]
		);
		const byBib = new Map(have.rows.map((p) => [p.bib, p]));
		const cats = [...new Set(have.rows.map((p) => p.category_id).filter((x): x is number => x !== null))].sort((a, z) => a - z);
		for (const cat of cats) await c.query('select 1 from categories where id=$1 for update', [cat]); // same lock as newBatch, always in id order
		const started = new Set((await c.query<{ category_id: number; name: string }>('select category_id, name from batches where category_id = any($1) and gun_ms is not null', [cats])).rows.map((b) => `${b.category_id}|${b.name}`));
		// a shared wave that has started in any category counts as started everywhere
		const startedWaves = new Set((await c.query<{ name: string }>('select b.name from batches b join categories c on c.id=b.category_id where c.event_id=$1 and b.shared and b.gun_ms is not null', [eventId])).rows.map((b) => b.name));
		const missing = new Set<string>();
		const skipped = new Set<string>();
		const groups = new Map<string, { cat: number; name: string; ids: number[] }>();
		let moved = 0;
		for (const r of rows) {
			const p = byBib.get(r.bib);
			const name = String(r.heat);
			if (!p || p.category_id === null) missing.add(r.bib);
			else if (!force && (p.gun_ms !== null || started.has(`${p.category_id}|${name}`) || startedWaves.has(name))) skipped.add(r.bib);
			else {
				const key = `${p.category_id}|${name}`;
				(groups.get(key) ?? groups.set(key, { cat: p.category_id, name, ids: [] }).get(key)!).ids.push(p.id);
				if (p.batch_id !== null) moved++;
			}
		}
		let runners = 0;
		for (const { cat, name, ids } of groups.values()) {
			// a new batch of a wave that has already started takes that wave's clock, else its runners would lose their times
			await c.query(
				`insert into batches(category_id, name, gun_ms, shared) values($1,$2,
				   coalesce((select b2.gun_ms from batches b2 join categories c2 on c2.id=b2.category_id where c2.event_id=$3 and b2.shared and b2.name=$2 and b2.gun_ms is not null limit 1), (select gun_ms from categories where id=$1)),true)
				 on conflict(category_id, name) do update set shared=true`,
				[cat, name, eventId]
			);
			await c.query('update participants set batch_id=(select id from batches where category_id=$1 and name=$2) where id = any($3)', [cat, name, ids]);
			runners += ids.length;
		}
		// a rescheduled team leaves its old wave empty: drop it so no ghost wave is left to start
		await c.query('delete from batches b where b.shared and b.gun_ms is null and b.category_id in (select id from categories where event_id=$1) and not exists (select 1 from participants p where p.batch_id=b.id)', [eventId]);
		await c.query('commit');
		return { waves: groups.size, runners, moved, missing: [...missing], skipped: [...skipped] };
	} catch (err) {
		await c.query('rollback');
		throw err;
	} finally {
		c.release();
	}
}

/** The batch ids a start or reset acts on: the batch itself plus, when it is `shared`, the same-numbered wave of every other category of the event. */
const SAME_WAVE = `b.category_id in (select id from categories where event_id=$2) and (b.id=$1 or (b.shared and b.name=(select t.name from batches t join categories tc on tc.id=t.category_id where t.id=$1 and t.shared and tc.event_id=$2)))`;

/** No ms typed = Start pressed now, only if not started yet. Returns false when the batch is not this event's or already started. A shared wave starts in every category at once. */
export async function startBatch(eventId: number, batchId: number, ms: number, typed: boolean) {
	const target = await q('select 1 from batches b where b.id=$1 and b.category_id in (select id from categories where event_id=$2) and ($3 or b.gun_ms is null)', [batchId, eventId, typed]);
	if (!target.length) return false;
	await q(`update batches b set gun_ms=$3 where ${SAME_WAVE} and ($4 or b.gun_ms is null)`, [batchId, eventId, ms, typed]);
	await q("select pg_notify('reads', $1)", [String(eventId)]); // open boards refetch
	return true;
}

/** OUT pressed: releases a started wave (a shared wave in every category) to station 1. False when the wave is not this event's, has not started, or is already out. */
export async function startOutBatch(eventId: number, batchId: number, ms: number) {
	const done = await q(`update batches b set out_ms=$3 where ${SAME_WAVE} and b.gun_ms is not null and b.out_ms is null returning b.id`, [batchId, eventId, ms]);
	if (!done.length) return false;
	await q("select pg_notify('reads', $1)", [String(eventId)]); // open boards refetch
	return true;
}

/** Deletes an unstarted wave, in every category when it is shared; its runners go back to "not in a wave". Returns how many batches went. */
export async function deleteWave(eventId: number, batchId: number) {
	const gone = await q(`delete from batches b where ${SAME_WAVE} and b.gun_ms is null returning b.id`, [batchId, eventId]);
	if (gone.length) await q("select pg_notify('reads', $1)", [String(eventId)]);
	return gone.length;
}

/** What the public board shows for a wave ('inherit' = follow the category), in every category when it is shared. */
export async function setWaveRelease(eventId: number, batchId: number, level: string | null) {
	await q(`update batches b set release=$3 where ${SAME_WAVE}`, [batchId, eventId, level]);
}

/** Back to "not started" (a shared wave in every category). */
export async function clearBatch(eventId: number, batchId: number) {
	await q(`update batches b set gun_ms=null, out_ms=null where ${SAME_WAVE}`, [batchId, eventId]);
}

/** k distinct items picked at random, in pick order (crypto random: a raffle must not be guessable). */
export function pickRandom<T>(items: T[], k: number) {
	const a = [...items];
	for (let i = 0; i < Math.min(k, a.length); i++) {
		const j = i + randomInt(a.length - i);
		[a[i], a[j]] = [a[j], a[i]];
	}
	return a.slice(0, Math.min(k, a.length));
}

/** Live Start view: rolls up to `size` free runners of the category (one gender when given) into the next batch. */
export async function rollBatch(eventId: number, cat: number, size: number, gender: 'M' | 'F' | null) {
	const c = await pool.connect();
	try {
		await c.query('begin');
		await c.query('select 1 from categories where id=$1 for update', [cat]); // two rolls at once cannot take the same runners or number
		const free = await c.query<{ id: number; bib: string; name: string; gender: string }>(
			"select id, bib, name, coalesce(gender,'') as gender from participants where event_id=$1 and category_id=$2 and batch_id is null and ($3::text is null or gender=$3)",
			[eventId, cat, gender]
		);
		const picks = pickRandom(free.rows, size);
		if (!picks.length) {
			await c.query('rollback');
			return null;
		}
		const batch = await newBatch(c, cat, picks.map((p) => p.id));
		await c.query('commit');
		return { batch, picks: picks.map(({ bib, name, gender }) => ({ bib, name, gender })) };
	} catch (err) {
		await c.query('rollback');
		throw err;
	} finally {
		c.release();
	}
}

export type StartRunner = { bib: string; name: string; gender: string };
export type StartCat = { id: number; name: string; free: StartRunner[]; freeCount: number; batches: { id: number; name: string; gun_ms: number | null; members: StartRunner[] }[] };

/** What the live Start view shows. The free (not yet rolled) runners' names go to the organizer only. */
export async function loadStarts(slug: string, admin: boolean) {
	const [ev] = await q<{ id: number; live_start: boolean; roll_size: number }>('select id, live_start, roll_size from events where slug=$1', [slug]);
	if (!ev?.live_start) return null;
	const [cats, ps, bs] = await Promise.all([
		q<{ id: number; name: string }>('select id, name from categories where event_id=$1 and archived_at is null order by sort, name', [ev.id]),
		q<{ category_id: number; batch_id: number | null } & StartRunner>("select category_id, batch_id, bib, name, coalesce(gender,'') as gender from participants where event_id=$1 order by bib", [ev.id]),
		q<{ id: number; name: string; category_id: number; gun_ms: number | null }>('select b.id, b.name, b.category_id, b.gun_ms from batches b join categories c on c.id=b.category_id where c.event_id=$1 order by b.id desc', [ev.id])
	]);
	const strip = ({ bib, name, gender }: StartRunner) => ({ bib, name, gender });
	const categories: StartCat[] = cats.map((c) => {
		const free = ps.filter((p) => p.category_id === c.id && !p.batch_id);
		return {
			...c,
			freeCount: free.length,
			free: admin ? free.map(strip) : [],
			batches: bs.filter((b) => b.category_id === c.id).map((b) => ({ id: b.id, name: b.name, gun_ms: b.gun_ms, members: ps.filter((p) => p.batch_id === b.id).map(strip) }))
		};
	});
	return { size: ev.roll_size, serverMs: Date.now(), categories };
}
