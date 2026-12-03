// A marshal phone's own copy of its taps, kept in IndexedDB: each tap is one small record instead of the
// whole list re-written to localStorage, and there is no 5 MB ceiling. The page still keeps queue / mine in
// memory for the UI; this is where they survive a reload. The server dedupes resends, so nothing here
// has to be exact-once. The export/import at the bottom is a by-hand copy for when sync is not working.

export type Queued = {
	bib: string;
	tag: string;
	read_at_ms: number;
	station: string;
	voided: boolean;
	by?: string;
	out?: boolean;
	wait?: boolean;
	q?: number; // this phone's send order; the record's key in IndexedDB
	dev?: string; // device id of an imported tap, so a resend dedupes against the phone that made it
};
export type Board = { board: unknown; offset?: number };

type Store = 'queue' | 'mine' | 'kv';
type Op = [Store, string, unknown?]; // no value = delete

let lastQ = 0;
/** Ever-increasing send order: the time, nudged up when two taps share a millisecond. */
export const nextQ = () => (lastQ = Math.max(lastQ + 1, Date.now()));

const key = (slug: string, k: string | number) => `${slug}|${k}`;
let db: Promise<IDBDatabase> | null = null;
const open = () =>
	(db ??= new Promise<IDBDatabase>((res, rej) => {
		const r = indexedDB.open('nv-marshal', 1);
		r.onupgradeneeded = () => (['queue', 'mine', 'kv'] as const).forEach((s) => r.result.createObjectStore(s));
		r.onsuccess = () => res(r.result);
		r.onerror = () => rej(r.error);
	}).catch((e) => ((db = null), Promise.reject(e))));

/** All the ops in one transaction; false when the phone would not take them (storage full, no IndexedDB). strict: only
 *  resolves once the browser has flushed to disk, so a tap that was confirmed survives the phone being killed right after. */
async function write(ops: Op[], strict = false) {
	if (!ops.length) return true;
	try {
		const t = (await open()).transaction([...new Set(ops.map((o) => o[0]))], 'readwrite', { durability: strict ? 'strict' : 'default' });
		for (const [s, k, v] of ops) v === undefined ? t.objectStore(s).delete(k) : t.objectStore(s).put(v, k);
		await new Promise<void>((res, rej) => ((t.oncomplete = () => res()), (t.onerror = t.onabort = () => rej(t.error))));
		return true;
	} catch {
		return false;
	}
}

const req = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error))));
async function readAll(store: Store, slug: string) {
	const s = (await open()).transaction(store).objectStore(store);
	const range = IDBKeyRange.bound(key(slug, ''), key(slug, '￿'));
	const [keys, vals] = await Promise.all([req(s.getAllKeys(range)), req(s.getAll(range))]);
	return keys.map((k, i) => [String(k).slice(slug.length + 1), vals[i]] as const);
}

export const saveTap = (slug: string, t: Queued, mineKey: string) => write([['queue', key(slug, t.q ?? 0), t], ['mine', key(slug, mineKey), t]], true);
export const saveMine = (slug: string, mineKey: string, t: Queued) => write([['mine', key(slug, mineKey), t]], true);
export const dropQueue = (slug: string, sent: Queued[]) => write(sent.map((t): Op => ['queue', key(slug, t.q ?? 0)]));
export const saveBoard = (slug: string, v: Board) => write([['kv', key(slug, 'board'), v]]);
/** An import: the new taps, queued to send and remembered as this phone's own. */
export const saveMany = (slug: string, queued: Queued[], mine: Record<string, Queued>) =>
	write([...queued.map((t): Op => ['queue', key(slug, t.q ?? 0), t]), ...Object.entries(mine).map(([k, t]): Op => ['mine', key(slug, k), t])], true);

// what the phone kept in localStorage before IndexedDB; moved over once, and only removed after the move worked
const legacy = (k: string) => {
	try {
		const v = localStorage.getItem(k);
		return v === null ? null : JSON.parse(v);
	} catch {
		return null;
	}
};
const legacyKeys = (slug: string) => [`nv.m.q.${slug}`, `nv.m.mine.${slug}`, `nv.m.board.${slug}`];

async function migrate(slug: string) {
	const [kq, km, kb] = legacyKeys(slug);
	const q = legacy(kq), m = legacy(km), b = legacy(kb);
	const ops: Op[] = [];
	for (const r of Array.isArray(q) ? q : []) {
		const t = { ...r, q: nextQ() };
		ops.push(['queue', key(slug, t.q), t]);
	}
	for (const [k, v] of Object.entries(m && typeof m === 'object' ? m : {})) ops.push(['mine', key(slug, k), v]);
	if (b?.board) ops.push(['kv', key(slug, 'board'), b]);
	if (await write(ops)) legacyKeys(slug).forEach((k) => localStorage.removeItem(k));
}

/** Everything this phone saved for the event. ok = false when IndexedDB was not usable and the old localStorage copy was read instead. */
export async function loadLocal(slug: string) {
	await migrate(slug).catch(() => {});
	try {
		const queue = (await readAll('queue', slug)).map(([, v]) => v as Queued).sort((a, b) => (a.q ?? 0) - (b.q ?? 0));
		const mine = Object.fromEntries((await readAll('mine', slug)).map(([k, v]) => [k, v as Queued]));
		const board = ((await readAll('kv', slug)).find(([k]) => k === 'board')?.[1] as Board | undefined) ?? null;
		return { ok: true, queue, mine, board };
	} catch {
		const [kq, km, kb] = legacyKeys(slug);
		const q = legacy(kq), m = legacy(km), b = legacy(kb);
		const queue = (Array.isArray(q) ? q : []).map((r: Queued) => ({ ...r, q: nextQ() }));
		return { ok: false, queue, mine: (m && typeof m === 'object' ? m : {}) as Record<string, Queued>, board: (b?.board ? b : null) as Board | null };
	}
}

// ---- by-hand backup: export the phone's taps to a file, import them back (or onto another phone) ----

export type BackupRead = { tag: string; bib: string; station: string; read_at_ms: number; voided: boolean; out: boolean; wait: boolean; device_id: string };
export type Backup = { v: 1; slug: string; exported_at: number; reads: BackupRead[] };

/** One tap, whichever copy of it we look at. The server keys a tap by device + tag + stamp; the station and kind keep two different taps apart. */
const tapKey = (r: { station: string; tag: string; read_at_ms: number; out?: boolean; wait?: boolean }) => `${r.station}|${r.tag}|${r.read_at_ms}|${r.out ? 'o' : r.wait ? 'w' : 'i'}`;
/** The key `mine` files a tap under (the page's mineKey, from a stored tap). */
export const mineKeyOf = (r: Queued) => `${r.station}|${r.bib}${r.out ? '|out' : r.wait ? '|wait' : ''}`;

/** Every tap this phone made or still owes the server, once each, in its latest state (an undone tap stays undone). */
export function exportRows(queue: Queued[], mine: Record<string, Queued>, deviceId: string): BackupRead[] {
	const m = new Map<string, BackupRead>();
	for (const r of [...queue, ...Object.values(mine)])
		m.set(tapKey(r), { tag: r.tag, bib: r.bib, station: r.station, read_at_ms: r.read_at_ms, voided: r.voided === true, out: r.out === true, wait: r.wait === true, device_id: r.dev || r.by || deviceId });
	return [...m.values()];
}

const fail = (error: string) => ({ error, rows: null, bad: 0, same: 0 });
const MAX_IMPORT = 20_000;
/** The taps in a backup file that this phone does not have yet. Anything else in the file is counted, not trusted. */
export function parseImport(text: string, slug: string, queue: Queued[], mine: Record<string, Queued>, deviceId: string) {
	let f: Partial<Backup>;
	try {
		f = JSON.parse(text);
	} catch {
		return fail('That file is not a taps backup.');
	}
	if (!f || f.v !== 1 || !Array.isArray(f.reads)) return fail('That file is not a taps backup.');
	if (f.slug !== slug) return fail('That backup is from a different event.');
	if (f.reads.length > MAX_IMPORT) return fail('That backup is too big.');
	const have = new Set([...queue, ...Object.values(mine)].map(tapKey));
	const rows: Queued[] = [];
	let bad = 0;
	for (const r of f.reads) {
		if (!r || typeof r.tag !== 'string' || !r.tag || typeof r.bib !== 'string' || typeof r.station !== 'string' || !Number.isInteger(r.read_at_ms)) {
			bad++;
			continue;
		}
		const t: Queued = { bib: r.bib, tag: r.tag, read_at_ms: r.read_at_ms, station: r.station, voided: r.voided === true, out: r.out === true, wait: r.wait === true, dev: typeof r.device_id === 'string' && r.device_id ? r.device_id : deviceId };
		if (have.has(tapKey(t))) continue;
		have.add(tapKey(t));
		rows.push(t);
	}
	return { error: '', rows, bad, same: f.reads.length - bad - rows.length };
}
