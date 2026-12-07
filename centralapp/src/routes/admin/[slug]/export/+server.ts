import { error } from '@sveltejs/kit';
import { q } from '$lib/server/db';
import { loadResults } from '$lib/server/live';
import { MATCH } from '$lib/server/stationdata';
import { fmt, genderLabel, type Row } from '$lib/results';
import { parseConfig, resolveOptions } from '$lib/awardcfg';
import { toCsv } from '$lib/csv';
import { loadTrails } from '$lib/server/trails';
import { SOURCE_LABEL } from '$lib/readtrail';
import writeExcelFile from 'write-excel-file/node';

const DIVISION: Record<string, string> = { Men: "Men's", M: "Men's", Women: "Women's", F: "Women's", Mix: 'Mixed', X: 'Mixed' };
const STATUS = { finished: 'finished', 'on-course': 'on course', 'not-started': 'not started' } as const;
const SECTIONS: [string, string][] = [["Men's", 'All Men'], ["Women's", 'All Women'], ['Mixed', 'All Mixed']];

/** The "Results and Splits" workbook for organizers: one sheet with an All Men / All Women / All Mixed section each, then a
 *  tab per division. CP columns are the time spent at each station (check in to check out); times show as 0:20:07. */
async function resultsSheet(slug: string) {
	const res = await loadResults(slug, 'gun', { includeHiddenAwards: true });
	if (!res) error(404, 'Event not found');
	// team, nationality and age group are imported columns (participants.extra); a team without them uses its first member's
	const ps = await q<{ bib: string; gender: string; extra: Record<string, string> | null; mx: Record<string, string> | null }>(
		`select p.bib, p.gender, p.extra, (select tm.extra from team_members tm where tm.participant_id=p.id order by tm.leg, tm.id limit 1) as mx
		 from participants p join events e on e.id=p.event_id where e.slug=$1`,
		[slug]
	);
	const info = new Map(ps.map((p) => [p.bib, p]));
	const pick = (bib: string, ...keys: string[]) => {
		const p = info.get(bib);
		for (const k of keys) {
			const v = p?.extra?.[k] || p?.mx?.[k];
			if (v) return v;
		}
		return '';
	};
	// a real Excel time (fraction of a day) so it still sorts and adds up, shown as 0:20:07
	const time = (ms: number | null) => (ms === null ? null : { type: Number, value: Math.floor(ms / 1000) / 86400, format: '[h]:mm:ss' });
	const bold = (value: string) => ({ value, fontWeight: 'bold' as const });
	// age group: the imported column, else the team's age in the category's own brackets (as in the results CSV)
	const [ev] = await q<{ award_places: number; age_brackets: string; award_exclusive: boolean; award_config: unknown }>('select award_places, age_brackets, award_exclusive, award_config from events where slug=$1', [slug]);
	const defaults = { places: ev?.award_places ?? 3, brackets: ev?.age_brackets ?? '', exclusive: ev?.award_exclusive ?? false };
	const { cfg } = parseConfig(ev?.award_config);
	// CP columns: every category's stations, in course order, one column per station name
	const cps: string[] = [];
	for (const c of res.categories) for (const s of c.course) if (!cps.includes(s.name)) cps.push(s.name);
	const head = ['Race Name', 'Bib Number', 'Team Name', 'Team', 'Category', 'Nationality', 'Gender', 'Age Group', 'Team Division', "Men's Category", "Women's Category", 'Mixed Category', 'Result Status', 'Finish Time', 'Loops Completed', ...cps.map((s) => `CP ${s}`)].map(bold);
	const groups = new Map<string, { time: number | null; cells: unknown[] }[]>();
	for (const c of res.categories) {
		const brackets = resolveOptions(defaults, cfg, c.id).groups;
		for (const r of c.progress) {
			const g = info.get(r.bib)?.gender ?? '';
			const d = DIVISION[r.division ?? g] ?? '';
			const age = c.rows.find((x) => x.bib === r.bib)?.age ?? null;
			const ageGroup = pick(r.bib, 'age group') || (age === null ? '' : (brackets.find((b) => age >= b.min && age <= b.max)?.label ?? ''));
			const t = r.state === 'finished' ? r.time : null;
			(groups.get(d) ?? groups.set(d, []).get(d)!).push({
				time: t,
				cells: [
					res.event, r.bib, r.name, pick(r.bib, 'team', 'club', 'team name'), c.name, pick(r.bib, 'nationality', 'country'),
					g === 'M' ? 'male' : g === 'F' ? 'female' : '', ageGroup, d,
					d === "Men's" ? d : null, d === "Women's" ? d : null, d === 'Mixed' ? d : null,
					STATUS[r.state], time(t), null,
					...cps.map((name) => { const i = c.course.findIndex((s) => s.name === name); return i >= 0 ? time(r.dwell?.[i] ?? null) : null; })
				]
			});
		}
	}
	// fastest first; not finished after them, in their category order (sort is stable)
	for (const rows of groups.values()) rows.sort((a, b) => (a.time ?? Infinity) - (b.time ?? Infinity));
	const order: [string, string][] = [...SECTIONS, ...[...groups.keys()].filter((d) => !SECTIONS.some(([k]) => k === d)).map((d): [string, string] => [d, d ? `All ${d}` : 'Others'])];
	const section = (d: string, title: string) => [[bold(title)], head, ...groups.get(d)!.map((x) => x.cells)];
	const used = order.filter(([d]) => groups.get(d)?.length);
	const sheets: { sheet: string; data: unknown[][] }[] = [
		{ sheet: 'Results and Splits', data: used.length ? used.flatMap(([d, title], k) => [...(k ? [[null]] : []), ...section(d, title)]) : [[bold('No runners yet')]] },
		// Excel tab names: at most 31 characters, none of []:*?/\
		...used.map(([d, title]) => ({ sheet: (d || 'Others').replace(/[[\]:*?/\\]/g, ' ').slice(0, 31), data: section(d, title) }))
	];
	// shortcut: cell objects are typed loosely here; the library checks them when it writes
	const buf = await writeExcelFile(sheets as Parameters<typeof writeExcelFile>[0]).toBuffer();
	return new Response(new Uint8Array(buf), {
		headers: {
			'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
			'content-disposition': `attachment; filename="${slug}-results-sheet.xlsx"`,
			'cache-control': 'no-store'
		}
	});
}

// Under /admin, so the session check in hooks.server.ts already protects it.
export const GET = async ({ params, url }) => {
	const kind = url.searchParams.get('kind') ?? 'results';
	const mode = url.searchParams.get('mode') === 'own' ? 'own' : 'gun';
	let rows: (string | number | null)[][];
	let name: string;

	if (kind === 'sheet') return resultsSheet(params.slug);
	if (kind === 'reads') {
		const [ev] = await q<{ id: number }>('select id from events where slug=$1', [params.slug]);
		if (!ev) error(404, 'Event not found');
		const reads = await q(
			`select r.read_at_ms, s.name as station, coalesce(r.bib, p.bib) as bib, p.name, r.tag, r.device_id, r.source, r.is_out, r.is_wait, r.voided
			 from reads r left join stations s on s.id=r.station_id
			 left join participants p on ${MATCH}
			 where r.event_id=$1 order by r.read_at_ms, r.id`,
			[ev.id]
		);
		rows = [
			['time_iso', 'time_ms', 'station', 'bib', 'name', 'tag', 'device', 'source', 'in_out', 'voided'],
			...reads.map((r) => [new Date(r.read_at_ms).toISOString(), r.read_at_ms, r.station, r.bib, r.name, r.tag, r.device_id, SOURCE_LABEL[r.source as keyof typeof SOURCE_LABEL] ?? r.source, r.is_out ? 'out' : r.is_wait ? 'wait' : 'in', r.voided ? 'yes' : ''])
		];
		name = 'reads';
	} else if (kind === 'trail') {
		const [ev] = await q<{ id: number }>('select id from events where slug=$1', [params.slug]);
		if (!ev) error(404, 'Event not found');
		const { stations, trails } = await loadTrails(ev.id);
		const stName = new Map(stations.map((s) => [s.id, s.name]));
		// one row per runner per course station: who saw them there, which read counts, and the runner's flags
		rows = [
			['bib', 'name', 'category', 'station', 'rfid_reads', 'hand_reads', 'voided_reads', 'counted_time_iso', 'counted_source', 'runner_flags'],
			...trails.flatMap(({ p, trail }) =>
				trail.slots.map((s) => [
					p.bib, p.name, p.category, stName.get(s.station_id) ?? '',
					s.reads.filter((r) => !r.voided && r.source === 'rfid').length,
					s.reads.filter((r) => !r.voided && r.source !== 'rfid').length,
					s.reads.filter((r) => r.voided).length,
					s.counted ? new Date(s.counted.read_at_ms).toISOString() : '',
					s.counted ? SOURCE_LABEL[s.counted.source] : '',
					trail.flags.join(' ')
				])
			)
		];
		name = 'read-trails';
	} else if (kind === 'template') {
		rows = [['bib', 'name', 'gender', 'age', 'tag'], ['101', 'Jane Doe', 'F', 34, '0000000001'], ['102', 'John Smith', 'M', 41, '']];
		name = 'participants-template';
	} else if (kind === 'participants') {
		const [ev] = await q<{ id: number }>('select id from events where slug=$1', [params.slug]);
		if (!ev) error(404, 'Event not found');
		const ps = await q(
			`select p.bib, p.name, c.name as category, p.gender, p.age, p.tag from participants p left join categories c on c.id=p.category_id
			 where p.event_id=$1 order by c.name nulls last, nullif(regexp_replace(p.bib, '\\D', '', 'g'), '')::numeric nulls last, p.bib`,
			[ev.id]
		);
		rows = [['bib', 'name', 'category', 'gender', 'age', 'tag'], ...ps.map((p) => [p.bib, p.name, p.category, p.gender, p.age, p.tag])];
		name = 'participants';
	} else if (kind === 'winners') {
		const res = await loadResults(params.slug, mode, { includeHiddenAwards: true });
		if (!res) error(404, 'Event not found');
		rows = [['category', 'award', 'place', 'bib', 'name', 'time', 'time_ms', 'gun_start_iso']];
		for (const c of res.categories) for (const a of c.awards) for (const w of a.winners) rows.push([c.name, a.name, w.place, w.bib, w.name, fmt(w.time), w.time, mode === 'gun' && c.gunMs ? new Date(c.gunMs).toISOString() : '']);
		name = `winners-${mode === 'gun' ? 'gun-time' : 'own-start'}`;
	} else {
		const res = await loadResults(params.slug, mode, { includeHiddenAwards: true });
		if (!res) error(404, 'Event not found');
		const [ev] = await q<{ award_places: number; age_brackets: string; award_exclusive: boolean; award_config: unknown }>(
			'select award_places, age_brackets, award_exclusive, award_config from events where slug=$1',
			[params.slug]
		);
		const defaults = { places: ev?.award_places ?? 3, brackets: ev?.age_brackets ?? '', exclusive: ev?.award_exclusive ?? false };
		const { cfg } = parseConfig(ev?.award_config);
		const splitCols: string[] = [];
		for (const c of res.categories) for (const r of c.rows) for (const s of r.splits) if (!splitCols.includes(s.station)) splitCols.push(s.station);
		rows = [['category', 'rank', 'bib', 'name', 'gender', 'age', 'gender_rank', 'age_group', 'age_group_rank', 'time', 'time_ms', 'start_iso', 'start_basis', 'finish_time_iso', 'penalty_min', 'wait_min', ...splitCols.flatMap((s) => [`split_${s}`, `at_cp_${s}`])]];
		for (const c of res.categories) {
			// rank within the runner's own gender and age group (rows are already in finishing order); brackets are this category's own
			const brackets = resolveOptions(defaults, cfg, c.id).groups;
			const rankIn = (r: Row, same: (o: Row) => boolean) => c.rows.filter(same).indexOf(r) + 1;
			for (const r of c.rows) {
				const b = r.age === null ? undefined : brackets.find((x) => r.age! >= x.min && r.age! <= x.max);
				rows.push([
					c.name, r.rank, r.bib, r.name, genderLabel(r.gender), r.age,
					r.gender ? rankIn(r, (o) => o.gender === r.gender) : '',
					b?.label ?? '',
					b ? rankIn(r, (o) => o.gender === r.gender && o.age !== null && o.age >= b.min && o.age <= b.max) : '',
					fmt(r.time!), r.time,
						new Date(r.finishAt! - (r.time! - (r.penalty ?? 0) + (r.wait ?? 0))).toISOString(), // the start this runner's time was measured from (time includes the penalty and the wait)
						mode === 'own' ? 'own start read' : c.gunManual ? 'gun (Start pressed on live board)' : 'gun (first Start read)',
						new Date(r.finishAt!).toISOString(),
						r.penalty ? Math.round((r.penalty / 60000) * 100) / 100 : '',
						r.wait ? Math.round((r.wait / 60000) * 100) / 100 : '',
					// at_cp: from the marshal's IN tap to the OUT tap at that checkpoint
					...splitCols.flatMap((s) => { const x = r.splits.find((p) => p.station === s); return [x ? fmt(x.elapsed) : '', x?.dwell !== undefined ? fmt(x.dwell) : '']; })
				]);
			}
		}
		name = `results-${mode === 'gun' ? 'gun-time' : 'own-start'}`;
	}

	return new Response(toCsv(rows), {
		headers: {
			'content-type': 'text/csv; charset=utf-8',
			'content-disposition': `attachment; filename="${params.slug}-${name}.csv"`,
			'cache-control': 'no-store'
		}
	});
};
