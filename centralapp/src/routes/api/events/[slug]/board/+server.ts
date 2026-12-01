import { json } from '@sveltejs/kit';
import { q } from '$lib/server/db';
import { changeVersion } from '$lib/server/live';
import { authEvent } from '$lib/server/station';
import { parseWaitCfg } from '$lib/marshal';

// Every marshal phone refetches on the same ping: one computation serves them all (the loadResults pattern).
// Any change notification makes the next request compute afresh; 1.5 s is the most a payload is ever reused.
const shared = new Map<number, { version: number; at: number; p: ReturnType<typeof compute> }>();

/**
 * Everything the marshal tagging page needs, in one trip. The page keeps no other server state: it polls
 * this and posts taps to the normal reads endpoint. bigints are cast to float8 so they arrive as numbers.
 */
export const GET = async ({ params, request }) => {
	const e = await authEvent(params.slug, request);
	const version = changeVersion();
	let hit = shared.get(e.id);
	if (!hit || hit.version !== version || Date.now() - hit.at >= 1500) {
		const p = compute(e.id);
		shared.set(e.id, (hit = { version, at: Date.now(), p }));
		p.catch(() => shared.delete(e.id));
	}
	// per request: each phone sets its clock offset from it
	return json({ ...(await hit.p), serverMs: Date.now() });
};

async function compute(eventId: number) {
	const [stations, categories, batches, participants, tagged, courses, waitRow] = await Promise.all([
		// name stays what the stations send (taps post it back); label is only shown
		q('select id, name, label, kind, ord from stations where event_id=$1 order by ord, id', [eventId]),
		q('select id, name, gun_ms::float8 as gun_ms from categories where event_id=$1 and archived_at is null order by sort, name', [eventId]),
		q('select b.id, b.name, b.category_id, b.gun_ms::float8 as gun_ms from batches b join categories c on c.id=b.category_id where c.event_id=$1 order by (case when b.name ~ \'^[0-9]{1,9}$\' then b.name::int end), b.name, b.id', [eventId]),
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
		q<{ value: string }>("select value from app_settings where key='marshal_wait'")
	]);
	return { stations, categories, batches, participants, tagged, courses, waitCfg: parseWaitCfg(waitRow[0]?.value ?? null) };
}
