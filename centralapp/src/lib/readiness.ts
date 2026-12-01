// The admin's race-day check: what is not ready before the gun. Pure, so it is unit-tested.
import { bestLink, clockWarning, linkState } from './heartbeat';

export type Check = { level: 'ok' | 'warn' | 'fail'; text: string; tab: string };
type Laptop = { laptop_name: string; last_seen_ms: number; clock_skew_ms: number | null; payload?: { stations?: { name: string }[]; pending?: number; lastError?: string } };
export type ReadyInput = {
	published: boolean;
	stations: { name: string; kind: string }[];
	laptops: Laptop[];
	categories: { name: string; gun_ms: number | string | null; release: string; n: number }[];
	participants: { bib: string; tag: string | null; category_id: number | null }[];
	readsTotal: number;
	firstReadMs: number | null; // the oldest read stored
};

const SHOWS: Record<string, string> = { hidden: 'nothing (hidden)', checkpoints: 'checkpoints only, finishes held back', released: 'everything (released)' };
const STALE_MS = 12 * 3600_000;
const list = (xs: string[], max = 8) => xs.slice(0, max).join(', ') + (xs.length > max ? ` and ${xs.length - max} more` : '');

export function readiness(d: ReadyInput, now: number): Check[] {
	const out: Check[] = [];
	const add = (level: Check['level'], text: string, tab: string) => out.push({ level, text, tab });

	if (!d.stations.some((s) => s.kind === 'start')) add('fail', 'There is no start station.', 'stations');
	if (!d.stations.some((s) => s.kind === 'finish')) add('fail', 'There is no finish station.', 'stations');
	if (!d.published) add('fail', 'The event is a draft: the public live board is hidden. Publish it on the events list.', 'connect');

	const off = d.stations.filter(
		(s) => bestLink(d.laptops.filter((l) => l.payload?.stations?.some((x) => x.name.toLowerCase() === s.name.toLowerCase())).map((l) => linkState(l.last_seen_ms, now))) !== 'online'
	);
	if (off.length) add('warn', `No station laptop online for ${list(off.map((s) => s.name))}. Fine if marshals tag there with their phones.`, 'connect');
	for (const l of d.laptops) {
		if (clockWarning(l.clock_skew_ms)) add('fail', `${l.laptop_name}: clock is off by ${(Math.abs(Number(l.clock_skew_ms)) / 1000).toFixed(1)} s. Set the laptop's clock to automatic.`, 'connect');
		if (l.payload?.pending) add('warn', `${l.laptop_name}: ${l.payload.pending} reads not yet sent to this app.`, 'connect');
		if (l.payload?.lastError) add('warn', `${l.laptop_name}: ${l.payload.lastError}`, 'connect');
	}

	// a race lasts hours, not days: reads older than that are left over from testing
	if (d.firstReadMs !== null && now - d.firstReadMs > STALE_MS) add('warn', `Some of the ${d.readsTotal} stored reads are more than 12 hours old. If they are test reads, clear them before the race.`, 'reads');

	const noCat = d.participants.filter((p) => p.category_id === null);
	if (noCat.length) add('warn', `${noCat.length} participant${noCat.length === 1 ? ' has' : 's have'} no category, so they get no result: ${list(noCat.map((p) => p.bib))}.`, 'participants');
	const noTag = d.participants.filter((p) => !p.tag);
	if (noTag.length) add('warn', `${noTag.length} participant${noTag.length === 1 ? ' has' : 's have'} no tag and can only be tagged by hand: ${list(noTag.map((p) => p.bib))}.`, 'participants');
	const empty = d.categories.filter((c) => c.n === 0);
	if (empty.length) add('warn', `No participants in ${list(empty.map((c) => c.name))}.`, 'categories');
	if (!d.participants.length) add('fail', 'There are no participants yet.', 'participants');

	for (const c of d.categories) add('ok', `${c.name}: the public board shows ${SHOWS[c.release] ?? c.release}.`, 'progress');
	return out;
}
