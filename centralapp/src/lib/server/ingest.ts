import { pool } from './db';
import type { PoolClient } from 'pg';
import { seenBy, stampShift, undoLocked } from '$lib/marshal';
import { defaultCourse } from '$lib/progress';

export type InRead = { tag: string; read_at_ms: number; device_id?: unknown; station?: unknown; bib?: unknown; voided?: unknown; server_time?: unknown; src?: unknown; out?: unknown; wait?: unknown };

/**
 * A marshal Undo of the tap stored under this device/tag/stamp is refused once the runner has moved on (the same
 * undoLocked rule the marshal page shows): the page's own copy of the board can be stale, so the server decides.
 */
async function undoRefused(c: PoolClient, eventId: number, device: string, tag: string, clientMs: number) {
	const [row] = (await c.query('select station_id, bib, is_out, is_wait, read_at_ms from reads where event_id=$1 and device_id=$2 and tag=$3 and client_ms=$4 and not voided', [eventId, device, tag, clientMs])).rows;
	if (!row?.station_id || !row.bib) return false;
	// an IN cannot go while its OUT stands: undo the OUT first, so no OUT is ever left without an IN
	if (!row.is_out && (await c.query('select 1 from reads where event_id=$1 and bib=$2 and station_id=$3 and is_out and not voided limit 1', [eventId, row.bib, row.station_id])).rows.length) return true;
	// a WAIT cannot go while the IN that ended it stands: undo the IN first, or the wait would lose its end
	if (row.is_wait && (await c.query('select 1 from reads where event_id=$1 and bib=$2 and station_id=$3 and not is_out and not is_wait and not voided and read_at_ms >= $4 limit 1', [eventId, row.bib, row.station_id, row.read_at_ms])).rows.length) return true;
	// one after another: a pg client runs one query at a time
	const stations = await c.query('select id, kind, ord from stations where event_id=$1', [eventId]);
	const course = await c.query('select cc.station_id from category_courses cc join participants p on p.category_id=cc.category_id where p.event_id=$1 and p.bib=$2 order by cc.ord', [eventId, row.bib]);
	const tagged = await c.query('select bib, station_id, read_at_ms::float8 as at from reads where event_id=$1 and bib=$2 and not voided and not is_out and station_id is not null', [eventId, row.bib]);
	const ids = course.rows.length ? course.rows.map((r) => r.station_id as number) : defaultCourse(stations.rows as { id: number; kind: string }[]).map((s) => s.id);
	const finishIds = stations.rows.filter((s) => s.kind === 'finish').map((s) => s.id as number);
	return undoLocked(row.bib, seenBy(tagged.rows), row.station_id, ids, finishIds);
}

/** The one place reads enter the database: the live station upload and the manual file upload both use it, so duplicates are judged identically. */
export async function insertReads(eventId: number, reads: InRead[], keyId: number | null = null) {
	const c = await pool.connect();
	try {
		await c.query('begin');
		let inserted = 0;
		let updated = 0;
		const locked: number[] = []; // indexes of marshal Undos refused because the runner has a later read
		const shift = stampShift(reads.filter((r) => r.server_time === true).map((r) => r.read_at_ms), Date.now());
		for (const [i, r] of reads.entries()) {
			// a marshal tap: the server's clock decides the time, the phone's stamp only keys resends and Undo
			const marshal = r.server_time === true;
			const at = marshal ? r.read_at_ms + shift : r.read_at_ms;
			if (marshal) {
				if (r.voided === true && (await undoRefused(c, eventId, String(r.device_id ?? ''), r.tag, r.read_at_ms))) {
					locked.push(i);
					continue;
				}
				// station matched by name (case-insensitive); unknown/blank -> null, still stored
				const res = await c.query(
					`insert into reads(event_id, station_id, tag, bib, read_at_ms, device_id, voided, station_name_sent, client_ms, source, key_id, is_out, is_wait)
					 values($1,(select id from stations where event_id=$1 and lower(name)=lower(trim($2)) order by id limit 1),$3,
					        coalesce($4,(select bib from participants where event_id=$1 and tag<>'' and upper(tag)=upper($3) limit 1),(select bib from participants where event_id=$1 and bib=$3 limit 1)),$5,$6,$7,$8,$9,'marshal',$10,$11,$12)
					 on conflict (event_id, device_id, tag, client_ms) where client_ms is not null do update set voided = excluded.voided
					   where reads.voided is distinct from excluded.voided and not reads.voided_by_admin
					 returning (xmax = 0) as inserted`, // an existing read only changes when the station voids/restores it
					[eventId, String(r.station ?? ''), r.tag, r.bib ? String(r.bib) : null, at, String(r.device_id ?? ''), r.voided === true, String(r.station ?? '').trim().slice(0, 80), r.read_at_ms, keyId, r.out === true, r.wait === true && r.out !== true]
				);
				if (res.rows[0]?.inserted) inserted++;
				else if (res.rows[0]) updated++;
				continue;
			}
			const station = String(r.station ?? '').trim().slice(0, 80);
			const device = String(r.device_id ?? '');
			const src = String(r.src ?? '').slice(0, 100);
			const voided = r.voided === true;
			// the station app marks its hand taps with device 'MANUAL' and a 'manual-' identity; anything else is the reader
			const source = device === 'MANUAL' || src.startsWith('manual-') ? 'station_manual' : 'rfid';
			// The same read already stored? With an identity (src) it must match exactly, or be a row stored before identities
			// existed at the same station. Without one (file upload, older station app) device + time + tag decide, as before.
			const [old] = (
				await c.query(
					`select id, src, voided, voided_by_admin from reads
					 where event_id=$1 and device_id=$2 and read_at_ms=$3 and tag=$4
					   and (src=$5 or $5='' or (src='' and lower(station_name_sent)=lower($6)))
					 order by (src=$5) desc, (lower(station_name_sent)=lower($6)) desc limit 1`,
					[eventId, device, r.read_at_ms, r.tag, src, station]
				)
			).rows;
			if (old) {
				const adopt = src !== '' && old.src === '';
				const flip = old.voided !== voided && !old.voided_by_admin; // an existing read only changes when the station voids/restores it
				if (adopt || flip) await c.query('update reads set src=$2, voided=$3 where id=$1', [old.id, adopt ? src : old.src, flip ? voided : old.voided]);
				if (flip) updated++;
				continue;
			}
			// station matched by name (case-insensitive); unknown/blank -> null, still stored. The runner: the central app's own
			// tag mapping first (a station's roster copy can be stale), then the bib the station sent, then a bib typed as the tag.
			const res = await c.query(
				`insert into reads(event_id, station_id, tag, bib, read_at_ms, device_id, voided, station_name_sent, src, source, key_id)
				 values($1,(select id from stations where event_id=$1 and lower(name)=lower(trim($2)) order by id limit 1),$3,
				        coalesce((select bib from participants where event_id=$1 and tag<>'' and upper(tag)=upper($3) limit 1),$4,(select bib from participants where event_id=$1 and bib=$3 limit 1)),$5,$6,$7,$2,$8,$9,$10)
				 on conflict do nothing returning id`,
				[eventId, station, r.tag, r.bib ? String(r.bib) : null, r.read_at_ms, device, voided, src, source, keyId]
			);
			if (res.rows[0]) inserted++;
		}
		await c.query('commit');
		if (updated) await pool.query("select pg_notify('reads', $1)", [String(eventId)]); // the insert trigger covers new reads, not a void or restore
		return { received: reads.length, inserted, updated, duplicates: reads.length - inserted - updated - locked.length, locked };
	} catch (err) {
		await c.query('rollback');
		throw err;
	} finally {
		c.release();
	}
}
