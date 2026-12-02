import { describe, expect, it } from 'vitest';
import { cleanTag, parseBibs, parseCsv, parseSchedule, parseTeamCsv, isTeamCsv, sheetToText } from './import';

describe('sheetToText', () => {
	it('turns xlsx cells into tab text the schedule parser reads (numbers, dates and blanks)', () => {
		const t = sheetToText([['Grit Rush'], [], ['Wave', 'Start Time', 'Race Number'], [23, new Date(0), 'D322'], [null, null, null]]);
		expect(parseSchedule(t)).toEqual({ rows: [{ heat: 23, bib: 'D322' }], errors: [] });
	});
});

describe('parseSchedule', () => {
	it('skips a title row, finds Heat + Race Number, ignores the rest (tab or comma)', () => {
		const r = parseSchedule('Grit Rush - DUO Start Schedule\n\nHeat\tStart Time\tRace Number\tTeam Name\n1\t10:00 AM\tD115\t50 Shades\n2\t10:10 AM\tD233\tTGM');
		expect(r.rows).toEqual([{ heat: 1, bib: 'D115' }, { heat: 2, bib: 'D233' }]);
		expect(parseSchedule('heat,bib\n3,A1').rows).toEqual([{ heat: 3, bib: 'A1' }]);
	});
	it('reports a missing header and bad rows', () => {
		expect(parseSchedule('a,b\n1,2').errors).toHaveLength(1);
		const r = parseSchedule('Heat,Race Number\nx,D1\n1,');
		expect(r.rows).toEqual([]);
		expect(r.errors).toHaveLength(1); // "1," is an empty slot, skipped quietly
	});
	it('accepts a Wave header and skips empty slots and comma-only padding rows', () => {
		const r = parseSchedule('Wave,Start Time,Race Number,Team\n23,2:00 PM,D322,One More\n23,2:00 PM,,\n,,,\n,,,');
		expect(r).toEqual({ rows: [{ heat: 23, bib: 'D322' }], errors: [] });
	});
});

describe('parseBibs', () => {
	it('expands ranges, keeps literals and leading zeros', () => {
		expect(parseBibs('101-103, 205\nA7\n001-002').bibs).toEqual(['101', '102', '103', '205', 'A7', '001', '002']);
	});
	it('rejects reversed and oversized ranges', () => {
		expect(parseBibs('5-1').errors).toHaveLength(1);
		expect(parseBibs('1-999999').errors).toHaveLength(1);
	});
});

describe('parseCsv', () => {
	it('reads full detail, gender and age as fields, and keeps other columns as extra', () => {
		const r = parseCsv('bib,name,category,tag,gender,age,team\n101,"Doe, Jane",10K,0000000001,Female,34,Runners');
		expect(r.rows[0]).toMatchObject({ bib: '101', name: 'Doe, Jane', category: '10K', tag: '0000000001', gender: 'F', age: 34, extra: { team: 'Runners' } });
	});
	it('accepts "sex" as the gender header and M/male/men variants', () => {
		const r = parseCsv('bib,sex\n1,m\n2,MALE\n3,Women\n4,x');
		expect(r.rows.map((x) => x.gender)).toEqual(['M', 'M', 'F', '']);
		expect(r.errors).toHaveLength(1); // "x" is reported, row still imported
	});
	it('reports an unreadable age but still imports the row', () => {
		const r = parseCsv('bib,age\n1,abc\n2,0\n3,200\n4, 45 ');
		expect(r.rows.map((x) => x.age)).toEqual([null, null, null, 45]);
		expect(r.errors).toHaveLength(3);
	});
	it('reports missing bib header, empty and duplicate bibs', () => {
		expect(parseCsv('name\nx').errors[0]).toMatch(/bib/);
		const r = parseCsv('bib,name\n1,a\n,b\n1,c');
		expect(r.errors).toHaveLength(2);
		// a shared bib is kept (second becomes 1-2) and both are flagged
		expect(r.rows.map((x) => [x.bib, x.extra['bib flag']])).toEqual([['1', 'shared bib 1, change it'], ['1-2', 'shared bib 1, change it']]);
	});
	it('handles semicolon delimiter', () => {
		expect(parseCsv('bib;name\n7;Al').rows[0].name).toBe('Al');
	});
});

import { toCsv } from './csv';
describe('toCsv', () => {
	it('quotes, escapes and defuses formulas', () => {
		expect(toCsv([['a,b', 'say "hi"', '=SUM(1)', 5, null]])).toBe('﻿"a,b","say ""hi""",\'=SUM(1),5,\r\n');
	});
});

describe('parseTeamCsv (client relay/duo listing)', () => {
	const csv = `Bib,First Name,Last Name,Team Name,Email,Phone,DOB,Gender,Category
,Eric,Zamora,CROSSFIT CRANIUM,e@x.com,917,1984-03-21,male,RELAY
,Cris,Jay A. Gonzales,crossfit cranium,c@x.com,917,1990-01-01,male,RELAY
,Jayvee,Uy,Davao Durian Strong,t@x.com,917,1985-05-08,male,DUO
,Kevin,Tan,Davao Durian Strong,k@x.com,917,1986-05-08,male,DUO`;
	it('lets the members of one team share a tag, but not two teams', () => {
		const head = 'Bib,Team Name,First Name,Last Name,Role,Tag\n';
		const shared = parseTeamCsv(head + 'D1,A,Kai,Ong,Captain,T1\nD1,A,Lea,Ong,Teammate,T1\n');
		expect(shared.errors).toEqual([]);
		expect(shared.teams[0].members.map((m) => m.tag)).toEqual(['T1', 'T1']);
		const stolen = parseTeamCsv(head + 'D1,A,Kai,Ong,Captain,T1\nD2,B,Max,Li,Captain,t1\n');
		expect(stolen.errors).toEqual(['Line 3: tag t1 is used by another team']);
	});
	it('detects the client file and groups runners by category + team name', () => {
		expect(isTeamCsv(csv)).toBe(true);
		expect(isTeamCsv('bib,name\n1,x')).toBe(false);
		const { teams, errors } = parseTeamCsv(csv, new Date('2026-11-01'));
		expect(errors).toEqual([]);
		expect(teams.map((t) => [t.team, t.category, t.members.map((m) => m.name)])).toEqual([
			['CROSSFIT CRANIUM', 'RELAY', ['Eric Zamora', 'Cris Jay A. Gonzales']],
			['Davao Durian Strong', 'DUO', ['Jayvee Uy', 'Kevin Tan']]
		]);
		expect(teams[0].members[0]).toMatchObject({ gender: 'M', age: 42, extra: { email: 'e@x.com', phone: '917' } });
	});
	it('reads the SOLO / DUO sheets: solo stays solo, duo groups by bib, age from Age or DOB', () => {
		const solo = 'Bib,First Name,Last Name,Role,DOB,Age,Gender,Team Name,Age Group\nS177,Zeny,fe Sopoco,Solo,1996-10-28,30,female,Garage Training,30-34\nS181,Kyrr,Justino Zerrudo,Solo,2000-03-05,,male,,25-29';
		expect(isTeamCsv(solo)).toBe(false);
		const s = parseCsv(solo, new Date('2026-11-01'));
		expect(s.errors).toEqual([]);
		expect(s.rows[0]).toMatchObject({ bib: 'S177', name: 'Zeny fe Sopoco', gender: 'F', age: 30, extra: { 'team name': 'Garage Training', 'age group': '30-34' } });
		expect(s.rows[1].age).toBe(26);
		const duo = 'Bib,First Name,Last Name,Role,DOB,Age,Gender,Team Name\nD136,Gelo,Cagape,Captain,1997-08-28,29,male,\nD136,Jose,Carlo Cagape,Teammate,1992-06-20,34,male,\nD184,Ryan,Bonete,Captain,1989-04-11,37,male,TEAM ULTRA\nD184,Aljon,Mar Omandac,Teammate,1989-04-11,,male,TEAM ULTRA';
		expect(isTeamCsv(duo)).toBe(true);
		const d = parseTeamCsv(duo, new Date('2026-11-01'));
		expect(d.errors).toEqual([]);
		expect(d.teams.map((t) => [t.bib, t.team, t.members.map((m) => [m.name, m.age])])).toEqual([
			['D136', 'D136', [['Gelo Cagape', 29], ['Jose Carlo Cagape', 34]]],
			['D184', 'TEAM ULTRA', [['Ryan Bonete', 37], ['Aljon Mar Omandac', 37]]]
		]);
	});
	it('rejects duplicate runners; a team may wear one shared tag', () => {
		const r = parseTeamCsv('Team Name,First Name,Tag\nA,x,T1\nA,y,t1\nA,x,');
		expect(r.errors).toEqual(['Line 4: x is listed twice in A']);
		expect(r.teams[0].members.map((m) => m.name)).toEqual(['x', 'y']);
	});
});

describe('cleanTag', () => {
	it('drops the Excel =" wrapper but keeps leading zeros', () => {
		expect(cleanTag('="000000000000000000000001"')).toBe('000000000000000000000001');
		expect(cleanTag('=000000000000000000000001')).toBe('000000000000000000000001');
		expect(cleanTag('E200 3412')).toBe('E200 3412');
	});
});

describe('normGender words', () => {
	it('accepts plurals and common local words', async () => {
		const { normGender } = await import('./import');
		expect(['Female', 'Ladies', 'lady', "Women's", 'W', 'F'].map(normGender)).toEqual(['F', 'F', 'F', 'F', 'F', 'F']);
		expect(['Male', 'Males', "Men's", 'M', 'gents'].map(normGender)).toEqual(['M', 'M', 'M', 'M', 'M']);
		expect(['', 'x', 'mixed'].map(normGender)).toEqual(['', '', '']);
	});
});
