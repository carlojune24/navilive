import { describe, expect, it } from 'vitest';
import { buildAwards, categoryLabel, divisionOf, teamAge, teamGender, type Row } from './results';
import { DEFAULT_BRACKETS, DEFAULT_CONFIG, parseBrackets, parseConfig, resolveOptions, type AwardConfig, type CategoryOptions } from './awardcfg';

const mk = (bib: string, time: number, gender: string, age: number | null, extra: Record<string, string> = {}): Row => ({
	rank: null,
	bib,
	name: 'N' + bib,
	time,
	finishAt: time,
	splits: [],
	gender,
	age,
	extra,
	photo: null
});
// already ranked by time: 1 (M25), 2 (F25), 3 (M35), 4 (F35), 5 (M35), 6 (F28)
const field = [mk('1', 100, 'M', 25), mk('2', 110, 'F', 25), mk('3', 120, 'M', 35), mk('4', 130, 'F', 35), mk('5', 140, 'M', 35), mk('6', 150, 'F', 28)];
const bibs = (a: ReturnType<typeof buildAwards>, key: string) => a.find((x) => x.key === key)?.winners.map((w) => w.bib);
const def = { places: 3, brackets: '18-29,30-39', exclusive: false };
// the engine still supports an Overall podium and non-exclusive awards; events always get the fixed rule from resolveOptions (tested below)
const opts = (cfg: Partial<AwardConfig> = {}, d = def): CategoryOptions => {
	const c = { ...DEFAULT_CONFIG, ...cfg };
	return { ...resolveOptions(d, c, 7), overall: c.categories['7']?.overall ?? true, exclusive: d.exclusive };
};
const withCat = (c: AwardConfig['categories'][string]): AwardConfig => ({ ...DEFAULT_CONFIG, categories: { '7': c } });

describe('parseBrackets', () => {
	it('parses ranges and open-ended, rejects junk', () => {
		expect(parseBrackets('18-29, 30-39, 60+')!.map((b) => [b.label, b.min, b.max])).toEqual([['18-29', 18, 29], ['30-39', 30, 39], ['60 & above', 60, 200]]);
		expect(parseBrackets('abc')).toBeNull();
		expect(parseBrackets('40-30')).toBeNull();
		expect(parseBrackets('')).toEqual([]);
	});
	it('accepts "and below" / "and above" in several spellings, named "19 & below" / "60 & above"', () => {
		for (const t of ['-19', '19-', '19 below', '19 & below', '19 and below', '19 under', '0-19'])
			expect(parseBrackets(t)!.map((b) => [b.label, b.min, b.max]), t).toEqual([['19 & below', 0, 19]]);
		for (const t of ['60+', '60 above', '60 & above', '60 And Above', '60 over'])
			expect(parseBrackets(t)!.map((b) => [b.label, b.min, b.max]), t).toEqual([['60 & above', 60, 200]]);
		expect(parseBrackets('19 below, 20-29, 60+')!.map((b) => b.label)).toEqual(['19 & below', '20-29', '60 & above']);
		expect(parseBrackets('19 sideways')).toBeNull();
	});
	it('names age groups the same way when typed per category (From 0 / no To)', () => {
		const cfg = withCat({ brackets: [{ min: 0, max: 19, men: true, women: true }, { min: 50, max: null, men: true, women: true }] });
		expect(resolveOptions(def, cfg, 7).groups.map((g) => g.label)).toEqual(['19 & below', '50 & above']);
	});
});

describe('standard awards (nothing configured = today)', () => {
	it('ranks overall, gender and age groups within the category', () => {
		const a = buildAwards(field, opts());
		expect(bibs(a, 'overall')).toEqual(['1', '2', '3']);
		expect(bibs(a, 'M')).toEqual(['1', '3', '5']);
		expect(bibs(a, 'F')).toEqual(['2', '4', '6']);
		expect(bibs(a, 'M:30-39')).toEqual(['3', '5']);
		expect(bibs(a, 'F:18-29')).toEqual(['2', '6']);
	});
	it('a single-gender category has no separate gender award, unless asked for', () => {
		const women = [mk('1', 100, 'F', 25), mk('2', 110, 'F', 26)];
		expect(buildAwards(women, opts()).map((x) => x.name)).toEqual(['Overall', 'Women 18-29']);
		expect(buildAwards(women, opts({ showSingleGender: true })).map((x) => x.name)).toEqual(['Overall', 'Women Overall', 'Women 18-29']);
	});
	it('no gender data: age groups are plain brackets; a runner without age gets no age award', () => {
		expect(buildAwards([mk('1', 100, '', 25), mk('2', 110, '', null)], opts()).map((x) => x.name)).toEqual(['Overall', '18-29']);
	});
	it('exclusive: Overall, Men and Women winners are skipped in age groups', () => {
		const a = buildAwards(field, opts({}, { ...def, places: 1, exclusive: true }));
		expect([bibs(a, 'overall'), bibs(a, 'M'), bibs(a, 'F')]).toEqual([['1'], ['3'], ['2']]);
		expect(bibs(a, 'M:18-29')).toBeUndefined();
		expect(bibs(a, 'M:30-39')).toEqual(['5']);
		expect(bibs(a, 'F:30-39')).toEqual(['4']);
		expect(bibs(a, 'F:18-29')).toEqual(['6']);
	});
	it('exclusive: overall winners are skipped in Men/Women; all of those winners are skipped in youngest and custom', () => {
		const ex = { ...def, exclusive: true };
		const a = buildAwards(field, opts({ customs: [{ id: 'c', name: 'Club', gender: '', ageMin: null, ageMax: null, field: '', value: '', places: 2, categoryIds: [] }] }, ex));
		expect(bibs(a, 'overall')).toEqual(['1', '2', '3']);
		expect(bibs(a, 'M')).toEqual(['5']);
		expect(bibs(a, 'F')).toEqual(['4', '6']);
		expect(bibs(a, 'custom:c')).toBeUndefined(); // every finisher already won Overall, Men or Women
		expect(bibs(buildAwards(field, opts(withCat({ youngest: true, places: 1 }), ex)), 'youngest')).toEqual(['6']); // 1, 2 (25) won Overall/Women
	});
	it('exclusive with no Overall: Men/Women overall winners are skipped in age groups', () => {
		const a = buildAwards(field, opts(withCat({ overall: false, places: 1 }), { ...def, exclusive: true }));
		expect(a.map((x) => x.key)).toEqual(['M', 'F', 'F:18-29', 'M:30-39', 'F:30-39']); // 1 won Men, nobody left in Men 18-29
		expect(bibs(a, 'M')).toEqual(['1']);
		expect(bibs(a, 'F')).toEqual(['2']);
		expect(bibs(a, 'F:18-29')).toEqual(['6']); // 2 won Women
		expect(bibs(a, 'M:30-39')).toEqual(['3']);
	});
	it('no Overall: a single-gender category still gets its Women award', () => {
		const women = [mk('1', 100, 'F', 25), mk('2', 110, 'F', 26)];
		expect(buildAwards(women, opts(withCat({ overall: false }))).map((x) => x.name)).toEqual(['Women Overall', 'Women 18-29']);
	});
	it('fewer finishers than places gives fewer winners; none gives no awards', () => {
		expect(bibs(buildAwards([mk('1', 100, 'M', 25)], opts()), 'overall')).toEqual(['1']);
		expect(buildAwards([], opts())).toEqual([]);
	});
});

describe('per-category choices', () => {
	it('unticked awards disappear', () => {
		const a = buildAwards(field, opts({ categories: withCat({ overall: false, women: false }).categories }));
		expect(a.some((x) => x.key === 'overall' || x.key === 'F')).toBe(false);
		expect(bibs(a, 'M')).toEqual(['1', '3', '5']);
	});
	it('places can differ per category', () => {
		expect(bibs(buildAwards(field, opts({ categories: withCat({ places: 5 }).categories })), 'overall')).toEqual(['1', '2', '3', '4', '5']);
	});
	it('age groups off removes them all; own brackets replace the defaults', () => {
		expect(buildAwards(field, opts({ categories: withCat({ ageGroups: false }).categories })).map((x) => x.key)).toEqual(['overall', 'M', 'F']);
		const a = buildAwards(field, opts({ categories: withCat({ brackets: [{ min: 30, max: null, men: true, women: false }] }).categories }));
		expect(a.map((x) => x.name)).toEqual(['Overall', 'Men Overall', 'Women Overall', 'Men 30 & above']);
		expect(bibs(a, 'M:30 & above')).toEqual(['3', '5']);
	});
	it('a bracket can award everyone regardless of gender', () => {
		const a = buildAwards(field, opts({ categories: withCat({ brackets: [{ min: 30, max: null, men: false, women: false, all: true }] }).categories }));
		expect(bibs(a, 'A:30 & above')).toEqual(['3', '4', '5']);
	});
});

describe('special and custom awards', () => {
	it('youngest and oldest finisher, ties go to the faster runner', () => {
		const a = buildAwards(field, opts({ categories: withCat({ youngest: true, oldest: true }).categories }));
		expect(a.find((x) => x.key === 'youngest')!.winners[0]).toMatchObject({ bib: '1', detail: 'age 25' });
		expect(a.find((x) => x.key === 'oldest')!.winners[0]).toMatchObject({ bib: '3', detail: 'age 35' });
	});
	it('custom award filters on gender, age and an extra field, with its own places', () => {
		const rows = [mk('1', 100, 'M', 25, { team: 'Runners Club' }), mk('2', 110, 'F', 30, { team: 'runners club' }), mk('3', 120, 'F', 40, { team: 'Other' }), mk('4', 130, 'F', 33, { team: 'Runners Club' })];
		const customs = [
			{ id: 'club', name: 'Best club runner', gender: '' as const, ageMin: null, ageMax: null, field: 'team', value: 'Runners Club', places: 2, categoryIds: [] },
			{ id: 'w30', name: 'Women 30-39 club', gender: 'F' as const, ageMin: 30, ageMax: 39, field: 'team', value: 'runners club', places: 3, categoryIds: [7] },
			{ id: 'other', name: 'Not here', gender: '' as const, ageMin: null, ageMax: null, field: '', value: '', places: 1, categoryIds: [99] }
		];
		const a = buildAwards(rows, opts({ customs }));
		expect(bibs(a, 'custom:club')).toEqual(['1', '2']);
		expect(bibs(a, 'custom:w30')).toEqual(['2', '4']);
		expect(a.some((x) => x.key === 'custom:other')).toBe(false); // scoped to another category
	});
	it('a custom award nobody qualifies for is not shown', () => {
		const customs = [{ id: 'x', name: 'Seniors', gender: '' as const, ageMin: 60, ageMax: null, field: '', value: '', places: 1, categoryIds: [] }];
		expect(buildAwards(field, opts({ customs })).some((x) => x.key === 'custom:x')).toBe(false);
	});
});

describe('parseConfig', () => {
	it('accepts a good config and sorts brackets', () => {
		const { cfg, errors } = parseConfig({ reveal: false, categories: { '7': { places: '5', brackets: [{ min: 30, max: null }, { min: 18, max: 29, women: false }] } }, customs: [{ name: 'Club', field: 'team', value: 'X', places: 2 }] });
		expect(errors).toEqual([]);
		expect(cfg.reveal).toBe(false);
		expect(cfg.categories['7'].places).toBe(5);
		expect(cfg.categories['7'].brackets!.map((b) => b.min)).toEqual([18, 30]);
		expect(cfg.categories['7'].brackets![0].women).toBe(false);
		expect(cfg.customs[0]).toMatchObject({ name: 'Club', field: 'team', value: 'X', places: 2, gender: '', categoryIds: [] });
	});
	it('reports bad values instead of storing them', () => {
		expect(parseConfig({ categories: { '7': { places: 99 } } }).errors).toHaveLength(1);
		expect(parseConfig({ categories: { '7': { brackets: [{ min: 40, max: 30 }] } } }).errors[0]).toMatch(/ends before/);
		expect(parseConfig({ customs: [{ name: '', places: 1 }] }).errors[0]).toMatch(/name/);
		expect(parseConfig({ customs: [{ name: 'A', field: 'team', value: '' }] }).errors[0]).toMatch(/pick a value/);
		expect(parseConfig({ customs: [{ name: 'A', ageMin: 50, ageMax: 40 }] }).errors[0]).toMatch(/below/);
	});
	it('garbage in gives the defaults', () => {
		expect(parseConfig(null).cfg).toMatchObject({ reveal: true, showSingleGender: false, categories: {}, customs: [] });
		expect(parseConfig('nope').errors).toEqual([]);
	});
});

describe('resolveOptions', () => {
	it('never an Overall podium; the tick box decides if Men/Women/Mixed Overall winners can also win age groups', () => {
		const cfg = withCat({ overall: true, places: 1 });
		const on = buildAwards(field, resolveOptions({ ...def, exclusive: true }, cfg, 7));
		expect(on.map((x) => x.key)).not.toContain('overall');
		expect(bibs(on, 'M')).toEqual(['1']);
		expect(bibs(on, 'F')).toEqual(['2']);
		expect(bibs(on, 'F:18-29')).toEqual(['6']); // 2 won Women Overall
		expect(bibs(on, 'M:18-29')).toBeUndefined(); // 1 won Men Overall and was the only man 18-29
		const off = buildAwards(field, resolveOptions({ ...def, exclusive: false }, cfg, 7));
		expect(off.map((x) => x.key)).not.toContain('overall');
		expect(bibs(off, 'F:18-29')).toEqual(['2']);
		expect(bibs(off, 'M:18-29')).toEqual(['1']);
	});
	it('uses the event defaults when a category has no settings', () => {
		const o = resolveOptions({ places: 4, brackets: DEFAULT_BRACKETS, exclusive: true }, DEFAULT_CONFIG, 1);
		expect(o).toMatchObject({ places: 4, overall: false, men: true, women: true, exclusive: true, youngest: false });
		expect(o.groups.map((g) => g.label)).toEqual(['18-29', '30-39', '40-49', '50-59', '60 & above']);
	});
});

describe('mixed teams', () => {
	it('a team with both men and women is mixed; one gender or none keeps the usual rule', () => {
		const m = (g: string) => ({ id: 1, name: 'x', gender: g });
		expect(teamGender({ gender: '', members: [m('M'), m('F')] })).toBe('X');
		expect(teamGender({ gender: 'M', members: [m('M'), m('F')] })).toBe('X');
		expect(teamGender({ gender: '', members: [m('F'), m('F')] })).toBe('F');
		expect(teamGender({ gender: 'M', members: [m('F'), m('F')] })).toBe('F'); // members win over a wrong team row
		expect(teamGender({ gender: 'M', members: [m(''), m('')] })).toBe('M');
		expect(teamGender({ gender: 'F' })).toBe('F');
	});
	it('a Mixed award ranks the mixed teams, next to Men and Women; it can be turned off', () => {
		const teams = [mk('D1', 100, 'X', null), mk('D2', 110, 'M', null), mk('D3', 120, 'X', null), mk('D4', 130, 'F', null)];
		const a = buildAwards(teams, opts());
		expect(bibs(a, 'X')).toEqual(['D1', 'D3']);
		expect(a.find((x) => x.key === 'X')?.name).toBe('Mixed Overall');
		expect(bibs(a, 'M')).toEqual(['D2']);
		expect(bibs(buildAwards(teams, opts(withCat({ mixed: false }))), 'X')).toBeUndefined();
	});
	it('each age group has a Mixed award too, on unless the bracket turns it off', () => {
		const teams = [mk('D1', 100, 'X', 31), mk('D2', 110, 'M', 32), mk('D3', 120, 'X', 35), mk('D4', 130, 'X', 22)];
		const own = (mixed?: boolean) => opts(withCat({ brackets: [{ min: 30, max: 39, men: true, women: true, ...(mixed === undefined ? {} : { mixed }) }] }));
		const a = buildAwards(teams, own());
		expect(bibs(a, 'X:30-39')).toEqual(['D1', 'D3']);
		expect(a.find((x) => x.key === 'X:30-39')?.name).toBe('Mixed 30-39');
		expect(bibs(buildAwards(teams, own(false)), 'X:30-39')).toBeUndefined();
	});
});

describe('team division', () => {
	const m = (g: string) => ({ id: 1, name: 'x', gender: g });
	it('Men, Women or Mix for a team; nothing for a solo runner', () => {
		expect(divisionOf({ gender: '', members: [m('M'), m('F')] })).toBe('Mix');
		expect(divisionOf({ gender: '', members: [m('M'), m('M')] })).toBe('Men');
		expect(divisionOf({ gender: '', members: [m('F'), m('F')] })).toBe('Women');
		expect(divisionOf({ gender: '', members: [m(''), m('')] })).toBeUndefined();
		expect(divisionOf({ gender: 'M' })).toBeUndefined();
	});
	it('labels the category', () => {
		expect(categoryLabel('DUO', 'Mix')).toBe('DUO - Mix');
		expect(categoryLabel('SOLO', undefined)).toBe('SOLO');
	});
});

describe('team age', () => {
	const m = (age: number | null) => ({ id: 1, name: 'x', age });
	it('is the average of the members, rounded down to whole years', () => {
		expect(teamAge({ age: null, members: [m(25), m(34)] })).toBe(29); // 29.5 -> 29, so the 20-29 bracket
		expect(teamAge({ age: null, members: [m(30), m(31), m(40), m(45)] })).toBe(36);
	});
	it('a missing member age falls back to the age on the team row; a solo runner keeps theirs', () => {
		expect(teamAge({ age: 33, members: [m(25), m(null)] })).toBe(33);
		expect(teamAge({ age: null, members: [m(25), m(null)] })).toBeNull();
		expect(teamAge({ age: 41 })).toBe(41);
	});
});
