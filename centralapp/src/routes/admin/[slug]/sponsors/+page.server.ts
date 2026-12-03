import { error, fail } from '@sveltejs/kit';
import { q } from '$lib/server/db';
import { MAX_PHOTO_BYTES, sniffImage } from '$lib/image';
import { cleanUrl, kindOf, type LogoKind } from '$lib/sponsors';

// Admin only (the /admin hook). Sponsor logos are shown in the live board's footer; organizer and partner logos and the
// Champions background on the full-screen Champions podium.
async function ev(slug: string) {
	const [e] = await q<{ id: number; name: string; slug: string; backdrop: string | null }>('select id, name, slug, backdrop from events where slug=$1', [slug]);
	if (!e) error(404, 'Event not found');
	return e;
}
const notify = (id: number) => q("select pg_notify('reads', $1)", [String(id)]); // open boards refetch

export const load = async ({ params }) => {
	const event = await ev(params.slug);
	const sponsors = await q<{ id: number; name: string; url: string; kind: LogoKind; v: number }>(
		'select id, name, url, kind, (extract(epoch from updated_at)*1000)::float8 as v from event_sponsors where event_id=$1 order by ord, id',
		[event.id]
	);
	const [bg] = await q<{ v: number }>('select (extract(epoch from updated_at)*1000)::float8 as v from event_champions_bg where event_id=$1', [event.id]);
	return { event, sponsors, championsBg: bg?.v ?? null };
};

export const actions = {
	add: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const name = String(f.get('name') ?? '').trim().slice(0, 120);
		const url = cleanUrl(String(f.get('url') ?? '').slice(0, 500));
		const file = f.get('logo');
		const kind = kindOf(f.get('kind'));
		if (!kind) return fail(400, { error: 'Choose organizer, partner or sponsor.' });
		if (!name) return fail(400, { error: 'Enter the name.' });
		if (url === null) return fail(400, { error: 'The website must be a web address, like example.com.' });
		if (!(file instanceof File) || !file.size) return fail(400, { error: 'Choose the logo.' });
		if (file.size > MAX_PHOTO_BYTES) return fail(400, { error: 'That logo is too large.' });
		const bytes = new Uint8Array(await file.arrayBuffer());
		const mime = sniffImage(bytes);
		if (!mime) return fail(400, { error: 'Use a JPG, PNG or WebP logo.' });
		await q(
			`insert into event_sponsors(event_id, name, url, mime, data, kind, ord)
			 values($1,$2,$3,$4,$5,$6,(select coalesce(max(ord),0)+1 from event_sponsors where event_id=$1))`,
			[e.id, name, url, mime, Buffer.from(bytes), kind]
		);
		await notify(e.id);
		return { added: name };
	},
	remove: async ({ request, params }) => {
		const e = await ev(params.slug);
		await q('delete from event_sponsors where id=$1 and event_id=$2', [Number((await request.formData()).get('id')), e.id]);
		await notify(e.id);
		return { removed: true };
	},
	// swap with the neighbour above or below
	move: async ({ request, params }) => {
		const e = await ev(params.slug);
		const f = await request.formData();
		const id = Number(f.get('id'));
		const up = f.get('dir') === 'up';
		const list = await q<{ id: number; ord: number; kind: string }>('select id, ord, kind from event_sponsors where event_id=$1 order by ord, id', [e.id]);
		const i = list.findIndex((s) => s.id === id);
		// the neighbour in the same group (organizers, partners and sponsors are each ordered on their own)
		const step = up ? -1 : 1;
		let j = i + step;
		while (i >= 0 && j >= 0 && j < list.length && list[j].kind !== list[i].kind) j += step;
		if (i < 0 || j < 0 || j >= list.length) return { moved: false };
		// renumber the whole list so equal ord values never get stuck
		const order = list.map((s) => s.id);
		[order[i], order[j]] = [order[j], order[i]];
		await q('update event_sponsors s set ord=x.n from unnest($2::int[]) with ordinality x(id, n) where s.id=x.id and s.event_id=$1', [e.id, order]);
		await notify(e.id);
		return { moved: true };
	},
	// the Champions podium background (one per event)
	background: async ({ request, params }) => {
		const e = await ev(params.slug);
		const file = (await request.formData()).get('image');
		if (!(file instanceof File) || !file.size) return fail(400, { error: 'Choose the background image.' });
		if (file.size > MAX_PHOTO_BYTES) return fail(400, { error: 'That image is too large.' });
		const bytes = new Uint8Array(await file.arrayBuffer());
		const mime = sniffImage(bytes);
		if (!mime) return fail(400, { error: 'Use a JPG, PNG or WebP image.' });
		await q(
			`insert into event_champions_bg(event_id, mime, data) values($1,$2,$3)
			 on conflict(event_id) do update set mime=excluded.mime, data=excluded.data, updated_at=now()`,
			[e.id, mime, Buffer.from(bytes)]
		);
		await notify(e.id);
		return { background: true };
	},
	// what the live board and the Champions podium show behind them: the looping video or the uploaded picture
	backdrop: async ({ request, params }) => {
		const e = await ev(params.slug);
		const v = (await request.formData()).get('backdrop');
		if (v !== 'video' && v !== 'image') return fail(400, { error: 'Choose video or image.' });
		await q('update events set backdrop=$2 where id=$1', [e.id, v]);
		await notify(e.id);
		return { backdrop: v };
	},
	removeBackground: async ({ params }) => {
		const e = await ev(params.slug);
		await q('delete from event_champions_bg where event_id=$1', [e.id]);
		await notify(e.id);
		return { background: false };
	}
};
