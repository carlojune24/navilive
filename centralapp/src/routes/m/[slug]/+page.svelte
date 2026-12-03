<script lang="ts">
	// Marshal tagging: a phone at a checkpoint taps runners as they arrive. Taps become ordinary reads
	// through the normal upload endpoint, so results, splits and the board need no special case.
	// shortcut: auth is the event's own API key, the same one the station laptops hold, so there is no
	// per-marshal revocation — rotating the key cuts off the laptops too. Add marshal keys if that bites.
	import { onMount, tick } from 'svelte';
	import { page } from '$app/state';
	import { replaceState } from '$app/navigation';
	import { applyLocal, gunsOf, marshalBeat, newlyStarted, handedGained, parseWaitCfg, released, route, runnerState, seenBy, undoLocked, upNext, waitCredit, type Batch, type Person, type WaitCfg } from '$lib/marshal';
	import { applyPatch, boardIsStale, changeNotes, patchVerdict, type Patch } from '$lib/boardDelta';
	import { defaultCourse } from '$lib/progress';
	import { hms, phTime } from '$lib/time';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import * as AlertDialog from '$lib/components/ui/alert-dialog/index.js';
	import * as Dialog from '$lib/components/ui/dialog/index.js';
	import { Toaster } from '$lib/components/ui/sonner/index.js';
	import { toast } from 'svelte-sonner';
	import { dropQueue, exportRows, loadLocal, mineKeyOf, nextQ, parseImport, saveBoard as saveBoardLocal, saveMany, saveMine, saveTap, type Backup, type Queued } from '$lib/marshalStore';

	type Station = { id: number; name: string; label?: string; kind: string; ord: number };
	const shown = (s: Station) => (s.label ? `${s.name} (${s.label})` : s.name);
	type Category = { id: number; name: string; gun_ms: number | null; out_ms?: number | null };
	type Course = { category_id: number; station_id: number };
	// at = first IN, out_at = first OUT at that station; either can be null
	// at = arrival, out_at = first OUT, wait_at = first WAIT, in_at = first IN (after a WAIT, the tap that ended it)
	type Tagged = { bib: string; station_id: number; at: number | null; out_at: number | null; wait_at?: number | null; in_at?: number | null };
	type Board = { serverMs: number; stations: Station[]; categories: Category[]; batches: Batch[]; participants: Person[]; tagged: Tagged[]; courses: Course[]; waitCfg?: WaitCfg; startInOut?: boolean; cursor?: string }; // cursor: the last patch this board includes
	type Kind = 'in' | 'out' | 'wait'; // the three marshal taps
	// out: the second tap at a station (check out); the first is the IN

	const slug = page.params.slug as string; // the route always has one
	const K_KEY = `nv.m.key.${slug}`;
	const K_STATION = `nv.m.station.${slug}`;
	const K_DEVICE = 'nv.m.device';
	const K_NAME = 'nv.m.name';
	const K_SOUND = `nv.m.sound.${slug}`;
	const BEAT_MS = 10_000; // the admin shows a phone as online for 15 s after a beat

	let key = $state('');
	let keyInput = $state('');
	let err = $state('');
	let board = $state<Board | null>(null);
	let stationId = $state<number | null>(null);
	let offset = $state(0); // server clock minus this device's clock; every tap is stamped with it
	let queue = $state<Queued[]>([]); // taps the server has not confirmed yet
	let mine = $state<Record<string, Queued>>({}); // what this device tagged, for instant feedback and undo
	let online = $state(true);
	// the bottom bar: who is on the way (IN), who is at the station now (OUT), who is done here, everyone
	type View = 'incoming' | 'here' | 'done' | 'all';
	const TABS: { id: View; label: string; icon: string; hint: string; empty: string }[] = [
		{ id: 'incoming', label: 'IN', icon: '▶', hint: 'Tap when they ARRIVE → WAIT starts · tap again when they go IN', empty: 'Nobody on the way. Runners appear when the gun fires (first station) or the station before tags them IN.' },
		{ id: 'here', label: 'OUT', icon: '●', hint: 'Tap a runner when they LEAVE → OUT', empty: 'Nobody is IN here.' },
		{ id: 'done', label: 'Done', icon: '✓', hint: 'Checked out. Tap Undo if it was a mistake.', empty: 'Nobody is done here yet.' },
		{ id: 'all', label: 'All', icon: '≡', hint: 'Every runner. Tap to tag IN, tap again for OUT.', empty: 'No runners.' }
	];
	let view = $state<View>('incoming');
	let catFilter = $state<number | null>(null); // null = every category: a checkpoint sees them all
	let menuOpen = $state(false);
	let tapsOpen = $state(false);
	// My taps: this phone's latest tap per runner and kind, newest first; one still in the queue has not reached the server
	const myTaps = $derived.by(() => {
		const sending = new Set(queue.map((t) => `${mineKeyOf(t)}|${t.read_at_ms}|${t.voided}`));
		const names = new Map((board?.participants ?? []).map((p) => [p.bib, p.name]));
		return Object.values(mine)
			.map((t) => ({ t, name: names.get(t.bib) ?? '', sent: !sending.has(`${mineKeyOf(t)}|${t.read_at_ms}|${t.voided}`) }))
			.sort((a, b) => b.t.read_at_ms - a.t.read_at_ms);
	});
	// fullscreen: opened from the Home Screen there are no browser bars; elsewhere the Fullscreen API where the browser has it
	// (Android, iPad, laptop; never an iPhone browser, which only goes bar-less as a Home Screen app)
	const K_TIP = 'nv.m.hometip';
	let installed = $state(false); // running as a Home Screen app
	let canFull = $state(false);
	let isFull = $state(false);
	let iosBrowser = $state(false); // iPhone/iPad in Safari or another browser: Add to Home Screen is the way
	let showTip = $state(false);
	let installEvt = $state<{ prompt: () => Promise<unknown> } | null>(null); // Android Chrome's own install offer (https only)
	let qText = $state('');
	let sound = $state(true);
	let announced = $state<number[]>([]); // batches whose gun fired while this page was open
	let now = $state(Date.now());
	let prevGuns: Map<number, number | null> | null = null; // null until the first poll lands
	let deviceId = $state(''); // shown in the menu
	let name = $state(''); // the marshal's full name; it rides on every tap as the read's device id
	let nameInput = $state('');
	// a runner who goes OUT leaves the list, which would slide the next card under the marshal's finger: the
	// cards on screen at the last tap stay put until the phone has been idle for HOLD_MS, then they go together
	const HOLD_MS = 8000;
	const OUT_GUARD_MS = 5000; // a second tap this soon after the IN is a double tap, not an OUT
	let lastTapAt = $state(0);
	// per tab: a card tapped IN on Incoming must not appear on Here's list while the hold lasts, and vice versa
	let stay = $state<{ view: View; bibs: Set<string> }>({ view: 'incoming', bibs: new Set() });

	const station = $derived(board?.stations.find((s) => s.id === stationId) ?? null);
	// the default: every station, start first and finish last (a checkpoint added later has a higher ord than Finish)
	const course = $derived(board ? defaultCourse(board.stations).map((s) => s.id) : []);
	// a category with its own course skips stations, so its runners must not read as missed at one
	const courseOf = $derived.by(() => {
		const m = new Map<number, number[]>();
		for (const r of board?.courses ?? []) {
			let ids = m.get(r.category_id);
			if (!ids) m.set(r.category_id, (ids = []));
			ids.push(r.station_id);
		}
		return m;
	});
	// the stations a runner is handed to, in order: their course without Start, where nobody marshals (the gun is that hand-off)
	const startIds = $derived(new Set((board?.stations ?? []).filter((s) => s.kind === 'start').map((s) => s.id)));
	// with IN and OUT at the Start a marshal stands there, so the Start stays the first station of the route
	const routeOfCat = (catId: number | null) => {
		const c = (catId !== null ? courseOf.get(catId) : null) ?? course;
		return board?.startInOut ? c : route(c, (id) => startIds.has(id));
	};
	const cats = $derived(board?.categories ?? []);
	const batchById = $derived(new Map((board?.batches ?? []).map((b) => [b.id, b])));
	const catById = $derived(new Map(cats.map((c) => [c.id, c])));
	const pool = $derived((board?.participants ?? []).filter((p) => catFilter === null || p.category_id === catFilter));

	// the board's reads plus this device's own taps, so the UI never waits for the next poll. A null time (an OUT whose
	// IN the organizer voided) is dropped: seenBy would read it as 0, a phantom IN
	const kindOf = (t: Queued): Kind => (t.out ? 'out' : t.wait ? 'wait' : 'in');
	const overlay = (field: 'at' | 'out_at' | 'wait_at' | 'in_at', kinds: Kind[]) => {
		const m = seenBy((board?.tagged ?? []).flatMap((t) => { const at = t[field]; return at == null ? [] : [{ bib: t.bib, station_id: t.station_id, at }]; }));
		if (stationId === null) return m;
		// undone taps first: an undone IN must not wipe the arrival a WAIT that still stands gave the runner
		const taps = Object.values(mine).filter((t) => kinds.includes(kindOf(t))).sort((a, b) => Number(b.voided) - Number(a.voided));
		return applyLocal(m, taps, stationId, station?.name ?? '');
	};
	const seen = $derived(overlay('at', ['in', 'wait'])); // arrival: IN or WAIT, and every other read (RFID, station laptop, admin)
	const outs = $derived(overlay('out_at', ['out']));
	// handed on from a station: tagged IN there (the next station may take them before any OUT), or OUT at a Start
	const handed = $derived.by(() => {
		const m = new Map<string, Map<number, number>>();
		for (const [src, keep] of [[seen, false], [outs, true]] as const)
			for (const [bib, at] of src)
				for (const [id, t] of at)
					if (startIds.has(id) === keep) (m.get(bib) ?? m.set(bib, new Map()).get(bib)!).set(id, t);
		return m;
	});
	const waits = $derived(overlay('wait_at', ['wait'])); // a marshal WAIT: queued at the station
	const ins = $derived(overlay('in_at', ['in'])); // went in (after a WAIT, the tap that ended it)
	const waitCfg = $derived(parseWaitCfg(board?.waitCfg ?? null));
	/** When this runner's WAIT here started, while it is still open (no IN at or after it). */
	const waitingSince = (p: Person) => {
		if (stationId === null) return null;
		const w = waits.get(p.bib)?.get(stationId);
		const i = ins.get(p.bib)?.get(stationId);
		return w !== undefined && !(i !== undefined && i >= w) ? w : null;
	};

	const stateOf = (p: Person) =>
		stationId === null ? 'waiting' : runnerState(p.bib, seen, stationId, (p.category_id !== null ? courseOf.get(p.category_id) : null) ?? course);
	// Undo is closed once the runner has a later checkpoint or a finish read (the organizer can still void it)
	const finishIds = $derived(board?.stations.filter((s) => s.kind === 'finish').map((s) => s.id) ?? []);
	const locked = (p: Person) =>
		stationId !== null && undoLocked(p.bib, seen, stationId, (p.category_id !== null ? courseOf.get(p.category_id) : null) ?? course, finishIds);
	// a runner with a finish read is done: they can no longer be tagged at an earlier checkpoint
	const finished = (p: Person) => stationId !== null && finishIds.some((id) => id !== stationId && seen.get(p.bib)?.has(id));
	// one entry per runner per station and tap: the same bib may be tagged at several stations from this device.
	// The IN key is the one taps had before OUT existed, so taps already stored on a phone keep their Undo
	const mineKey = (p: Person, k: Kind = 'in') => `${station?.name ?? ''}|${p.bib}${k === 'in' ? '' : `|${k}`}`;

	/** Where a runner stands at this station. queued: tapped WAIT, not IN yet. out: checked out here. left: IN here and
	 *  already read further on, so gone without an OUT. missed: read further on, never here. The last three are done here
	 *  and sit in the Done tab. */
	// the Start of an event with IN and OUT: the admin's START is the IN, so here a marshal only taps OUT
	const startHere = $derived(!!board?.startInOut && station?.kind === 'start');
	const phaseOf = (p: Person) => {
		if (startHere && stationId !== null) {
			if (outs.get(p.bib)?.has(stationId)) return 'out';
			if (locked(p)) return 'left'; // read further on without a Start OUT
			return groupGun(p.category_id, p.batch_id) !== null ? 'in' : 'waiting'; // IN = the wave's START
		}
		const st = stateOf(p);
		if (st !== 'tagged') return st;
		if (stationId !== null && outs.get(p.bib)?.has(stationId)) return 'out';
		if (locked(p)) return 'left';
		return waitingSince(p) !== null ? 'queued' : 'in';
	};
	// worked out once per change for everyone: tabs, counts, cards and banners all read it many times over
	const phases = $derived(new Map((board?.participants ?? []).map((p) => [p.bib, phaseOf(p)])));
	const phase = (p: Person) => phases.get(p.bib) ?? phaseOf(p);
	const isDone = (p: Person) => ['out', 'left', 'missed'].includes(phase(p));
	const holding = $derived(now - lastTapAt < HOLD_MS);
	// on course: their wave's gun (or, with no wave, their category's) has fired, or they have been read anywhere
	const groupGun = (catId: number | null, batchId: number | null) => (batchId ? batchById.get(batchId)?.gun_ms : catById.get(catId ?? -1)?.gun_ms) ?? null;
	// sent on to the first station: the gun, or with IN and OUT at the Start, the OUT
	const sentOn = (p: Person) => released(!!board?.startInOut, p.batch_id ? batchById.get(p.batch_id) : catById.get(p.category_id ?? -1));
	const started = (p: Person) => groupGun(p.category_id, p.batch_id) !== null || seen.has(p.bib);
	/** Which bottom-bar list a runner belongs to now. A missed runner is done, but can still be tapped IN from Done. */
	const inView = (p: Person, v: View) => {
		const ph = phase(p);
		// a runner is listed here once it is this station's turn: the gun for the first station, the IN at the station before for the rest (OUT at a Start).
		// Everyone else stays under All and search, so an unexpected arrival can still be tagged
		if (v === 'incoming') return ph === 'queued' || ((ph === 'waiting' || ph === 'incoming') && stationId !== null && upNext(p.bib, stationId, routeOfCat(p.category_id), handed, groupGun(p.category_id, p.batch_id) !== null, board?.startInOut && sentOn(p)));
		if (v === 'here') return ph === 'in';
		if (v === 'done') return ph === 'out' || ph === 'left' || ph === 'missed';
		return true;
	};
	const counts = $derived(Object.fromEntries(TABS.map((t) => [t.id, pool.filter((p) => inView(p, t.id)).length])) as Record<View, number>);
	const searching = $derived(qText.trim() !== '');
	const tab = $derived(TABS.find((t) => t.id === view) ?? TABS[0]);
	const tabs = $derived(startHere ? TABS.filter((t) => t.id !== 'incoming') : TABS); // no IN tab at the Start
	$effect(() => {
		if (startHere && view === 'incoming') view = 'here';
	});
	// everyone queued at this station right now (every category, whatever the filter), longest wait first: the strip
	// under the header and the Here tab show them from any tab
	const waitingNow = $derived(
		(board?.participants ?? [])
			.flatMap((p) => (phase(p) === 'queued' ? [{ p, since: waitingSince(p) ?? now }] : []))
			.sort((a, b) => a.since - b.since)
	);
	/** Where a WAIT stands now: locked (no tap yet), grace (IN = no wait), or counting. */
	const waitStage = (since: number) => {
		const t = Math.max(0, now - since);
		const lockMs = waitCfg.lockS * 1000;
		const freeMs = (waitCfg.lockS + waitCfg.graceS) * 1000;
		return t < lockMs ? { stage: 'locked' as const, text: `Locked ${Math.ceil((lockMs - t) / 1000)} s` } : t < freeMs ? { stage: 'grace' as const, text: `Grace ${dur(freeMs - t)}` } : { stage: 'counting' as const, text: `Wait ${dur(waitCredit(0, t, waitCfg))}` };
	};
	// a chip in the strip: go to Here, bring that runner's card into view and flash it
	let flashBib = $state('');
	async function showWaiting(bib: string) {
		view = 'incoming';
		qText = '';
		await tick();
		document.getElementById(`r-${bib}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
		flashBib = bib;
		setTimeout(() => flashBib === bib && (flashBib = ''), 1500);
	}
	// the moment a grace runs out the wait starts counting: buzz (and beep) once per runner, so it is not missed
	let nudged = new Set<string>();
	$effect(() => {
		const counting = new Set(waitingNow.filter((w) => waitStage(w.since).stage === 'counting').map((w) => w.p.bib));
		const fresh = [...counting].some((b) => !nudged.has(b));
		nudged = counting; // a runner who went IN or whose WAIT was undone drops out, so a new WAIT nudges again
		if (fresh) graceOver();
	});
	const rows = $derived.by(() => {
		const needle = qText.trim().toLowerCase();
		// a search spans the whole event and every state: at a checkpoint you look up the bib in front of you, not a tab
		const base = needle
			? (board?.participants ?? []).filter((p) => p.bib.toLowerCase().includes(needle) || p.name.toLowerCase().includes(needle) || p.members?.some((m) => m.toLowerCase().includes(needle)))
			: pool.filter((p) => inView(p, view) || (holding && stay.view === view && stay.bibs.has(p.bib)));
		// always by bib: a tap must never move the other cards, or the next tap lands on the wrong runner
		return [...base].sort((a, b) => a.bib.localeCompare(b.bib, undefined, { numeric: true }));
	});

	// the list in sections, one per category and wave ("DUO · Wave 2"), in the board's own order, No wave last.
	// A shared wave (from a schedule import) is one section for every category that has it ("Wave 41")
	const catOrder = $derived(new Map(cats.map((c, i) => [c.id, i])));
	const batchOrder = $derived(new Map((board?.batches ?? []).map((b, i) => [b.id, i])));
	const sections = $derived.by(() => {
		type Sec = { key: string; catId: number | null; batch: Batch | null; batchIds: number[]; cats: number[]; rows: Person[]; at: [number, number] };
		const m = new Map<string, Sec>();
		for (const p of rows) {
			const batch = p.batch_id ? (batchById.get(p.batch_id) ?? null) : null;
			const key = batch?.shared ? `w|${batch.name}` : `${p.category_id ?? 0}|${p.batch_id ?? 0}`;
			let s = m.get(key);
			if (!s) m.set(key, (s = { key, catId: p.category_id, batch, batchIds: batch?.shared ? (board?.batches ?? []).filter((x) => x.shared && x.name === batch.name).map((x) => x.id) : batch ? [batch.id] : [], cats: [], rows: [], at: [1e9, 1e9] }));
			s.rows.push(p);
			const co = catOrder.get(p.category_id ?? -1) ?? 1e9;
			if (p.category_id !== null && !s.cats.includes(p.category_id)) s.cats.push(p.category_id);
			// a merged wave sorts after the last category it holds, so Wave 41 lands after DUO-MIXED's 23-40
			s.at = [s.batch?.shared ? Math.max(s.at[0] === 1e9 ? -1 : s.at[0], co) : co, batch ? (batchOrder.get(batch.id) ?? 1e8) : 1e9];
		}
		return [...m.values()].sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1]);
	});
	const secTitle = (s: { catId: number | null; batch: Batch | null; cats: number[] }) =>
		s.batch?.shared ? `Wave ${s.batch.name}` : `${catById.get(s.catId ?? -1)?.name ?? 'No category'} · ${s.batch ? `Wave ${s.batch.name}` : 'No wave'}`;
	/** Everyone in a section's group (not only the ones shown), and how many of them are done here. */
	const groupTally = (catId: number | null, batchIds: number[]) => {
		const mem = (board?.participants ?? []).filter((p) => (batchIds.length ? batchIds.includes(p.batch_id ?? -1) : p.category_id === catId && !p.batch_id));
		return { done: mem.filter(isDone).length, total: mem.length };
	};

	// Gun starts and finished waves are short toasts, not banners: banners piled up and pushed the runners off the
	// screen. A batch that started while this page was open is watched until everyone in it is done here, then a
	// "done" toast says the wave has passed, once.
	const TOAST_MS = 5000;
	// marshal toasts: solid colour, thick border, big condensed type, readable in sunlight at arm's length.
	// Inline style, so it wins over the toast library's own look; the admin pages keep theirs
	const loud = (bg: string, fg: string, big = false) => ({
		style: `background:${bg};color:${fg};border:3px solid var(--border);border-radius:0;font-family:var(--font-display);text-transform:uppercase;font-weight:900;letter-spacing:.01em;font-size:${big ? '1.5rem' : '1.15rem'};line-height:1.1;padding:${big ? '18px 20px' : '12px 16px'};box-shadow:0 6px 0 rgba(0,0,0,.25)`,
		actionButtonStyle: 'background:#fff;color:#101116;border:2px solid #101116;border-radius:0;font-weight:900;font-size:.95rem;padding:0 12px;height:36px;text-transform:uppercase'
	});
	const TAP_LOOK: Record<Kind, [string, string]> = { wait: ['var(--checkpoint)', '#101116'], in: ['var(--start)', 'var(--background)'], out: ['var(--primary)', 'var(--primary-foreground)'] };
	const bad = (m: string) => toast.error(m, loud('var(--finish)', '#fff'));
	const catName = (b: Batch) => board?.categories.find((c) => c.id === b.category_id)?.name ?? '';
	$effect(() => {
		const bd = board;
		const st = stationId;
		if (!bd || st === null || !announced.length) return;
		const passed: number[] = [];
		for (const id of announced) {
			const b = bd.batches.find((x) => x.id === id);
			if (!b || b.gun_ms == null) { passed.push(id); continue; } // start retracted: stop watching
			const members = bd.participants.filter((p) => p.batch_id === b.id);
			if (!members.length || !members.every(isDone)) continue;
			const last = Math.max(...members.map((p) => outs.get(p.bib)?.get(st) ?? seen.get(p.bib)?.get(st) ?? 0));
			toast.success(`✓ ${catName(b)} Wave ${b.name} done — all ${members.length} through ${station ? shown(station) : ''}, last ${clock(last)}`, { duration: TOAST_MS, ...loud('var(--primary)', 'var(--primary-foreground)', true) });
			passed.push(id);
		}
		if (passed.length) announced = announced.filter((id) => !passed.includes(id));
	});

	function toggleSound() {
		sound = !sound;
		localStorage.setItem(K_SOUND, sound ? '1' : '0');
		if (sound) alarm(); // confirms out loud exactly what a gun start will sound like
	}

	// crypto.randomUUID() needs a secure context and marshals are on plain http over the venue LAN,
	// where it is undefined. getRandomValues has no such restriction.
	const newDeviceId = () => {
		const b = new Uint8Array(4);
		crypto.getRandomValues(b);
		return [...b].map((n) => n.toString(16).padStart(2, '0')).join('');
	};

	// shortcut: a phone blocks audio until the page has had a user gesture, so a gun fired before the
	// marshal has touched anything is silent; they tap the key screen or the station picker first in
	// practice, and the banner carries the message either way. Revisit only if marshals report misses.
	let audio: AudioContext | null = null;
	/** Five alternating pulses over ~2.5s: one blip is lost in the noise at a checkpoint. */
	function alarm() {
		try {
			audio ??= new AudioContext();
			void audio.resume();
			const t0 = audio.currentTime;
			for (let i = 0; i < 5; i++) {
				const at = t0 + i * 0.5;
				const o = audio.createOscillator();
				const g = audio.createGain();
				o.frequency.value = i % 2 ? 660 : 990;
				g.gain.setValueAtTime(0.0001, at);
				g.gain.exponentialRampToValueAtTime(0.2, at + 0.02);
				g.gain.exponentialRampToValueAtTime(0.0001, at + 0.42);
				o.connect(g).connect(audio.destination);
				o.start(at);
				o.stop(at + 0.45);
			}
		} catch {
			/* audio unavailable */
		}
	}

	/** A tap you can feel and hear: one buzz for IN, two for OUT (Android; iOS has no vibration), a short tick when sound is on. */
	function feedback(out: boolean) {
		try {
			navigator.vibrate?.(out ? [40, 60, 40] : 40);
			if (!sound) return;
			audio ??= new AudioContext();
			void audio.resume();
			const t0 = audio.currentTime;
			const o = audio.createOscillator();
			const g = audio.createGain();
			o.frequency.value = out ? 660 : 990;
			g.gain.setValueAtTime(0.15, t0);
			g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.08);
			o.connect(g).connect(audio.destination);
			o.start(t0);
			o.stop(t0 + 0.09);
		} catch {
			/* no vibration or audio on this phone */
		}
	}

	/** A waiting runner's grace just ran out: a long double buzz and a low-high beep, unlike any tap. */
	function graceOver() {
		try {
			navigator.vibrate?.([120, 80, 120]);
			if (!sound) return;
			audio ??= new AudioContext();
			void audio.resume();
			const t0 = audio.currentTime;
			[520, 780].forEach((f, i) => {
				const o = audio!.createOscillator();
				const g = audio!.createGain();
				o.frequency.value = f;
				g.gain.setValueAtTime(0.0001, t0 + i * 0.18);
				g.gain.exponentialRampToValueAtTime(0.18, t0 + i * 0.18 + 0.02);
				g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.18 + 0.16);
				o.connect(g).connect(audio!.destination);
				o.start(t0 + i * 0.18);
				o.stop(t0 + i * 0.18 + 0.17);
			});
		} catch {
			/* no vibration or audio on this phone */
		}
	}

	// taps are kept on the phone in IndexedDB, one record per tap (see marshalStore). If it will not take them the page
	// still works and still sends, but a reload would lose what is not sent yet: say so once
	let saveWarned = false;
	const keep = (saved: Promise<boolean> | boolean) =>
		void Promise.resolve(saved).then((ok) => {
			if (ok || saveWarned) return;
			saveWarned = true;
			toast.error('This phone cannot save taps. Keep this page open until they send, or use Menu → Export taps.', { duration: 15000 });
		});
	const clock = phTime;

	// a phone handed to another marshal: taps already made keep the old name, new ones carry the new one
	async function toggleFull() {
		try {
			if (document.fullscreenElement) await document.exitFullscreen();
			else await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
		} catch {
			bad('This browser would not go fullscreen. Add the page to the Home Screen instead.');
		}
		menuOpen = false;
	}

	async function install() {
		await installEvt?.prompt().catch(() => {});
		installEvt = null;
		menuOpen = false;
	}

	function hideTip() {
		showTip = false;
		localStorage.setItem(K_TIP, '1');
	}

	function changeName() {
		nameInput = name;
		name = '';
		localStorage.removeItem(K_NAME);
		menuOpen = false;
	}

	function pickStation(id: number) {
		stationId = id;
		if (sound) void audio?.resume();
		localStorage.setItem(K_STATION, String(id));
	}

	// the one confirmation dialog; `run` fires only if the marshal presses the action button
	let ask = $state<{ title: string; body: string; action: string; run: () => void } | null>(null);
	const who = (p: Person) => `${p.bib}${p.name ? ` (${p.name})` : ''}`;

	const LABEL: Record<Kind, string> = { in: 'IN', out: 'OUT', wait: 'WAIT' };

	/** Tap → WAIT (arrived), tap → IN (once the lock is over; within the grace no wait counts), tap → OUT. The runner stays
	 *  on Incoming until they are IN. Done: only Undo. */
	function tap(p: Person) {
		if (!station) return;
		const ph = phase(p);
		if (ph === 'out' || ph === 'left') return;
		if (startHere && ph !== 'in') return void toast('That wave has not started yet. Press START in the admin first.');
		if (ph === 'queued') {
			const left = (waitingSince(p) ?? 0) + waitCfg.lockS * 1000 - (Date.now() + offset);
			if (left > 0) return void toast(`${p.bib} is locked for ${Math.ceil(left / 1000)} s more, then tap for IN.`);
			return commitTap(p, 'in');
		}
		if (ph === 'in') {
			const inAt = ins.get(p.bib)?.get(station.id) ?? seen.get(p.bib)?.get(station.id) ?? 0;
			if (Date.now() + offset - inAt < OUT_GUARD_MS) return void toast(`${p.bib} was just tagged IN. Wait a moment, then tap for OUT.`);
			return commitTap(p, 'out');
		}
		if (finished(p)) return;
		// a mis-tap on a wave that has not started is the usual cause: ask first
		const b = p.batch_id ? batchById.get(p.batch_id) : null;
		if (b && !b.gun_ms) ask = { title: 'Wave not started', body: `${who(p)} is in Wave ${b.name}, which has not started yet. Tag anyway?`, action: 'Tag anyway', run: () => commitTap(p, 'wait') };
		else commitTap(p, 'wait');
	}

	// a tap is confirmed (card moves, toast, sound) only once IndexedDB has it on disk: whatever the marshal saw confirmed survives
	// the phone being killed right after. The wait is a few ms; a second tap on the same runner and kind meanwhile is ignored
	const saving = new Set<string>();
	async function commitTap(p: Person, k: Kind) {
		if (!station || saving.has(mineKey(p, k))) return;
		const waitedFrom = k === 'in' ? waitingSince(p) : null;
		// keep every card on screen where it is until the marshal stops tapping
		if (!searching) stay = { view, bibs: new Set(rows.map((r) => r.bib)) };
		lastTapAt = Date.now() + offset;
		// the device's own corrected clock, captured now: a tap that syncs an hour late keeps this time
		const qd: Queued = { bib: p.bib, tag: (p.tag || `BIB-${p.bib}`).toUpperCase(), read_at_ms: Math.round(Date.now() + offset), station: station.name, voided: false, by: name, out: k === 'out', wait: k === 'wait', q: nextQ() };
		saving.add(mineKey(p, k));
		keep(await saveTap(slug, qd, mineKey(p, k)));
		saving.delete(mineKey(p, k));
		mine = { ...mine, [mineKey(p, k)]: qd };
		queue = [...queue, qd];
		void flush();
		feedback(k === 'out');
		const credit = waitedFrom !== null ? waitCredit(waitedFrom, qd.read_at_ms, waitCfg) : 0;
		toast.success(`${LABEL[k]} ${who(p)}${waitedFrom !== null ? (credit ? ` · waited ${dur(credit)}` : ' · no wait counted') : ''}`, { duration: 8000, action: { label: 'Undo', onClick: () => undoNow(p, k) }, ...loud(...TAP_LOOK[k]) });
	}

	/** This device's tap for `p` here that can still be undone, or null (the reason is shown). Undo goes back in order: OUT, IN, WAIT. */
	function undoable(p: Person, k: Kind) {
		const prev = mine[mineKey(p, k)];
		if (!prev || prev.voided || !station) return null;
		if (k !== 'out' && outs.get(p.bib)?.has(station.id)) {
			bad(`${p.bib} is checked OUT. Undo the OUT first.`);
			return null;
		}
		if (k === 'wait' && waitingSince(p) === null) {
			bad(`${p.bib} is IN. Undo the IN first.`);
			return null;
		}
		if (locked(p)) {
			alertLocked(p);
			return null;
		}
		return prev;
	}

	// the toast's Undo: the marshal just pressed it, so no second question
	function undoNow(p: Person, k: Kind) {
		const prev = undoable(p, k);
		if (prev) commitUndo(p, prev, k);
	}

	function undo(p: Person, k: Kind) {
		const prev = undoable(p, k);
		if (!prev) return;
		ask = { title: `Undo ${LABEL[k]}?`, body: `Undo the ${LABEL[k]} tag for ${who(p)}?`, action: `Undo ${LABEL[k]}`, run: () => commitUndo(p, prev, k) };
	}

	async function commitUndo(p: Person, prev: Queued, k: Kind) {
		if (saving.has(mineKey(p, k))) return;
		// the same tag+time+device re-sent as voided: the ingest upsert flips the existing row
		const qd = { ...prev, voided: true, q: nextQ() };
		saving.add(mineKey(p, k));
		keep(await saveTap(slug, qd, mineKey(p, k)));
		saving.delete(mineKey(p, k));
		mine = { ...mine, [mineKey(p, k)]: qd };
		queue = [...queue, qd];
		void flush();
		toast(`Undid ${LABEL[k]} for ${who(p)}`);
	}

	// by-hand copy of this phone's taps, for when sync is not working: Export saves a file, Import reads one back (this phone or
	// another). The server dedupes on device + tag + stamp, so importing taps it already has adds nothing
	let importInput: HTMLInputElement;
	function exportTaps() {
		const file: Backup = { v: 1, slug, exported_at: Date.now(), reads: exportRows(queue, mine, deviceId) };
		const a = document.createElement('a');
		a.href = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/json' }));
		a.download = `marshal-${slug}-${(name || deviceId).replace(/[^\w-]+/g, '_')}-${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}.json`;
		a.click();
		setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
		toast(`Exported ${file.reads.length} taps`);
		menuOpen = false;
	}

	async function importTaps(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const f = input.files?.[0];
		input.value = '';
		if (!f) return;
		const r = parseImport(await f.text(), slug, queue, mine, deviceId);
		if (!r.rows) return void bad(r.error ?? 'Could not read that file.');
		// each tap also becomes this phone's own, unless it already holds a newer tap for that runner
		const added = r.rows.map((t) => ({ ...t, q: nextQ() }));
		const next = { ...mine };
		for (const t of added) if ((next[mineKeyOf(t)]?.read_at_ms ?? 0) <= t.read_at_ms) next[mineKeyOf(t)] = t;
		queue = [...queue, ...added];
		mine = next;
		keep(saveMany(slug, added, Object.fromEntries(added.map((t) => [mineKeyOf(t), next[mineKeyOf(t)]]))));
		void flush();
		menuOpen = false;
		toast.success(`Imported ${added.length} taps${r.same ? ` · ${r.same} already here` : ''}${r.bad ? ` · ${r.bad} skipped` : ''}`);
	}

	function alertLocked(p: Person) {
		bad(`${p.bib} already has a later read, so this tag can't be undone here. Ask the organizer to fix it on the Reads page.`);
	}

	function badKey(message: string) {
		err = message;
		key = '';
		board = null;
		localStorage.removeItem(K_KEY);
	}

	let pollSeq = 0;
	let streamUp = false; // the patch stream is open: the full board is then only a slow safety net
	let fullAt = 0;
	let flushing = false;
	async function flush() {
		if (flushing || !queue.length || !key) return;
		flushing = true;
		const batch = queue.slice(0, 2000); // the endpoint's own limit
		try {
			const res = await fetch(`/api/events/${slug}/reads`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
				body: JSON.stringify({ reads: batch.map((r) => ({ tag: r.tag, bib: r.bib, station: r.station, read_at_ms: r.read_at_ms, device_id: r.dev || r.by || deviceId, voided: r.voided, server_time: true, out: r.out === true, wait: r.wait === true })) })
			});
			if (res.status === 401) return badKey('That link is no longer valid. Ask the organizer for a new one.');
			if (!res.ok) {
				online = false;
				return;
			}
			const out = await res.json();
			// Undos the server refused (the runner already has a later read): show the tag again and say why
			for (const i of out.locked ?? []) {
				const r = batch[i];
				const p = board?.participants.find((x) => x.bib === r.bib);
				const k = Object.keys(mine).find((k) => mine[k].bib === r.bib && mine[k].read_at_ms === r.read_at_ms && mine[k].tag === r.tag);
				if (k) (mine = { ...mine, [k]: { ...mine[k], voided: false } }), keep(saveMine(slug, k, { ...mine[k] }));
				// an IN undo is also refused while its OUT stands (another phone's OUT, say): that needs a different hint
				if (p && !r.out && r.station === station?.name && outs.get(r.bib)?.has(station.id)) bad(`${r.bib} is checked OUT. Undo the OUT first.`);
				// a WAIT undo is refused while the IN that ended it stands
				else if (p && r.wait && r.station === station?.name && waitingSince(p) === null) bad(`${r.bib} is IN. Undo the IN first.`);
				else if (p) alertLocked(p);
			}
			if (out.locked?.length) void refresh();
			// drop only what the server counted, exactly as the station app does
			if (out.received === batch.length) {
				queue = queue.slice(batch.length);
				keep(dropQueue(slug, batch));
			}
			online = true;
		} catch {
			online = false;
		} finally {
			flushing = false;
		}
	}

	// the board copy for an offline reopen: ~45 KB of JSON for 380 runners, so not on every refetch during a wave (it would stutter a
	// cheap phone mid-tap) but at most every 30 s, and whenever the page is hidden or closed
	let boardSavedAt = 0;
	function saveBoard() {
		if (!board) return;
		boardSavedAt = Date.now();
		// storage full or no IndexedDB: the page still works, it just cannot reopen offline
		void saveBoardLocal(slug, { board: $state.snapshot(board), offset });
	}

	// one toast however many guns went at once: "DUO Wave 4, 5 is GO"
	function announce(batches: Batch[]) {
		const all = newlyStarted(prevGuns, batches);
		prevGuns = gunsOf(batches);
		announced = [...new Set([...announced, ...all.map((x) => x.id)])];
		// only the first station of the route hears the gun (the Start station when it has IN and OUT, else the first one after it); every later one is told when the station before sends the runners on
		const fired = all.filter((x) => stationId !== null && routeOfCat(x.category_id)[0] === stationId);
		if (!fired.length) return;
		const byCat = new Map<string, string[]>();
		for (const x of fired) byCat.set(catName(x), [...(byCat.get(catName(x)) ?? []), x.name]);
		const what = [...byCat].map(([c, ns]) => `${c} Wave ${ns.join(', ')}`).join(' · ');
		toast(`● ${what} ${fired.length > 1 ? 'are' : 'is'} GO — gun ${clock(Math.max(...fired.map((x) => x.gun_ms ?? 0)))}`, { duration: TOAST_MS, ...loud('var(--start)', 'var(--background)', true) });
		if (sound) alarm(); // one alarm however many went at once
	}

	// a runner the station before has just sent on (its OUT is new on the board) and whose next station is this one: one toast per change
	function handoff(prevTagged: Tagged[], nextTagged: Tagged[]) {
		if (stationId === null || !board) return;
		const groups = new Map<string, { label: string; bibs: string[] }>();
		for (const o of handedGained(prevTagged, nextTagged, (id) => startIds.has(id))) {
			const p = board.participants.find((x) => x.bib === o.bib);
			if (!p) continue;
			const r = routeOfCat(p.category_id);
			if (r[r.indexOf(o.station_id) + 1] !== stationId || r.indexOf(o.station_id) === -1) continue;
			const b = p.batch_id !== null ? batchById.get(p.batch_id) : undefined;
			const from = board.stations.find((x) => x.id === o.station_id);
			const key = `${b?.id ?? 0}|${o.station_id}`;
			const g = groups.get(key) ?? groups.set(key, { label: `${b ? `${catName(b)} Wave ${b.name}` : 'Runners'} on the way from ${from ? shown(from) : 'the station before'}`, bibs: [] }).get(key)!;
			g.bibs.push(p.bib);
		}
		if (!groups.size) return;
		toast([...groups.values()].map((g) => `${g.label}: ${g.bibs.join(', ')}`).join(' · '), { duration: TOAST_MS, ...loud('var(--checkpoint)', 'var(--background)', true) });
		if (sound) alarm();
	}

	// a patch from the stream: what changed since the last one, laid over the board. A gap or another server run asks for the full board.
	function applyPush(p: Patch) {
		if (!board) return void refresh();
		const v = patchVerdict(board.cursor, p);
		if (v === 'skip') return;
		if (v === 'resync') return void refresh();
		const prev = board;
		board = applyPatch(prev, p);
		announce(board.batches);
		handoff(prev.tagged, board.tagged);
		const notes = changeNotes(prev, board, p, who);
		if (notes.length) toast(notes.length <= 3 ? notes.join(' · ') : `${notes.length} teams changed wave`, { duration: TOAST_MS, ...loud('var(--primary)', 'var(--primary-foreground)', true) });
		if (Date.now() - boardSavedAt > 30_000) saveBoard();
	}

	async function load() {
		if (!key) return;
		const seq = ++pollSeq;
		try {
			const res = await fetch(`/api/events/${slug}/board`, { headers: { authorization: `Bearer ${key}` } });
			if (res.status === 401) return badKey('That link is no longer valid. Ask the organizer for a new one.');
			if (!res.ok) {
				online = false;
				return;
			}
			const b: Board = await res.json();
			// a slow answer that a newer poll already overtook: applying it would re-announce a gun
			// this page has handled, or hide one it has not
			if (seq !== pollSeq) return;
			if (boardIsStale(board?.cursor, b.cursor)) return; // a patch from the stream already went past this board
			offset = b.serverMs - Date.now(); // a phone with a wrong clock would otherwise stamp wrong times
			const before = board;
			board = b;
			now = Date.now() + offset;
			fullAt = Date.now();
			if (Date.now() - boardSavedAt > 30_000) saveBoard();
			announce(b.batches);
			if (before) handoff(before.tagged, b.tagged);
			online = true;
			err = '';
		} catch {
			online = false;
		}
	}

	function saveName() {
		const n = nameInput.trim().replace(/\s+/g, ' ');
		if (n.split(' ').length < 2) return (err = 'Enter your full name, first and last.');
		name = n;
		err = '';
		localStorage.setItem(K_NAME, n);
	}

	// one refetch at a time: a burst of pings while one is in flight collapses into a single trailing refetch
	let busy = false;
	let again = false;
	async function refresh() {
		if (busy) return void (again = true);
		busy = true;
		do {
			again = false;
			await load();
		} while (again);
		busy = false;
	}

	// Server-sent patches: the server sends each change as it happens (a tap, a wave released, a team moved) and the board is
	// patched in place. Only an unknown gap, a restart, or a phone that opens asks for the full board. The slow poll below stays as
	// a safety net; this loop reconnects by itself after a drop (a dead phone signal, a deploy) and resumes from the last patch.
	async function listen(signal: AbortSignal) {
		while (!signal.aborted) {
			if (key) {
				try {
					if (!board?.cursor) await refresh(); // the stream continues from a full board
					const res = await fetch(`/api/events/${slug}/board/stream`, { headers: { authorization: `Bearer ${key}`, ...(board?.cursor ? { 'last-event-id': board.cursor } : {}) }, signal });
					if (res.status === 401) badKey('That link is no longer valid. Ask the organizer for a new one.');
					else if (res.ok && res.body) {
						streamUp = true;
						const rd = res.body.getReader();
						const dec = new TextDecoder();
						// the server sends a heartbeat every 15 s; 40 s of silence means a dead connection (sleep, lost signal) that never errors by itself
						let dog: ReturnType<typeof setTimeout> | undefined;
						const pet = () => (clearTimeout(dog), (dog = setTimeout(() => void rd.cancel().catch(() => {}), 40000)));
						pet();
						let buf = '';
						for (;;) {
							const { done, value } = await rd.read().finally(pet);
							if (done) break;
							buf += dec.decode(value, { stream: true });
							for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
								const frame = buf.slice(0, i);
								buf = buf.slice(i + 2);
								if (!frame.startsWith('data: ')) continue; // ": hb" heartbeats and ": open"
								try {
									const m = JSON.parse(frame.slice(6));
									if (m.k === 'patch') applyPush(m);
									else if (m.k === 'resync') void refresh();
								} catch {
									void refresh(); // a frame that does not parse: do not guess, fetch the board
								}
							}
						}
						clearTimeout(dog);
					}
				} catch {
					/* dropped: retry below */
				}
				streamUp = false;
			}
			await new Promise((r) => setTimeout(r, 2000));
		}
	}

	// the admin's monitor lists every marshal phone from this; a phone that goes quiet shows as Late, then Offline
	async function beat() {
		if (!key || !name) return;
		try {
			await fetch(`/api/events/${slug}/heartbeat`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
				// the corrected clock: taps are stamped with it, so that is the one the admin should judge
				body: JSON.stringify(marshalBeat({ deviceId, name, station, pending: queue.length, lastTapMs: lastTapAt || null, nowMs: Date.now() + offset }))
			});
		} catch {
			/* no signal: the silence is the message */
		}
	}

	// a marshal's screen must not lock between waves (needs https; skipped where the browser has no wake lock)
	let wakeLock: { release: () => Promise<void> } | null = null;
	async function keepAwake() {
		try {
			if (document.visibilityState === 'visible' && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
		} catch {
			/* battery saver or not allowed: the phone just locks as usual */
		}
	}

	function useKey(k: string) {
		const trimmed = k.trim();
		if (!trimmed) return;
		key = trimmed;
		localStorage.setItem(K_KEY, trimmed);
		err = '';
		void load();
	}

	onMount(() => {
		// this page only: let it reach under the notch / status bar / home indicator, so the safe-area insets it pads
		// with are real numbers (they are 0 without it). The admin and public pages keep the plain viewport
		const vp = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
		const vpWas = vp?.content ?? '';
		if (vp && !vpWas.includes('viewport-fit')) vp.content = `${vpWas}, viewport-fit=cover`;
		deviceId = localStorage.getItem(K_DEVICE) ?? `M-${newDeviceId()}`;
		localStorage.setItem(K_DEVICE, deviceId); // per device, so two marshals at one station never collide
		installed = matchMedia('(display-mode: fullscreen)').matches || matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
		// iPadOS reports itself as a Mac: a Mac with a touch screen is an iPad
		iosBrowser = !installed && (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
		canFull = !installed && !!document.fullscreenEnabled;
		showTip = iosBrowser && !localStorage.getItem(K_TIP);
		// the key travels in the #fragment, which the browser never sends, so it stays out of server logs; ?k= is for links already shared
		const fromUrl = new URLSearchParams(page.url.hash.slice(1)).get('k') ?? page.url.searchParams.get('k');
		if (fromUrl) {
			localStorage.setItem(K_KEY, fromUrl);
			// keep the key out of the address bar, except in an iPhone browser: there Add to Home Screen may copy the address
			// as is, and a Home Screen app starts with empty storage, so without the key in it the app would ask for one
			if (!iosBrowser) replaceState(`/m/${slug}`, {});
		}
		key = fromUrl ?? localStorage.getItem(K_KEY) ?? '';
		name = localStorage.getItem(K_NAME) ?? '';
		stationId = Number(localStorage.getItem(K_STATION)) || null;
		sound = localStorage.getItem(K_SOUND) !== '0';
		online = navigator.onLine;
		// the taps this phone made earlier (a reload still offers Undo on each), the ones not sent yet, and the last board it saw:
		// the runners show at once, and with no signal at all after a reload. prevGuns stays null, so guns fired since then are
		// not announced as new. IndexedDB answers a moment after the first paint, so the first fetch and send wait for it
		void navigator.storage?.persist?.().catch(() => {}); // asks the browser not to clear the saved taps when space runs low
		void loadLocal(slug).then((saved) => {
			queue = [...saved.queue, ...queue];
			mine = { ...saved.mine, ...mine };
			if (saved.board && !board) (board = saved.board.board as Board), (offset = saved.board.offset ?? 0);
			if (!saved.ok) keep(false);
			void load();
			void flush();
		});
		void beat();
		void keepAwake();
		const live = new AbortController();
		void listen(live.signal);
		// with the stream open a full board is only a safety net (every 2 min); without it, every 30 s
		const poll = setInterval(() => (!streamUp || Date.now() - fullAt > 120000) && void refresh(), 30000);
		const push = setInterval(flush, 4000);
		const beats = setInterval(beat, BEAT_MS);
		const clockTick = setInterval(() => (now = Date.now() + offset), 1000);
		const up = () => {
			online = true;
			void flush();
			void refresh();
		};
		// a phone that slept or a tab in the background misses pings: catch up as soon as it is looked at again.
		// The screen lock is released whenever the page is hidden, so it is asked for again
		const wake = () => (document.visibilityState === 'visible' ? (void refresh(), void flush(), void keepAwake()) : saveBoard());
		addEventListener('pagehide', saveBoard);
		document.addEventListener('visibilitychange', wake);
		addEventListener('focus', wake);
		addEventListener('pageshow', wake);
		const down = () => (online = false);
		addEventListener('online', up);
		addEventListener('offline', down);
		const fullChange = () => (isFull = !!document.fullscreenElement);
		document.addEventListener('fullscreenchange', fullChange);
		const offerInstall = (e: Event) => (e.preventDefault(), (installEvt = e as unknown as { prompt: () => Promise<unknown> }));
		addEventListener('beforeinstallprompt', offerInstall);
		return () => {
			if (vp) vp.content = vpWas;
			document.removeEventListener('fullscreenchange', fullChange);
			removeEventListener('beforeinstallprompt', offerInstall);
			live.abort();
			clearInterval(poll);
			clearInterval(push);
			clearInterval(beats);
			clearInterval(clockTick);
			void wakeLock?.release().catch(() => {});
			removeEventListener('online', up);
			removeEventListener('offline', down);
			document.removeEventListener('visibilitychange', wake);
			removeEventListener('focus', wake);
			removeEventListener('pageshow', wake);
			removeEventListener('pagehide', saveBoard);
		};
	});

	// sizes start at a 375 px phone and grow from sm (640) / md (768); `short:` is a phone on its side (layout.css)
	const chipCls = 'h-9 shrink-0 whitespace-nowrap border-2 border-border px-2.5 text-xs font-bold uppercase touch-manipulation sm:h-10 sm:px-3 sm:text-sm';
	// cards: no double-tap zoom or tap delay, a visible press, and off-screen cards skip layout (a 380-runner All list on a cheap phone)
	const cardCls = 'flex min-h-24 min-w-0 flex-col items-start justify-start border-2 border-border p-2.5 text-left touch-manipulation transition-transform active:scale-[0.97] [content-visibility:auto] [contain-intrinsic-size:auto_8rem] sm:min-h-28 sm:p-3';
	const undoBtn = 'h-11 border-2 px-4 font-bold text-foreground uppercase';
	// the notch, status bar and home indicator: the page reaches under them (viewport-fit=cover, set in onMount) and pads them back
	const padX = 'pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))]';
	const bleedX = 'ml-[calc(-1*max(0.75rem,env(safe-area-inset-left)))] mr-[calc(-1*max(0.75rem,env(safe-area-inset-right)))]';
	// time spent at the station: "0:09" fits a phone card where "00:00:09" wrapped
	const dur = (ms: number) => (ms >= 3_600_000 ? hms(ms) : `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`);
	// one status in words, always on screen: is the phone connected, and is anything still waiting to send
	const status = $derived(
		!online
			? { cls: 'bg-finish text-white', text: queue.length ? `Offline · ${queue.length} saved on phone` : 'Offline · taps save on phone' }
			: queue.length
				? { cls: 'bg-checkpoint text-background', text: `Sending ${queue.length}` }
				: { cls: 'bg-start text-background', text: 'Online' }
	);
</script>

<svelte:head>
	<title>Tag runners</title>
	<!-- the page as a Home Screen app: no browser bars when opened from there (the manifest carries the key, see its route) -->
	<link rel="manifest" href="/m/{slug}/manifest.webmanifest{key ? `?k=${encodeURIComponent(key)}` : ''}" />
	<meta name="mobile-web-app-capable" content="yes" />
	<meta name="apple-mobile-web-app-capable" content="yes" />
	<meta name="apple-mobile-web-app-title" content="Marshal" />
	<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
	<meta name="theme-color" content="#101116" />
	<link rel="apple-touch-icon" href="/marshal-icon.svg" />
</svelte:head>

<!-- one runner per row: bib, team and runners, and one big button that says what the next tap does.
     A coloured stripe on the left and the words on the button carry the state, never colour alone. -->
{#snippet row(p: Person, st: Station)}
	{@const ph = phase(p)}
	<!-- the IN: after a WAIT, the tap that ended it; otherwise the arrival -->
	{@const inAt = startHere && st.kind === 'start' ? (groupGun(p.category_id, p.batch_id) ?? 0) : (ins.get(p.bib)?.get(st.id) ?? seen.get(p.bib)?.get(st.id) ?? 0)}
	{@const outAt = outs.get(p.bib)?.get(st.id) ?? 0}
	{@const atStart = startHere && st.kind === 'start'}
	{@const waitAt = waits.get(p.bib)?.get(st.id)}
	{@const waited = waitAt !== undefined && waitAt <= inAt ? waitCredit(waitAt, inAt, waitCfg) : 0}
	{@const ws = ph === 'queued' ? waitStage(waitingSince(p) ?? now) : null}
	{@const dead = ph === 'out' || ph === 'left' || (ph === 'missed' && finished(p))}
	{@const a =
		ph === 'queued'
			? ws!.stage === 'locked'
				? { label: 'Wait', sub: ws!.text, tone: 'border-dashed bg-card text-muted-foreground', stripe: 'var(--checkpoint)' }
				: ws!.stage === 'grace'
					? { label: 'In', sub: ws!.text, tone: 'bg-card', stripe: 'var(--checkpoint)' }
					: { label: 'In', sub: ws!.text, tone: 'bg-checkpoint text-background', stripe: 'var(--checkpoint)' }
			: ph === 'in'
				? { label: 'Out', sub: '', tone: 'bg-start text-background', stripe: 'var(--start)' }
				: ph === 'out'
					? { label: '✓ Out', sub: clock(outAt), tone: 'bg-primary text-primary-foreground', stripe: 'var(--primary)' }
					: ph === 'left'
						? { label: '✓ Left', sub: '', tone: 'bg-primary text-primary-foreground', stripe: 'var(--primary)' }
						: ph === 'missed' && finished(p)
							? { label: '—', sub: '', tone: 'bg-card text-muted-foreground', stripe: 'var(--finish)' }
							: { label: atStart ? 'Not started' : 'Arrived', sub: '', tone: 'bg-card', stripe: ph === 'missed' ? 'var(--finish)' : ph === 'incoming' ? 'var(--checkpoint)' : 'transparent' }}
	<!-- the one line under the name: what has happened here so far -->
	{@const note =
		ph === 'queued'
			? `⏸ Waiting since ${clock(waitingSince(p) ?? now)}`
			: ph === 'in'
				? `${atStart ? 'START' : 'In'} ${clock(inAt)}${waited ? ` · waited ${dur(waited)}` : ''}`
				: ph === 'out'
					? `${atStart ? 'START' : 'In'} ${clock(inAt)} · ${dur(Math.max(0, outAt - inAt))} here${waited ? ` · waited ${dur(waited)}` : ''}`
					: ph === 'left'
						? `In ${clock(inAt)} · read further on`
						: ph === 'missed'
							? finished(p) ? 'Missed here · finished' : 'Missed here'
							: ph === 'incoming'
								? 'Coming here'
								: ''}
	{@const undoK = (ph === 'queued' ? 'wait' : ph === 'in' ? 'in' : ph === 'out' && !locked(p) ? 'out' : null) as Kind | null}
	{@const canUndo = undoK !== null && !!mine[mineKey(p, undoK)] && !mine[mineKey(p, undoK)].voided}
	<div id="r-{p.bib}" class="flex min-h-[4.75rem] items-stretch border-2 border-border bg-card [content-visibility:auto] [contain-intrinsic-size:auto_4.75rem] {flashBib === p.bib ? 'outline outline-4 outline-offset-2 outline-primary' : ''}">
		<span class="w-2 shrink-0" style="background:{a.stripe}" aria-hidden="true"></span>
		<button type="button" onclick={() => tap(p)} disabled={dead} class="flex min-w-0 flex-1 items-center gap-3 py-2 pr-2 pl-3 text-left touch-manipulation active:bg-accent disabled:active:bg-transparent">
			<span class="min-w-[4.5rem] shrink-0 font-display text-3xl leading-none font-black sm:text-4xl">{p.bib}</span>
			<span class="min-w-0 flex-1">
				<span class="block truncate font-bold leading-tight">{p.name}</span>
				{#if p.members?.length}<span class="block truncate text-sm leading-tight text-muted-foreground">{p.members.join(', ')}</span>{/if}
				{#if note}<span class="mt-0.5 block truncate text-xs font-bold uppercase {ph === 'missed' ? 'text-destructive' : ''}">{note}</span>{/if}
			</span>
			<!-- the action: what this tap does, big enough to hit while walking -->
			<span class="flex h-14 w-[6.5rem] shrink-0 flex-col items-center justify-center border-2 border-border px-1 text-center leading-none uppercase sm:w-28 {a.tone}" style={ph === 'queued' && ws!.stage === 'grace' ? 'border-color:var(--checkpoint);border-width:3px' : ''}>
				<span class="font-display text-2xl font-black">{a.label}</span>
				{#if a.sub}<span class="mt-0.5 text-xs font-black tabular-nums">{a.sub}</span>{/if}
			</span>
		</button>
		{#if canUndo}
			<button type="button" onclick={() => undo(p, undoK!)} class="w-14 shrink-0 border-l-2 border-border text-xs font-bold text-muted-foreground uppercase touch-manipulation" aria-label="Undo {LABEL[undoK!]} for {p.bib}">Undo</button>
		{/if}
	</div>
{/snippet}

<main class="min-h-dvh bg-background py-3 {padX}">
	{#if err}<p class="mb-3 border-2 border-destructive p-3 font-bold text-destructive" role="alert">{err}</p>{/if}

	{#if !key}
		<!-- KEY: only shown when the link carried no key and none was stored -->
		<div class="mx-auto mt-10 max-w-md space-y-3 border-2 border-border bg-card p-4">
			<h1 class="font-display text-3xl font-black uppercase">Tag runners</h1>
			<p class="text-muted-foreground">Open the link the organizer sent you, or paste the event key below.</p>
			<Input bind:value={keyInput} placeholder="rk_..." class="h-12 border-2" aria-label="Event key" />
			<Button class="h-12 w-full font-bold uppercase" onclick={() => useKey(keyInput)}>Start</Button>
		</div>
	{:else if !board}
		<p class="mt-10 text-center text-lg font-bold uppercase">Loading…</p>
	{:else if !name}
		<!-- WHO: every tap is stamped with this name so the admin can see who tagged -->
		<div class="mx-auto mt-10 max-w-md space-y-3 border-2 border-border bg-card p-4">
			<h1 class="font-display text-3xl font-black uppercase">Who are you?</h1>
			<p class="text-muted-foreground">Enter your full name. The admin sees it on every runner you tag.</p>
			<Input bind:value={nameInput} placeholder="Full name" class="h-12 border-2" aria-label="Full name" onkeydown={(e) => e.key === 'Enter' && saveName()} />
			<Button class="h-12 w-full font-bold uppercase" onclick={saveName}>Continue</Button>
		</div>
	{:else if !station}
		<!-- STATION: remembered, so a reload goes straight back to work -->
		<div class="mx-auto max-w-2xl space-y-3">
			<h1 class="font-display text-3xl font-black uppercase">Which station are you at?</h1>
			{#if !board.stations.length}<p class="border-2 border-border bg-card p-3 font-bold">This event has no stations yet.</p>{/if}
			<div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
				{#each board.stations.filter((s) => s.kind !== 'start' || board?.startInOut) as s (s.id)}
					<button type="button" onclick={() => pickStation(s.id)} class="{cardCls} bg-card">
						<span class="font-display text-2xl font-black uppercase">{shown(s)}</span>
						<span class="uppercase text-muted-foreground">{s.kind}</span>
					</button>
				{/each}
			</div>
		</div>
	{:else}
		<!-- TAGGING: header on top, the list in batch sections, the four lists in a bar at the bottom (thumb reach) -->
		<div class="mx-auto max-w-[1400px] space-y-3 pb-[calc(6rem+env(safe-area-inset-bottom))] short:pb-[calc(4rem+env(safe-area-inset-bottom))]">
			<!-- stays on screen while scrolling (except on a phone on its side, where it would eat half the height):
			     where you are, whether the phone is connected, the menu, search and filter -->
			<div class="sticky top-0 z-10 -mt-3 {bleedX} space-y-2 border-b-2 border-border bg-background pt-[max(0.75rem,env(safe-area-inset-top))] pb-3 {padX} short:static">
				<div class="flex items-center gap-2">
					<span class="min-w-0 truncate font-display text-2xl leading-none font-black uppercase sm:text-3xl">{shown(station)}</span>
					<span class="shrink-0 font-display text-base font-black sm:text-xl" title="Philippine time">{clock(now)}</span>
					<span class="ml-auto min-w-0 truncate border-2 border-border px-1.5 py-1 text-xs font-bold uppercase sm:px-2 sm:text-sm {status.cls}" role="status">&#9679; {status.text}</span>
					<button type="button" class="size-10 shrink-0 border-2 border-border bg-card text-2xl font-black touch-manipulation sm:size-11" aria-label="Menu" onclick={() => (menuOpen = true)}>&#9776;</button>
				</div>

				<!-- search; the category filter lives in the menu (most marshals see every category), shown here only while on -->
				<div class="flex items-center gap-2">
					<div class="relative min-w-0 flex-1">
						<Input bind:value={qText} placeholder="Search bib or name" class="h-11 border-2 pr-12 text-base sm:h-12" aria-label="Search runners" autocomplete="off" autocapitalize="characters" enterkeyhint="search" />
						{#if qText}<button type="button" aria-label="Clear search" class="absolute inset-y-0 right-0 w-11 text-2xl font-black" onclick={() => (qText = '')}>&#10005;</button>{/if}
					</div>
					{#if catFilter !== null}
						<button type="button" onclick={() => (catFilter = null)} class="{chipCls} h-11 bg-primary text-primary-foreground sm:h-12" aria-label="Show every category">{catById.get(catFilter)?.name ?? ''} &#10005;</button>
					{/if}
				</div>

				{#if waitingNow.length}
					<!-- who is queued right now, from any tab; tap one to jump to their card on Here -->
					<div class="flex min-w-0 items-center gap-2 overflow-x-auto" role="status" aria-label="Waiting runners">
						<span class="shrink-0 bg-checkpoint px-2 py-1.5 text-sm font-black whitespace-nowrap text-background uppercase">&#9208;&#xFE0E; Waiting {waitingNow.length}</span>
						{#each waitingNow as w (w.p.bib)}
							{@const ws = waitStage(w.since)}
							<button type="button" onclick={() => showWaiting(w.p.bib)} class="h-9 shrink-0 border-2 px-2.5 text-sm font-black whitespace-nowrap uppercase touch-manipulation {ws.stage === 'counting' ? 'bg-checkpoint text-background' : 'bg-card'}" style="border-color:var(--checkpoint)">{w.p.bib} &middot; {ws.text}</button>
						{/each}
					</div>
				{/if}
			</div>

			{#if showTip}
				<!-- once per phone: an iPhone browser cannot go fullscreen by itself -->
				<div class="flex items-start gap-3 border-2 border-border bg-card p-3" role="note">
					<p class="flex-1 text-sm"><b class="uppercase">Full screen:</b> tap Share <span aria-hidden="true">&#x2191;&#xFE0E;</span> &rarr; <b>Add to Home Screen</b>, then open <b>Marshal</b> from your Home Screen.</p>
					<button type="button" aria-label="Hide tip" class="h-9 px-2 text-xl font-black" onclick={hideTip}>&#10005;</button>
				</div>
			{/if}

			<!-- what this list is for, in one line -->
			<p class="border-l-4 border-border pl-2.5 text-sm font-black uppercase sm:border-l-8 sm:pl-3 sm:text-lg">{searching ? `Search · ${rows.length} found` : startHere && tab.id === 'here' ? 'Tap a runner when they LEAVE the start → OUT' : startHere && tab.id === 'all' ? 'Every runner. Tap for OUT once their wave has started.' : tab.hint}</p>

			{#if !rows.length}
				<p class="border-2 border-border bg-card p-4 text-lg font-bold">{searching ? 'No runner matches that.' : startHere && tab.id === 'here' ? 'Nobody to send yet. Runners appear when their wave is started in the admin.' : tab.empty}</p>
			{:else}
				{#each sections as s (s.key)}
					{@const gun = groupGun(s.catId, s.batch?.id ?? null)}
					{@const t = groupTally(s.catId, s.batchIds)}
					<section class="space-y-2" aria-label={secTitle(s)}>
						<h2 class="flex flex-wrap items-baseline gap-x-3 border-l-4 pl-2.5 sm:border-l-8 sm:pl-3" style="border-color:{gun !== null ? 'var(--start)' : 'var(--border)'}">
							<span class="font-display text-xl font-black uppercase sm:text-2xl">{secTitle(s)}</span>
							{#if s.batch?.shared}<span class="text-xs font-bold uppercase text-muted-foreground sm:text-sm">{s.cats.map((c) => catById.get(c)?.name ?? '').join(' · ')}</span>{/if}
							<span class="text-xs font-bold uppercase text-muted-foreground sm:text-sm">{gun !== null ? `Go ${clock(gun)}` : 'Not started'} &middot; {t.done}/{t.total} done</span>
						</h2>
						<!-- 2 on a phone, 3 on a phone on its side or a small tablet, 4 on a laptop, 5 on a wide screen -->
						<div class="grid grid-cols-1 gap-1.5 md:grid-cols-2 xl:grid-cols-3">
							{#each s.rows as p (p.bib)}{@render row(p, station)}{/each}
						</div>
					</section>
				{/each}
			{/if}
		</div>

		<!-- the four lists, where the thumb is; each shows how many runners are in it -->
		<nav class="fixed inset-x-0 bottom-0 z-20 border-t-2 border-border bg-card pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]" aria-label="Lists">
			<div class="mx-auto grid max-w-[1400px] {startHere ? 'grid-cols-3' : 'grid-cols-4'}" role="tablist">
				{#each tabs as t (t.id)}
					{@const on = !searching && view === t.id}
					{@const n = counts[t.id]}
					<button
						type="button"
						role="tab"
						aria-selected={on}
						onclick={() => ((view = t.id), (qText = ''), scrollTo({ top: 0 }))}
						class="flex min-h-16 min-w-0 flex-col items-center justify-center gap-0.5 border-r-2 border-border py-2 touch-manipulation last:border-r-0 short:min-h-12 short:flex-row short:gap-2 short:py-1 {on ? 'bg-primary text-primary-foreground' : t.id === 'incoming' && waitingNow.length ? 'bg-checkpoint text-background' : t.id === 'incoming' && n ? 'bg-start text-background' : 'bg-card'}"
					>
						<span class="max-w-full truncate text-[11px] font-bold uppercase sm:text-xs">{t.icon} {t.label}</span>
						<span class="font-display text-2xl leading-none font-black sm:text-3xl">{n}</span>
						<!-- waiting runners stay on Incoming until they are IN: it turns orange and says how many wait -->
						{#if t.id === 'incoming' && waitingNow.length}<span class="max-w-full truncate text-[11px] font-black uppercase sm:text-xs">&#9208;&#xFE0E; {waitingNow.length} waiting</span>{/if}
					</button>
				{/each}
			</div>
		</nav>
	{/if}
</main>


<!-- everything a marshal rarely needs, out of the way of the list -->
<Dialog.Root bind:open={menuOpen}>
	<Dialog.Content>
		<Dialog.Header>
			<Dialog.Title class="font-display text-3xl font-black uppercase">Menu</Dialog.Title>
			<Dialog.Description>{name}{station ? ` · ${shown(station)}` : ''}</Dialog.Description>
		</Dialog.Header>
		<p class="font-bold uppercase">Tap once = <span class="border-2 border-border bg-start px-1 text-background">In</span> &middot; Tap again = <span class="border-2 border-border bg-primary px-1 text-primary-foreground">Out</span></p>
		<div class="grid gap-2">
			<Button variant="outline" class="h-12 border-2 font-bold uppercase" onclick={toggleSound} aria-pressed={sound}>{sound ? 'Sound on · tap to mute' : 'Sound off · tap to turn on'}</Button>
			<Button variant="outline" class="h-12 border-2 font-bold uppercase" onclick={() => ((stationId = null), (menuOpen = false))}>Change station</Button>
			<Button variant="outline" class="h-12 border-2 font-bold uppercase" onclick={changeName}>Change name</Button>
			{#if canFull}<Button variant="outline" class="h-12 border-2 font-bold uppercase" onclick={toggleFull}>{isFull ? 'Exit fullscreen' : 'Fullscreen'}</Button>{/if}
			{#if installEvt}<Button class="h-12 font-bold uppercase" onclick={install}>Install as app</Button>{/if}
			<Button variant="outline" class="h-12 border-2 font-bold uppercase" onclick={() => ((menuOpen = false), (tapsOpen = true))}>My taps ({myTaps.length})</Button>
			<Button variant="outline" class="h-12 border-2 font-bold uppercase" onclick={exportTaps}>Export taps</Button>
			<Button variant="outline" class="h-12 border-2 font-bold uppercase" onclick={() => importInput.click()}>Import taps</Button>
			<input bind:this={importInput} type="file" accept=".json,application/json" class="hidden" onchange={importTaps} />
		</div>
		{#if iosBrowser}
			<p class="border-2 border-border p-3 text-sm"><b class="uppercase">Full screen on iPhone/iPad:</b> tap Share <span aria-hidden="true">&#x2191;&#xFE0E;</span> &rarr; <b>Add to Home Screen</b>, then open <b>Marshal</b> from your Home Screen.</p>
		{/if}
		{#if cats.length > 1}
			<!-- only for a marshal who handles one category; every category is the default -->
			<div class="space-y-1.5">
				<p class="text-sm font-bold uppercase">Show category</p>
				<div class="flex flex-wrap gap-2" role="group" aria-label="Category filter">
					<button type="button" aria-pressed={catFilter === null} onclick={() => ((catFilter = null), (menuOpen = false))} class="{chipCls} h-11 {catFilter === null ? 'bg-primary text-primary-foreground' : 'bg-card'}">All</button>
					{#each cats as c (c.id)}
						<button type="button" aria-pressed={catFilter === c.id} onclick={() => ((catFilter = c.id), (menuOpen = false))} class="{chipCls} h-11 {catFilter === c.id ? 'bg-primary text-primary-foreground' : 'bg-card'}">{c.name}</button>
					{/each}
				</div>
			</div>
		{/if}
		<p class="text-sm text-muted-foreground">This phone: {deviceId}</p>
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={tapsOpen}>
	<Dialog.Content class="flex max-h-[90dvh] flex-col">
		<Dialog.Header>
			<Dialog.Title class="font-display text-3xl font-black uppercase">My taps</Dialog.Title>
			<Dialog.Description>Saved on this phone · {queue.length ? `${queue.length} waiting to send` : 'all sent'}</Dialog.Description>
		</Dialog.Header>
		{#if myTaps.length}
			<ul class="-mx-1 divide-y-2 divide-border overflow-y-auto border-2 border-border">
				{#each myTaps as { t, name: n, sent } (mineKeyOf(t))}
					<li class="flex items-center gap-2 px-2 py-2 {t.voided ? 'text-muted-foreground line-through' : ''}">
						<span class="w-14 shrink-0 font-bold uppercase">{t.out ? 'Out' : t.wait ? 'Wait' : 'In'}</span>
						<span class="min-w-0 flex-1 truncate"><b>{t.bib}</b>{n ? ` ${n}` : ''}<span class="block text-xs text-muted-foreground no-underline">{phTime(t.read_at_ms)} · {t.station}{t.voided ? ' · undone' : ''}</span></span>
						<span class="shrink-0 border-2 border-border px-1 text-xs font-bold uppercase {sent ? 'bg-start text-background' : 'bg-checkpoint text-background'}">{sent ? 'Sent' : 'Waiting'}</span>
					</li>
				{/each}
			</ul>
		{:else}
			<p class="text-muted-foreground">No taps on this phone yet.</p>
		{/if}
	</Dialog.Content>
</Dialog.Root>

<Toaster position="top-center" />

<AlertDialog.Root open={!!ask} onOpenChange={(o) => !o && (ask = null)}>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Title>{ask?.title}</AlertDialog.Title>
			<AlertDialog.Description>{ask?.body}</AlertDialog.Description>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel class="h-12 font-bold uppercase">Cancel</AlertDialog.Cancel>
			<AlertDialog.Action class="h-12 font-bold uppercase" onclick={() => {
					// Action does not close the dialog by itself (only Cancel does): close it first, then do the thing
					const run = ask?.run;
					ask = null;
					run?.();
				}}>{ask?.action}</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
