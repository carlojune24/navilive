import { error, fail, redirect } from '@sveltejs/kit';
import { pool, q } from '$lib/server/db';
import { hashKey, newKey } from '$lib/server/apikey';

const slugify = (s: string) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** The slug for a new event's name, or the message to show when that name can't be used. */
async function newSlug(name: string): Promise<{ slug: string } | { error: string }> {
	const slug = slugify(name);
	if (!slug) return { error: 'Event name required' };
	if (['guide', 'account', 'settings'].includes(slug)) return { error: 'That name is reserved. Use another.' };
	if ((await q('select 1 from events where slug=$1', [slug])).length) return { error: 'An event with that name exists' };
	return { slug };
}

export const load = async () => {
	// no scheduler here: events deleted more than 30 days ago are removed for good whenever this page loads (cascades to all their data)
	await q("delete from events where deleted_at < now() - interval '30 days'");
	const events = await q<{ id: number; name: string; slug: string; date: string | null; published: boolean; archived_at: string | null; deleted_at: string | null; days_left: number | null }>(
		"select id, name, slug, date, published, archived_at, deleted_at, greatest(0, ceil(extract(epoch from (deleted_at + interval '30 days' - now())) / 86400))::int as days_left from events order by id desc"
	);
	return {
		events: events.filter((e) => !e.archived_at),
		archived: events.filter((e) => e.archived_at && !e.deleted_at),
		deleted: events.filter((e) => e.deleted_at)
	};
};

export const actions = {
	// a draft event 404s on the live board; see hooks.server.ts
	publish: async ({ request }) => {
		const f = await request.formData();
		await q('update events set published=$2 where id=$1', [Number(f.get('id')), f.get('published') === 'true']);
		return { published: true };
	},
	// archived events leave the main list and the public board
	archive: async ({ request }) => {
		const f = await request.formData();
		await q('update events set archived_at=now(), published=false where id=$1 and archived_at is null', [Number(f.get('id'))]);
	},
	// back to the main list, from Archived or from Deleted
	restore: async ({ request }) => {
		const f = await request.formData();
		await q('update events set archived_at=null, deleted_at=null where id=$1', [Number(f.get('id'))]);
	},
	// only an archived event can be deleted; nothing is removed for 30 days
	remove: async ({ request }) => {
		const f = await request.formData();
		await q('update events set deleted_at=now() where id=$1 and archived_at is not null and deleted_at is null', [Number(f.get('id'))]);
	},
	// the name only: the slug stays, so station laptops, big screens and shared links keep working
	rename: async ({ request }) => {
		const f = await request.formData();
		const id = Number(f.get('id'));
		const name = String(f.get('name') ?? '').trim().slice(0, 200);
		if (!name) return fail(400, { renameError: 'Enter the event name.' });
		await q('update events set name=$2 where id=$1', [id, name]);
		await q("select pg_notify('reads', $1)", [String(id)]); // open boards refetch and show the new name
		return { renamed: true };
	},
	// for good, now: only an event already in Deleted (cascades to all its runners, reads and photos)
	purge: async ({ request }) => {
		const f = await request.formData();
		await q('delete from events where id=$1 and deleted_at is not null', [Number(f.get('id'))]);
	},
	create: async ({ request }) => {
		const f = await request.formData();
		const name = String(f.get('name') ?? '').trim();
		const date = String(f.get('date') ?? '') || null;
		const s = await newSlug(name);
		if ('error' in s) return fail(400, { error: s.error });
		const key = newKey();
		await q('insert into events(name, slug, date, api_key_hash, api_key) values($1,$2,$3,$4,$5)', [name, s.slug, date, hashKey(key), key]);
		await q(
			`insert into stations(event_id, name, kind, ord)
			 select id, v.n, v.k, v.o from events, (values ('Start','start',0),('Finish','finish',1)) v(n,k,o) where slug=$1`,
			[s.slug]
		);
		redirect(303, `/admin/${s.slug}`);
	},
	// Copies the setup of an event (settings, route, stations, categories, courses, batches and who is in them, release levels, participants, penalties, teams, finish wall backdrops, sponsors, organizers and partners, Champions background) under a new name.
	// Reads, start clocks (nothing is started in the copy), photos and the API key are never copied.
	duplicate: async ({ request }) => {
		const f = await request.formData();
		const src = Number(f.get('id'));
		const name = String(f.get('name') ?? '').trim();
		const date = String(f.get('date') ?? '') || null;
		if (!(await q('select 1 from events where id=$1', [src])).length) error(404, 'Event not found');
		const s = await newSlug(name);
		if ('error' in s) return fail(400, { error: s.error });
		const key = newKey();
		const c = await pool.connect();
		try {
			await c.query('begin');
			// the old and the new rows are matched by their unique keys: category name, station name, bib
			const ev = await c.query(
				`insert into events(name, slug, date, api_key_hash, api_key, award_places, age_brackets, award_exclusive, award_config, live_start, roll_size, start_in_out, finish_in_out, backdrop, gpx, gpx_name)
				 select $2, $3, $4, $5, $6, award_places, age_brackets, award_exclusive, award_config, live_start, roll_size, start_in_out, finish_in_out, backdrop, gpx, gpx_name from events where id=$1 returning id`,
				[src, name, s.slug, date, hashKey(key), key]
			);
			const to = ev.rows[0].id;
			await c.query('insert into stations(event_id, name, label, kind, ord, km, services) select $2, name, label, kind, ord, km, services from stations where event_id=$1', [src, to]);
			await c.query('insert into categories(event_id, name, sort, rank_by, gpx, gpx_name, archived_at, release) select $2, name, sort, rank_by, gpx, gpx_name, archived_at, release from categories where event_id=$1', [src, to]);
			// batches keep their name and release level, not their start clock (gun_ms stays null = not started)
			await c.query(
				`insert into batches(category_id, name, release)
				 select nc.id, b.name, b.release from batches b
				 join categories oc on oc.id=b.category_id and oc.event_id=$1 join categories nc on nc.event_id=$2 and nc.name=oc.name
					 order by b.id`,
				[src, to]
			);
			await c.query(
				`insert into category_courses(category_id, station_id, ord)
				 select nc.id, ns.id, cc.ord from category_courses cc
				 join categories oc on oc.id=cc.category_id and oc.event_id=$1 join categories nc on nc.event_id=$2 and nc.name=oc.name
				 join stations os on os.id=cc.station_id join stations ns on ns.event_id=$2 and ns.name=os.name`,
				[src, to]
			);
			await c.query(
				`insert into category_station_km(category_id, station_id, km)
				 select nc.id, ns.id, k.km from category_station_km k
				 join categories oc on oc.id=k.category_id and oc.event_id=$1 join categories nc on nc.event_id=$2 and nc.name=oc.name
				 join stations os on os.id=k.station_id join stations ns on ns.event_id=$2 and ns.name=os.name`,
				[src, to]
			);
			await c.query(
				`insert into participants(event_id, category_id, batch_id, bib, name, tag, extra, gender, age, release, penalty_ms, penalty_note, wait_ms, wait_note)
				 select $2, nc.id, nb.id, p.bib, p.name, p.tag, p.extra, p.gender, p.age, p.release, p.penalty_ms, p.penalty_note, p.wait_ms, p.wait_note from participants p
				 left join categories oc on oc.id=p.category_id left join categories nc on nc.event_id=$2 and nc.name=oc.name
				 left join batches ob on ob.id=p.batch_id left join batches nb on nb.category_id=nc.id and nb.name=ob.name
				 where p.event_id=$1`,
				[src, to]
			);
			await c.query(
				`insert into team_members(event_id, participant_id, name, gender, age, leg, tag, extra)
				 select $2, np.id, m.name, m.gender, m.age, m.leg, m.tag, m.extra from team_members m
				 join participants op on op.id=m.participant_id join participants np on np.event_id=$2 and np.bib=op.bib
				 where m.event_id=$1`,
				[src, to]
			);
			await c.query('insert into event_sponsors(event_id, name, url, mime, data, kind, ord) select $2, name, url, mime, data, kind, ord from event_sponsors where event_id=$1', [src, to]);
			await c.query('insert into event_champions_bg(event_id, mime, data) select $2, mime, data from event_champions_bg where event_id=$1', [src, to]);
			// finish wall: each category's backdrop with where its time and name sit
			await c.query(
				`insert into category_backdrops(category_id, mime, data, x, y, size, color, name_x, name_y, name_size, name_color)
				 select nc.id, b.mime, b.data, b.x, b.y, b.size, b.color, b.name_x, b.name_y, b.name_size, b.name_color from category_backdrops b
				 join categories oc on oc.id=b.category_id and oc.event_id=$1 join categories nc on nc.event_id=$2 and nc.name=oc.name`,
				[src, to]
			);
			await c.query('commit');
		} catch (err) {
			await c.query('rollback');
			throw err;
		} finally {
			c.release();
		}
		redirect(303, `/admin/${s.slug}`);
	}
};
