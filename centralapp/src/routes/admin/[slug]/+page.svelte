<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import * as Table from '$lib/components/ui/table/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import * as Dialog from '$lib/components/ui/dialog/index.js';
	import AwardsEditor from '$lib/components/AwardsEditor.svelte';
	import PhotoUpload from '$lib/components/PhotoUpload.svelte';
	import CourseEditor from '$lib/components/CourseEditor.svelte';
	import RouteEditor from '$lib/components/RouteEditor.svelte';
	import ProgressTable from '$lib/components/ProgressTable.svelte';
	import { groupTally, byCategory } from '$lib/tally';
	import { onMount, tick } from 'svelte';
	import { toast } from 'svelte-sonner';
	import QRCode from 'qrcode';
	import { Toaster } from '$lib/components/ui/sonner/index.js';
	import { invalidateAll } from '$app/navigation';
	import { ago, hms, phTime } from '$lib/time';
	import { fmt, genderLabel, teamAge, teamGender } from '$lib/results';
	import { resolveOptions } from '$lib/awardcfg';
	import { countRunners, epcToCard } from '$lib/runners';
	import { headcount } from '$lib/headcount';
	import { sourceLabel } from '$lib/readtrail';
	import { finishAt, localDay } from '$lib/time';
	import { readiness } from '$lib/readiness';
	import { stillOut } from '$lib/progress';
	import { shrinkImage } from '$lib/image';
	import { deserialize } from '$app/forms';
	import { monitor } from '$lib/monitor.svelte';
	import { bestLink, clockWarning, linkState, type Link } from '$lib/heartbeat';

	let { data, form } = $props();
	// the left menu picks the section with ?tab=...
	const sections = ['participants', 'categories', 'starts', 'stations', 'route', 'progress', 'results', 'awards', 'reads', 'tally', 'bibs', 'marshal', 'release', 'count', 'data', 'connect', 'ready', 'sweep'];
	const titles: Record<string, string> = { participants: 'Participants', categories: 'Categories', starts: 'Starts', stations: 'Stations', route: 'Route & map', progress: 'Progress', results: 'Results', awards: 'Awards', reads: 'Reads', tally: 'Tally sheets', bibs: 'Bib list', marshal: 'Marshal tap list', release: 'Wave release tally', count: 'Headcount', data: 'Station data', connect: 'Connect stations', ready: 'Race-day check', sweep: 'Still on course' };
	// Progress page: the finish/checkpoint time override panel for one runner
	// station 0 = the finish; else a checkpoint id from cps (Progress page only)
	let ovr = $state<{ bib: string; name: string; at: string; day: string; start: number | null; station: number; dir: 'in' | 'out'; finishAt: number | null; finishId: number | null; finishOut: number | null; cps: { id: number; name: string; at: number | null; out: number | null }[] } | null>(null);
	let ovrBy = $state(typeof localStorage === 'undefined' ? '' : (localStorage.getItem('nv.admin.name') ?? ''));
	let ovrReason = $state('');
	let ovrFile = $state<File | null>(null);
	let ovrErr = $state('');
	let ovrBusy = $state(false);
	const overrideOf = (bib: string) => data.overrides.find((o) => o.bib === bib);
	// the current check-out (marshal OUT) time at course station i, and the finish station's id + OUT, for the override dialog
	const outOf = (r: { at: (number | null)[]; dwell?: (number | null | undefined)[] }, i: number) => (r.at[i] != null && r.dwell?.[i] != null ? r.at[i]! + r.dwell[i]! : null);
	const finishOf = (course: { id: number; kind: string }[], r: { at: (number | null)[]; dwell?: (number | null | undefined)[] }) => {
		const i = course.findIndex((s) => s.kind === 'finish');
		return { finishId: i < 0 ? null : course[i].id, finishOut: i < 0 ? null : outOf(r, i) };
	};
	// Progress page: the time penalty (added) or wait time (taken off) for one runner or team; one dialog for both
	let pen = $state<{ kind: 'penalty' | 'wait'; bib: string; name: string; minutes: string; note: string } | null>(null);
	let penErr = $state('');
	let penBusy = $state(false);
	function openPenalty(r: { bib: string; name: string }, kind: 'penalty' | 'wait' = 'penalty') {
		const p = data.participants.find((x) => x.bib === r.bib);
		const ms = Number((kind === 'wait' ? p?.wait_ms : p?.penalty_ms) ?? 0);
		pen = { kind, bib: r.bib, name: r.name, minutes: ms ? String(Math.round((ms / 60000) * 100) / 100) : '', note: (kind === 'wait' ? p?.wait_note : p?.penalty_note) ?? '' };
		penErr = '';
	}
	async function savePenalty(clear = false) {
		if (!pen) return;
		penBusy = true;
		penErr = '';
		try {
			const fd = new FormData();
			fd.set('kind', pen.kind);
			fd.set('bib', pen.bib);
			fd.set('minutes', clear ? '0' : String(pen.minutes ?? '').trim() || '0');
			fd.set('note', clear ? '' : pen.note);
			const r = await fetch('?tab=progress&/setPenalty', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const res = deserialize(await r.text());
			if (res.type !== 'success') return (penErr = (res.type === 'failure' && (res.data as { error?: string })?.error) || `Could not save the ${pen.kind === 'wait' ? 'wait time' : 'penalty'}.`);
			pen = null;
			await invalidateAll();
		} finally {
			penBusy = false;
		}
	}
	// the runner's start (gun or own), so a finish after midnight lands on the right day
	const startOfBib = (bib: string) => data.progressData.flatMap((c) => c.progress).find((r) => r.bib === bib)?.start ?? null;
	function openOverride(r: { bib: string; name: string; finishAt: number | null; finishId?: number | null; finishOut?: number | null; cps?: { id: number; name: string; at: number | null; out: number | null }[] }) {
		ovr = { bib: r.bib, name: r.name, day: '', at: '', start: startOfBib(r.bib), station: 0, dir: 'in', finishAt: r.finishAt, finishId: r.finishId ?? null, finishOut: r.finishOut ?? null, cps: r.cps ?? [] };
		pickOvrStation(0);
		ovrReason = '';
		ovrFile = null;
		ovrErr = '';
	}
	// fill the date/time fields from the picked station's current time
	function pickOvrStation(id: number, dir = ovr?.dir ?? 'in') {
		if (!ovr) return;
		const cp = ovr.cps.find((c) => c.id === id);
		const cur = dir === 'out' ? (id ? (cp?.out ?? null) : ovr.finishOut) : id ? (cp?.at ?? null) : ovr.finishAt;
		ovr.dir = dir;
		// the day: the current time there, else the start day, else today; the date field shows it and can be changed
		const ref = cur ?? ovr.start ?? Date.now();
		const local = new Date(ref - new Date(ref).getTimezoneOffset() * 60000).toISOString();
		ovr.station = id;
		ovr.day = local.slice(0, 10);
		ovr.at = cur ? local.slice(11, 23) : '';
		ovrErr = '';
	}
	// what will be saved: a time at or before the start moves to the next day
	const ovrMs = $derived(ovr && ovr.at && ovr.day ? finishAt(ovr.day, ovr.at, ovr.start) : NaN);
	async function saveOverride() {
		if (!ovr) return;
		const ms = ovrMs;
		if (!Number.isFinite(ms)) return (ovrErr = 'Enter the date and time.');
		ovrBusy = true;
		ovrErr = '';
		try {
			const fd = new FormData();
			fd.set('bib', ovr.bib);
			fd.set('finish_ms', String(ms));
			fd.set('reason', ovrReason);
			fd.set('by', ovrBy);
			if (ovrFile) fd.set('photo', await shrinkImage(ovrFile), 'proof.jpg');
			const station = ovr.station || (ovr.dir === 'out' ? ovr.finishId : 0);
			if (station) fd.set('station', String(station));
			fd.set('dir', ovr.dir);
			const r = await fetch(station ? '?tab=progress&/setCheckpointTime' : '?tab=results&/setFinishOverride', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const res = deserialize(await r.text());
			if (res.type !== 'success') return (ovrErr = (res.type === 'failure' && (res.data as { error?: string })?.error) || 'Could not save the override.');
			try { localStorage.setItem('nv.admin.name', ovrBy.trim()); } catch { /* private mode */ }
			ovr = null;
			await invalidateAll();
		} catch {
			ovrErr = 'That file could not be read as a photo.';
		} finally {
			ovrBusy = false;
		}
	}
	async function clearOverride() {
		if (!ovr) return;
		ovrBusy = true;
		ovrErr = '';
		try {
			const fd = new FormData();
			fd.set('bib', ovr.bib);
			const r = await fetch('?tab=progress&/clearFinishOverride', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			if (deserialize(await r.text()).type !== 'success') return (ovrErr = 'Could not remove the override.');
			ovr = null;
			await invalidateAll();
		} finally {
			ovrBusy = false;
		}
	}
	const levelName = { checkpoints: 'Results pending', released: 'Released' } as const;
	// The live-board buttons answer at once: the new level shows immediately and is saved in the background,
	// then the real value from the server replaces it (or the change is rolled back with a message).
	let relOpt = $state<Record<string, string | null>>({}); // `c<id>` / `b<id>` -> level, pending
	let relMsg = $state('');
	const catLevel = (id: number) => relOpt[`c${id}`] ?? data.categories.find((c) => c.id === id)?.release ?? 'checkpoints';
	const batchLevel = (b: { id: number; release: string | null }) => (`b${b.id}` in relOpt ? relOpt[`b${b.id}`] : b.release);
	const runnerLevel = (p: { id: number; release: string | null }) => (`p${p.id}` in relOpt ? relOpt[`p${p.id}`] : p.release);
	const allLevel = $derived.by(() => {
		const lv = new Set(data.categories.map((c) => catLevel(c.id)));
		const overridden = data.batches.some((b) => batchLevel(b) !== null);
		return lv.size === 1 && !overridden ? [...lv][0] : null;
	});
	// Another reload (the live push) can finish with the old value before ours lands; dropping the clicked level then
	// flashed the old one back for a moment. So each clicked level is dropped only once the page data agrees with it.
	$effect(() => {
		const keep = Object.entries(relOpt).filter(([k, v]) =>
			k[0] === 'c'
				? data.categories.find((c) => c.id === Number(k.slice(1)))?.release !== v
				: ((k[0] === 'p' ? data.participants : data.batches).find((x: { id: number }) => x.id === Number(k.slice(1)))?.release ?? null) !== v
		);
		if (keep.length !== Object.keys(relOpt).length) relOpt = Object.fromEntries(keep);
	});
	// in-page replacement for the browser's confirm(): `run` happens only when the organizer presses the button
	let ask = $state<{ title: string; text: string; ok: string; run: () => void } | null>(null);
	// Progress ⋯ menu > Remove wait: one dialog listing every station where the runner has a marshal WAIT (its WAIT tap is voided, so that time counts again)
	let rmWait = $state<{ bib: string; name: string; list: { id: number; name: string; ms: number }[] } | null>(null);
	let rmWaitBusy = $state(false);
	const openRemoveWait = (r: { bib: string; name: string; waits?: (number | null)[] }, course: { id: number; name: string }[]) =>
		(rmWait = { bib: r.bib, name: r.name, list: course.flatMap((s, i) => (r.waits?.[i] != null ? [{ id: s.id, name: s.name, ms: r.waits[i]! }] : [])) });
	async function removeWaits(ids: number[]) {
		if (!rmWait || rmWaitBusy) return;
		const w = rmWait;
		rmWaitBusy = true;
		try {
			for (const id of ids) {
				const fd = new FormData();
				fd.set('bib', w.bib);
				fd.set('station', String(id));
				const res = deserialize(await (await fetch('?tab=progress&/removeWait', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } })).text());
				if (res.type !== 'success') return void toast.error((res.type === 'failure' && (res.data as { error?: string })?.error) || 'Could not remove the wait.');
				w.list = w.list.filter((s) => s.id !== id);
			}
			toast.success(`${ids.length === 1 ? 'Wait' : `${ids.length} waits`} removed for ${w.bib}.`);
			if (!w.list.length) rmWait = null;
		} finally {
			rmWaitBusy = false;
			await invalidateAll();
		}
	}
	// a single runner's Release is one deliberate click on their row, so it does not ask
	const setRelease = (scope: 'all' | 'category' | 'batch' | 'wave' | 'runner', id: number, level: string) =>
		level === 'released' && scope !== 'runner'
			? (ask = { title: 'Release results?', text: 'Show these results on the public live board?', ok: 'Release', run: () => void saveRelease(scope, id, level) })
			: void saveRelease(scope, id, level);
	// a shared wave is one batch per category: the wave's own batch ids, or just this one
	const waveIds = (id: number): number[] => {
		const w = data.batches.find((x: { id: number }) => x.id === id);
		return w?.shared ? data.batches.filter((x: { shared: boolean; name: string }) => x.shared && x.name === w.name).map((x: { id: number }) => x.id) : [id];
	};
	async function saveRelease(scope: 'all' | 'category' | 'batch' | 'wave' | 'runner', id: number, level: string) {
		const before = relOpt;
		if (scope === 'all') {
			relOpt = {
				...Object.fromEntries(data.categories.map((c) => [`c${c.id}`, level])),
				...Object.fromEntries(data.batches.map((b) => [`b${b.id}`, null])),
				...Object.fromEntries(data.participants.filter((p) => p.release !== null).map((p) => [`p${p.id}`, null]))
			};
		} else if (scope === 'wave') relOpt = { ...relOpt, ...Object.fromEntries(waveIds(id).map((x) => [`b${x}`, level === 'inherit' ? null : level])) };
		else relOpt = { ...relOpt, [`${scope === 'batch' ? 'b' : scope === 'runner' ? 'p' : 'c'}${id}`]: level === 'inherit' ? null : level };
		relMsg = 'Saving…';
		try {
			const fd = new FormData();
			fd.set('scope', scope);
			fd.set('id', String(id));
			fd.set('level', level);
			const r = await fetch('?tab=progress&/setRelease', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const res = deserialize(await r.text());
			if (res.type !== 'success') throw new Error((res.type === 'failure' && (res.data as { error?: string })?.error) || 'Could not save');
			await invalidateAll(); // the clicked level stays shown until the reloaded data carries it (see the effect below)
			relMsg = 'Live board updated ✓';
		} catch (err) {
			relOpt = before;
			relMsg = `Not saved: ${err instanceof Error ? err.message : 'try again'}`;
		}
	}
	let progCat = $state<number | null>(null); // Progress page: which category is shown
	let stEdit = $state<number | null>(null); // Stations page: the station being edited
	let catSel = $state<number | null>(null); // Categories page: which category is shown
	const catShown = $derived(data.categories.find((c) => c.id === catSel) ?? data.categories[0]);
	// Starts page: tick runners of one category -> next wave; each wave is started and released on its own
	let stCat = $state<number | null>(null);
	const stShown = $derived(data.categories.find((c) => c.id === stCat) ?? data.categories[0]);
	// "All categories" view: a shared wave (same number in several categories) is one card with every runner in it
	let stAll = $state<boolean | null>(null); // null = on when a schedule import made shared waves
	const stAllOn = $derived(stAll ?? data.batches.some((b) => b.shared));
	let stGrp = $state<string | null>(null);
	const stGroups = $derived.by(() => {
		const m = new Map<string, { key: string; name: string; ids: number[]; gun_ms: number | string | null; out_ms: number | string | null }>();
		for (const b of data.batches) {
			const key = b.shared ? `w${b.name}` : `b${b.id}`;
			const g = m.get(key);
			if (g) g.ids.push(b.id);
			else m.set(key, { key, name: b.name, ids: [b.id], gun_ms: b.gun_ms, out_ms: b.out_ms });
		}
		const num = (n: string) => (/^[0-9]+$/.test(n) ? Number(n) : 1e9);
		return [...m.values()]
			.map((g) => ({ ...g, members: data.participants.filter((p) => g.ids.includes(p.batch_id ?? -1)) }))
			.sort((a, z) => num(a.name) - num(z.name) || a.name.localeCompare(z.name));
	});
	const stGrpShown = $derived(stGroups.find((g) => g.key === stGrp) ?? stGroups[0]);
	let stShowTeams = $state(false); // All view: full team cards instead of the compact wave chips
	let schedOpen = $state(data.batches.length === 0); // the import card is only open by default while there are no waves
	// the Next wave bar: the lowest-numbered wave with runners that has not started, and the last one that did
	const nextWave = $derived(stGroups.find((g) => !g.gun_ms && g.members.length));
	const lastStarted = $derived([...stGroups].reverse().find((g) => g.gun_ms));
	// Undo of a Start from the Next wave bar: the same Reset the wave panel has (a shared wave resets in every category)
	async function undoStart(id: number) {
		const fd = new FormData();
		fd.set('kind', 'batch');
		fd.set('id', String(id));
		await fetch('?tab=starts&/clearGun', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
		await invalidateAll();
	}
	let stQ = $state('');
	let schedText = $state(''); // pasted start schedule (Starts tab)
	let schedFiles = $state(0); // how many schedule files are chosen
	let schedInput = $state<HTMLInputElement>(); // to clear the chosen files after an import
	let picked = $state<number[]>([]);
	const stFree = $derived.by(() => {
		const words = stQ.toLowerCase().split(/\s+/).filter(Boolean);
		return data.participants.filter((p) => p.category_id === stShown?.id && !p.batch_id && words.every((w) => `${p.bib} ${p.name}`.toLowerCase().includes(w)));
	});
	let rmTarget = $state<{ id: number; bib: string; name: string; batch: string } | null>(null); // runner waiting for "remove from batch?" confirmation
	let stBatch = $state<number | null>(null); // which batch tab is open
	const stBatches = $derived(data.batches.filter((b) => b.category_id === stShown?.id));
	const stBatchShown = $derived(stBatches.find((b) => b.id === stBatch) ?? stBatches[0]);
	const stNext = $derived(Math.max(0, ...data.batches.filter((b) => b.category_id === stShown?.id).map((b) => Number(b.name) || 0)) + 1);
	const stateOf = $derived(new Map(data.progressData.flatMap((c) => c.progress.map((r) => [r.bib, r.state] as const))));
	const countStates = (bibs: string[]) => {
		const s = bibs.map((b) => stateOf.get(b));
		return { finished: s.filter((x) => x === 'finished').length, course: s.filter((x) => x === 'on-course').length, waiting: s.filter((x) => x !== 'finished' && x !== 'on-course').length };
	};
	let awardsView = $state<'list' | 'settings'>('list'); // Awards page: the winners list or the settings
	let resSel = $state<number | 'all' | null>(null); // Results / Award list: which category is shown
	const resShown = $derived(resSel === 'all' ? data.resultsData : data.resultsData.filter((c) => c.id === (resSel ?? data.resultsData[0]?.id)));
	let progBatch = $state<'all' | 'none' | number>('all'); // Progress page: which batch of that category
	let printing = $state(false); // Progress print: show every row, not the 20 on screen
	async function printProgress() {
		printing = true;
		await tick();
		window.print();
		printing = false;
	}
	const progBatches = $derived(data.batches.filter((b) => b.category_id === progShown?.id));
	// the shown category's runners, narrowed to one wave when picked
	const progRows = $derived.by(() => {
		const rows = progShown?.progress ?? [];
		if (progBatch === 'all' || !progBatches.length) return rows;
		const batchOf = new Map(data.participants.map((p) => [p.bib, p.batch_id]));
		return rows.filter((r) => (batchOf.get(r.bib) ?? null) === (progBatch === 'none' ? null : progBatch));
	});
	// Progress search: bib, name or a team member's name; narrows the table only (the counts stay for the whole category/batch)
	let progQ = $state('');
	const progTableRows = $derived.by(() => {
		const words = progQ.toLowerCase().split(/\s+/).filter(Boolean);
		if (!words.length) return progRows;
		const members = new Map(data.participants.map((p) => [p.bib, (p.members ?? []).map((m: { name: string }) => m.name).join(' ')]));
		return progRows.filter((r) => {
			const hay = `${r.bib} ${r.name} ${members.get(r.bib) ?? ''}`.toLowerCase();
			return words.every((w) => hay.includes(w));
		});
	});
	// with All waves picked, a Wave column says which batch each runner is in
	const progBatchCol = $derived.by(() => {
		if (progBatch !== 'all' || !progBatches.length) return undefined;
		const name = new Map(data.participants.filter((p) => p.category_id === progShown?.id).map((p) => [p.bib, progBatches.find((b) => b.id === p.batch_id)?.name ?? null]));
		return (bib: string) => name.get(bib) ?? null;
	});
	const progShown = $derived(data.progressData.find((c) => c.id === progCat) ?? data.progressData[0]);
	const tab = $derived(sections.includes(page.url.searchParams.get('tab') ?? '') ? page.url.searchParams.get('tab')! : 'participants');
	let now = $state(Date.now());
	onMount(() => {
		const tick = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(tick);
	});

	// Starts and Categories follow batches rolled and started from the live board's Start view without a reload
	$effect(() => {
		if (tab !== 'starts' && tab !== 'categories') return;
		let t: ReturnType<typeof setTimeout>;
		const es = new EventSource(`/e/${data.event.slug}/stream`);
		es.onmessage = () => (clearTimeout(t), (t = setTimeout(() => void invalidateAll(), 500)));
		return () => (clearTimeout(t), es.close());
	});

	// what the page loaded, unless a live push has something newer
	const laptops = $derived(monitor.laptops ?? data.laptops);
	// marshal phones send the same heartbeat as the laptops (app_version 'marshal'); the Station data tab lists them apart
	const marshalPhones = $derived(laptops.filter((l: any) => l.app_version === 'marshal'));
	const stationLaptops = $derived(laptops.filter((l: any) => l.app_version !== 'marshal'));
	const sd = $derived(monitor.stationData ?? data.stationData);
	$effect(() => {
		data; // a reload (after any form) replaces the live snapshot so nothing stale lingers
		monitor.laptops = null;
		monitor.stationData = null;
	});

	// the live monitor feed itself runs in admin/+layout.svelte, so every event page (and the sidebar) stays current

	// which laptops serve a station (by name), and the best link among them
	const linkOf = (stationName: string): Link =>
		bestLink(laptops.filter((l: any) => l.payload?.stations?.some((x: any) => x.name.toLowerCase() === stationName.toLowerCase())).map((l: any) => linkState(l.last_seen_ms, now)));
	const linkWho = (stationName: string) =>
		laptops.filter((l: any) => l.payload?.stations?.some((x: any) => x.name.toLowerCase() === stationName.toLowerCase())).map((l: any) => l.laptop_name).join(', ');
	const linkColor = (l: Link) => (l === 'online' ? 'var(--start)' : l === 'late' ? 'var(--checkpoint)' : l === 'offline' ? 'var(--finish)' : 'transparent');
	const linkWords: Record<Link, string> = { online: 'Online', late: 'Late', offline: 'Offline', never: 'No laptop yet' };
	// Race-day check: recomputed as laptops come and go
	const checks = $derived(
		readiness({ published: data.event.published, stations: data.stations, laptops, categories: data.categories, participants: data.participants, readsTotal: (sd?.stations ?? []).reduce((n: number, s: any) => n + s.total, 0), firstReadMs: (sd?.stations ?? []).reduce((m: number | null, s: any) => (s.first_read_ms != null && (m === null || Number(s.first_read_ms) < m) ? Number(s.first_read_ms) : m), null) }, now)
	);
	const checkColor = { ok: 'var(--start)', warn: 'var(--checkpoint)', fail: 'var(--finish)' };
	// Still on course: for the sweeper, optionally one category
	let sweepCat = $state<number | 'all'>('all');
	const sweep = $derived(stillOut(data.progressData.filter((c) => sweepCat === 'all' || c.id === sweepCat)));
	const SILENT_MS = 30 * 60_000; // longer than this since the last read is highlighted
	// search + category filter for the Participants list
	let search = $state('');
	let catFilter = $state(''); // '' = all, 'none' = no category, else a category id
	let genderFilter = $state(''); // '' = all, else M | F | X (judged like the awards: a team with men and women is X)
	let ageFilter = $state(''); // '' = all, else an age group label of the chosen category
	// the chosen category's award age groups; all categories = the event's default brackets
	const ageGroups = $derived(resolveOptions(data.awards, data.awards.config, Number(catFilter) || 0).groups);
	const ageGroup = $derived(ageGroups.find((g) => g.label === ageFilter));
	const filtered = $derived.by(() => {
		const words = search.toLowerCase().split(/\s+/).filter(Boolean);
		return data.participants.filter((p) => {
			if (catFilter === 'none' ? p.category_id !== null : catFilter !== '' && String(p.category_id) !== catFilter) return false;
			if (genderFilter && teamGender(p) !== genderFilter) return false;
			if (ageGroup) {
				const age = teamAge(p);
				if (age === null || age < ageGroup.min || age > ageGroup.max) return false;
			}
			const hay = `${p.bib} ${p.name} ${p.members?.map((m: { name: string; tag: string }) => `${m.name} ${m.tag}`).join(' ') ?? ''} ${p.tag} ${p.category ?? ''} ${p.gender === 'M' ? 'male men' : p.gender === 'F' ? 'female women' : ''} ${p.age ?? ''}`.toLowerCase();
			return words.every((w) => hay.includes(w)); // every word must match somewhere, so "maria 10k" narrows
		}).sort((a, b) => a.bib.localeCompare(b.bib, undefined, { numeric: true }));
	});
	const filtering = $derived(search.trim() !== '' || catFilter !== '' || genderFilter !== '' || !!ageGroup);
	let importMode = $state<'bibs' | 'csv' | 'one' | 'tags'>('bibs');
	let importOpen = $state(false);
	let importError = $state('');
	// success closes the dialog (the page shows the result banner); a failure stays open with its message inside
	const importEnhance = () => async ({ result, update }: { result: { type: string; data?: { error?: string } }; update: () => Promise<void> }) => {
		await update();
		importError = result.type === 'failure' ? (result.data?.error ?? 'Import failed') : '';
		if (result.type === 'success') importOpen = false;
	};
	let editing = $state<number | null>(null);
	let addrIdx = $state(0);
	let copied = $state('');

	const field = 'h-11 w-full border-2 border-border bg-card px-3';
	const lbl = 'font-bold tracking-wide uppercase';
	const small = 'border-2 border-border bg-card font-bold uppercase hover:bg-accent';
	// <input type="datetime-local"> wants local "YYYY-MM-DDTHH:MM:SS"
	const localInput = (ms: number | string | null) => {
		const d = new Date(ms ? Number(ms) : Date.now());
		return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
	};
	const whenText = (ms: number | string) => new Date(Number(ms)).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' });
	// the typed time travels as epoch ms, so the server never guesses a timezone
	// what the organizer typed in a start-time field, kept until saved: Starts/Categories reload on every read or heartbeat,
	// and that reload used to put the saved (or, not started, the current) time back into the field mid-typing
	let gunDraft = $state<Record<string, string>>({});
	const typedTime = ({ formData, cancel }: { formData: FormData; cancel: () => void }) => {
		const t = new Date(String(formData.get('at'))).getTime();
		if (!Number.isFinite(t)) return cancel();
		formData.set('ms', String(t));
		const key = `${formData.get('kind')}${formData.get('id')}`;
		return async ({ result, update }: { result: { type: string }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: false }); // keep the typed time in the field
			if (result.type === 'success') delete gunDraft[key]; // saved: the field follows the stored start again
		};
	};
	// the Reset button asks first, then submits its own form
	const confirmReset = (label: string, e: MouseEvent) => {
		const form = (e.currentTarget as HTMLElement).closest('form');
		ask = { title: 'Reset start?', text: `Reset the start of ${label}? It goes back to Not started. Reads are kept.`, ok: 'Reset', run: () => form?.requestSubmit() };
	};
	// Delete wave asks first too; a started wave's runners lose its start time and fall back to the category's
	const confirmDeleteBatch = (label: string, n: number, started: boolean, e: MouseEvent) => {
		const form = (e.currentTarget as HTMLElement).closest('form');
		const who = n ? `Its ${n} runner${n === 1 ? '' : 's'} go back to no wave.` : 'It has no runners.';
		ask = { title: 'Delete wave?', text: `Delete ${label}? ${who}${started ? ' It has started: its runners will be timed from the category start instead.' : ''}`, ok: 'Delete', run: () => form?.requestSubmit() };
	};
	// any one-click action that is hard to undo asks first, then submits its own form
	const confirmSubmit = (title: string, text: string, ok: string, e: MouseEvent) => {
		const form = (e.currentTarget as HTMLElement).closest('form');
		ask = { title, text, ok, run: () => form?.requestSubmit() };
	};
	// the typed read time travels as epoch ms, so the server never guesses a timezone; empty = now
	const manualTime = ({ formData, cancel }: { formData: FormData; cancel: () => void }) => {
		const typed = String(formData.get('time') ?? '');
		if (typed) {
			const t = new Date(typed).getTime();
			if (!Number.isFinite(t)) return cancel();
			formData.set('ms', String(t));
		}
		formData.delete('time');
	};
	// a duplicate name is not an error, but nothing was added: say so
	$effect(() => {
		if (form?.warning) toast.warning(form.warning);
	});
	// Wave release tally: 0.45in rows on A4 (0.5in margins). Chrome fits 22 on one page; 21 leaves room for other browsers' margins
	const RELEASE_ROWS_A4 = 21;
	let releaseRows = $state(RELEASE_ROWS_A4);
	let bibView = $state<'batch' | 'category'>('batch');
	const printTab = $derived(['tally', 'bibs', 'marshal', 'release', 'count'].includes(tab));
	// categories left out of the Tally sheets / Bib list printout (empty = print all)
	let printCats = $state<string[]>([]);
	const printable = $derived(data.categories.filter((c) => !printCats.includes(c.name)));
	const kindColor = (k: string) => (k === 'start' ? 'var(--start)' : k === 'finish' ? 'var(--finish)' : 'var(--checkpoint)');

	const addr = $derived(data.addresses[addrIdx]);
	const baseUrl = $derived(data.publicUrl ?? (addr ? `http://${addr.ip}:${data.port}` : `http://<this laptop's IP>:${data.port}`));
	const code = $derived(data.apiKey ? `RC1|${baseUrl}|${data.event.slug}|${data.apiKey}` : '');
	const marshalUrl = $derived(data.apiKey ? `${baseUrl}/m/${data.event.slug}#k=${data.apiKey}` : '');
	let marshalQr = $state('');
	$effect(() => {
		const url = marshalUrl;
		if (!url) return void (marshalQr = '');
		QRCode.toDataURL(url, { margin: 2, width: 320 }).then((u) => url === marshalUrl && (marshalQr = u));
	});

	async function copy(label: string, text: string) {
		try {
			await navigator.clipboard.writeText(text);
			copied = label;
			setTimeout(() => (copied = ''), 1800);
		} catch {
			copied = 'Select the text and press Ctrl+C';
		}
	}

	const closeOnSave = () => async ({ result, update }: { result: { type: string }; update: () => Promise<void> }) => {
		await update();
		if (result.type === 'success') editing = null;
	};
</script>

{#snippet gunControls(kind: 'category' | 'batch', id: number, gun: number | string | null, label: string, out: number | string | null = null)}
	{@const fromRead = gun ? null : data.readGuns[`${kind === 'batch' ? 'b' : 'c'}${id}`]}
	{#if fromRead}
		<span class="text-sm font-bold text-destructive uppercase" role="alert" title="Nobody pressed Start, so times count from the earliest read at the Start station. If that was a test scan, set the real start time.">Clock running from first Start read {whenText(fromRead)}. Set the real time</span>
	{:else}
		<span class="text-sm font-bold uppercase {gun ? '' : 'text-muted-foreground'}">{gun ? `${data.startInOut ? 'IN' : 'Started'} ${whenText(gun)}` : 'Not started'}</span>
	{/if}
	{#if gun}
		<form method="POST" action="?tab={tab}&/clearGun" use:enhance>
			<input type="hidden" name="kind" value={kind} />
			<input type="hidden" name="id" value={id} />
			<Button type="button" onclick={(e) => confirmReset(label, e)} variant="outline" size="sm" class={small} title="Back to not started, so Start can be pressed again" aria-label="Reset start of {label}">Reset</Button>
		</form>
	{:else}
		<form method="POST" action="?tab={tab}&/startGun" use:enhance>
			<input type="hidden" name="kind" value={kind} />
			<input type="hidden" name="id" value={id} />
			<Button type="submit" size="sm" class="font-bold uppercase" aria-label="Start {label} now">Start</Button>
		</form>
	{/if}
	{#if data.startInOut && gun}
		{#if out}
			<span class="text-sm font-bold uppercase">OUT {whenText(out)}</span>
		{:else}
			<form method="POST" action="?tab={tab}&/startOut" use:enhance>
				<input type="hidden" name="kind" value={kind} />
				<input type="hidden" name="id" value={id} />
				<Button type="submit" size="sm" class="font-bold uppercase" title="Sends the runners on to the first station" aria-label="OUT for {label} now">OUT</Button>
			</form>
		{/if}
	{/if}
	<form method="POST" action="?tab={tab}&/startGun" use:enhance={typedTime} class="flex items-center gap-1">
		<input type="hidden" name="kind" value={kind} />
		<input type="hidden" name="id" value={id} />
		<input type="datetime-local" step="1" name="at" value={gunDraft[`${kind}${id}`] ?? localInput(gun)} oninput={(e) => (gunDraft[`${kind}${id}`] = e.currentTarget.value)} class="h-9 border-2 border-border bg-card px-2 text-sm" aria-label="Start time for {label}" required />
		<Button type="submit" variant="outline" size="sm" class={small}>{gun ? 'Correct time' : 'Set time'}</Button>
	</form>
{/snippet}

{#snippet releaseButtons(scope: 'all' | 'category' | 'batch' | 'wave', id: number, current: string | null | undefined, follow = false, grid = false)}
	<!-- grid: the wave cards on Progress, two buttons per row so they fit a narrow card -->
	<div class={grid ? 'grid grid-cols-2 gap-1.5' : 'flex flex-wrap gap-2'}>
		{#each ['checkpoints', 'released'] as lv}
			<button type="button" aria-pressed={current === lv} onclick={() => setRelease(scope, id, lv)} class="h-10 border-2 border-border px-3 font-bold uppercase {grid ? 'text-sm' : ''} {current === lv ? 'bg-primary text-primary-foreground' : 'bg-card hover:bg-accent'}">{levelName[lv as keyof typeof levelName]}</button>
		{/each}
		{#if follow}<button type="button" aria-pressed={current === null} onclick={() => setRelease(scope, id, 'inherit')} class="h-10 border-2 border-border px-3 font-bold uppercase {grid ? 'text-sm' : ''} {current === null ? 'bg-primary text-primary-foreground' : 'bg-card hover:bg-accent'}">Follow category</button>{/if}
	</div>
{/snippet}

<!-- Progress table: release one runner or team as soon as they cross the finish, ahead of their wave -->
{#snippet runnerRelease(r: { bib: string; state: string })}
	{@const p = data.participants.find((x) => x.bib === r.bib && x.category_id === progShown?.id)}
	{#if p}
		{@const own = runnerLevel(p)}
		{@const b = data.batches.find((x) => x.id === p.batch_id)}
		{@const group = (b ? batchLevel(b) : null) ?? catLevel(p.category_id)}
		{@const on = own === 'released' || group === 'released'}
		{#if on || r.state === 'finished'}
			<!-- ON = this result shows on the live board; a released batch/category turns it on for all its runners (greyed, set there) -->
			{@const byGroup = own !== 'released' && group === 'released'}
			<button type="button" role="switch" aria-checked={on} disabled={byGroup} onclick={() => setRelease('runner', p.id, on ? 'inherit' : 'released')} title={byGroup ? `Released for the whole ${b ? 'batch' : 'category'}` : on ? 'Shown on the live board: click to hold it back' : 'Held back: click to show it on the live board'} class="inline-flex items-center gap-2 font-bold uppercase disabled:cursor-not-allowed disabled:opacity-50">
				<span class="relative h-6 w-11 shrink-0 border-2 border-border transition-colors {on ? 'bg-primary' : 'bg-muted'}"><span class="absolute top-0.5 size-4 bg-background transition-all {on ? 'left-5' : 'left-0.5'}"></span></span>
				<span class={on ? 'text-start' : 'text-muted-foreground'}>{on ? 'On' : 'Off'}{#if byGroup} <span class="font-normal normal-case">({b ? 'batch' : 'category'})</span>{/if}</span>
			</button>
		{:else}
			<span class="text-muted-foreground">—</span>
		{/if}
	{/if}
{/snippet}

{#snippet overridePanel()}
<Dialog.Root open={pen !== null} onOpenChange={(o) => !o && (pen = null)}>
	{#if pen}
		<Dialog.Content class="border-2 border-border sm:max-w-lg">
			<div class="space-y-3">
				<Dialog.Header>
					<Dialog.Title class="font-display text-4xl leading-[0.85] font-black uppercase">{pen.kind === 'wait' ? 'Wait time' : 'Penalty'} — {pen.bib} {pen.name}</Dialog.Title>
					<Dialog.Description>{pen.kind === 'wait' ? 'Minutes the runner or team was held on course, taken off their total time. It changes their place and awards, and shows as a wait under the time.' : "Minutes added to this runner's or team's total time. It changes their place and awards, and shows as a penalty under the time."}</Dialog.Description>
				</Dialog.Header>
				{#if penErr}<p class="font-bold text-destructive" role="alert">{penErr}</p>{/if}
				<label class="block font-bold uppercase">{pen.kind === 'wait' ? 'Wait time' : 'Penalty'} (minutes)<input type="number" min="0" max="600" step="0.5" inputmode="decimal" bind:value={pen.minutes} placeholder="e.g. 2" class="mt-1 block h-12 w-full border-2 border-border bg-background px-3 font-normal" /></label>
				<label class="block font-bold uppercase">Reason <span class="font-normal normal-case text-muted-foreground">(optional)</span><input bind:value={pen.note} maxlength="300" placeholder={pen.kind === 'wait' ? 'e.g. Held at the road crossing' : 'e.g. Missed a station'} class="mt-1 block h-12 w-full border-2 border-border bg-background px-3 font-normal normal-case" /></label>
				<div class="flex flex-wrap gap-2">
					<Button class="h-11 font-bold uppercase" disabled={penBusy} onclick={() => savePenalty()}>{penBusy ? 'Saving…' : pen.kind === 'wait' ? 'Save wait time' : 'Save penalty'}</Button>
					{#if Number((pen.kind === 'wait' ? data.participants.find((x) => x.bib === pen?.bib)?.wait_ms : data.participants.find((x) => x.bib === pen?.bib)?.penalty_ms) ?? 0) > 0}<Button variant="outline" class="h-11 border-2 font-bold uppercase" disabled={penBusy} onclick={() => savePenalty(true)}>{pen.kind === 'wait' ? 'Remove wait time' : 'Remove penalty'}</Button>{/if}
					<Button variant="outline" class="h-11 border-2 font-bold uppercase" onclick={() => (pen = null)}>Cancel</Button>
				</div>
			</div>
		</Dialog.Content>
	{/if}
</Dialog.Root>

<Dialog.Root open={rmWait !== null} onOpenChange={(o) => !o && !rmWaitBusy && (rmWait = null)}>
	{#if rmWait}
		<Dialog.Content class="max-h-[90vh] overflow-y-auto border-2 border-border sm:max-w-md">
			<Dialog.Header>
				<Dialog.Title class="font-display text-4xl leading-[0.85] font-black uppercase">Remove wait — {rmWait.bib} {rmWait.name}</Dialog.Title>
				<Dialog.Description>A removed marshal WAIT is no longer taken off the total time. The WAIT tap is voided (still listed on the Reads page, where it can be restored).</Dialog.Description>
			</Dialog.Header>
			<ul class="divide-y-2 divide-border/15 border-2 border-border">
				{#each rmWait.list as s (s.id)}
					<li class="flex items-center justify-between gap-3 px-3 py-2">
						<span class="font-bold uppercase">{s.name}</span>
						<span class="ml-auto font-display text-xl font-black tabular-nums">−{fmt(s.ms)}</span>
						<Button type="button" variant="outline" disabled={rmWaitBusy} class="h-10 border-2 font-bold text-destructive uppercase" onclick={() => removeWaits([s.id])}>Remove</Button>
					</li>
				{/each}
			</ul>
			<div class="flex gap-2">
				{#if rmWait.list.length > 1}<Button type="button" variant="destructive" disabled={rmWaitBusy} class="h-11 font-bold uppercase" onclick={() => removeWaits(rmWait!.list.map((s) => s.id))}>Remove all ({rmWait.list.length})</Button>{/if}
				<Button type="button" variant="outline" disabled={rmWaitBusy} class="h-11 border-2 font-bold uppercase" onclick={() => (rmWait = null)}>Close</Button>
			</div>
		</Dialog.Content>
	{/if}
</Dialog.Root>

<Dialog.Root open={ovr !== null} onOpenChange={(o) => !o && (ovr = null)}>
{#if ovr}
	<Dialog.Content class="max-h-[90vh] overflow-y-auto border-2 border-border sm:max-w-md">
				<div class="space-y-3">
					<Dialog.Header>
						<Dialog.Title class="font-display text-4xl leading-[0.85] font-black uppercase">Override {ovr.station ? ovr.cps.find((c) => c.id === ovr!.station)?.name : 'finish'} {ovr.dir} — {ovr.bib} {ovr.name}</Dialog.Title>
						<Dialog.Description>{#if ovr.dir === 'out'}Sets when this runner checked out of the station (the marshal's OUT). Their OUT taps there are voided (still listed on the Reads page, where they can be restored) and replaced by one manual OUT. Timing does not change; the time spent there does.{:else if ovr.station}Sets this runner's check-in time at the checkpoint. Their IN and WAIT reads there are voided (still listed on the Reads page, where they can be restored) and replaced by one manual read; OUT taps are kept.{:else}Replaces this runner's finish time in the ranking. The original reads are kept. Needs a reason; a proof photo is optional.{/if}</Dialog.Description>
					</Dialog.Header>
					{#if ovrErr}<p class="font-bold text-destructive" role="alert">{ovrErr}</p>{/if}
					{#if ovr.cps.length}
						<div class="flex flex-wrap gap-2" role="radiogroup" aria-label="Station to override">
							{#each [...ovr.cps.map((c) => [c.id, c.name] as const), [0, 'Finish'] as const] as [id, label] (id)}
								<button type="button" role="radio" aria-checked={ovr.station === id} onclick={() => pickOvrStation(id)} class="h-11 border-2 border-border px-3 font-bold uppercase {ovr.station === id ? 'bg-primary text-primary-foreground' : 'bg-card'}">{label}</button>
							{/each}
						</div>
					{/if}
					<div class="flex gap-2" role="radiogroup" aria-label="In or out">
						{#each [['in', 'IN (check in)'], ['out', 'OUT (check out)']] as const as [d, label] (d)}
							<button type="button" role="radio" aria-checked={ovr.dir === d} disabled={d === 'out' && !ovr.station && !ovr.finishId} onclick={() => pickOvrStation(ovr!.station, d)} class="h-11 border-2 border-border px-3 font-bold uppercase disabled:opacity-40 {ovr.dir === d ? 'bg-primary text-primary-foreground' : 'bg-card'}">{label}</button>
						{/each}
					</div>
					<div class="grid gap-3 sm:grid-cols-2">
						<label class="block font-bold uppercase">{ovr.station || ovr.dir === 'out' ? 'Date' : 'Finish date'}<input type="date" bind:value={ovr.day} class="mt-1 block h-12 w-full border-2 border-border bg-background px-3" /></label>
						<label class="block font-bold uppercase">{ovr.station || ovr.dir === 'out' ? 'Time' : 'Finish time'} (time of day)<input type="time" step="0.001" bind:value={ovr.at} class="mt-1 block h-12 w-full border-2 border-border bg-background px-3" /></label>
					</div>
					{#if Number.isFinite(ovrMs)}
						{@const moved = localDay(ovrMs) !== ovr.day}
						<p class="text-sm" role="status">
							Saves as <b>{new Date(ovrMs).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</b>{#if ovr.start !== null}, {ovr.station || ovr.dir === 'out' ? 'time from start' : 'total time'} <b>{fmt(ovrMs - ovr.start)}</b>{/if}{#if moved} — the next day, because that time is before the start ({new Date(ovr.start!).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}){/if}.
						</p>
					{/if}
					{#if !ovr.station && ovr.dir === 'in' && overrideOf(ovr.bib)}
						{@const o = overrideOf(ovr.bib)!}
						<p class="border-2 border-destructive p-2 text-sm"><b class="uppercase text-destructive">Overridden</b> — {o.reason}{o.by ? ` (${o.by})` : ''}{#if o.has_photo} · <a class="underline" href="/admin/{data.event.slug}/override-photo/{ovr.bib}" target="_blank" rel="noopener">Photo</a>{/if}. Remove override = back to the reader's time.</p>
					{/if}
					{#if !ovr.station && ovr.dir === 'in'}
					<label class="block font-bold uppercase">Reason<input bind:value={ovrReason} maxlength="300" placeholder="e.g. Read delayed; photo shows runner first" class="mt-1 block h-12 w-full border-2 border-border bg-background px-3 font-normal normal-case" /></label>
					<label class="block font-bold uppercase">Your name<input bind:value={ovrBy} maxlength="80" class="mt-1 block h-12 w-full border-2 border-border bg-background px-3 font-normal normal-case" /></label>
					<label class="block font-bold uppercase">Proof photo <span class="font-normal normal-case text-muted-foreground">(optional)</span><input type="file" accept="image/*" onchange={(e) => (ovrFile = e.currentTarget.files?.[0] ?? null)} class="mt-1 block" /></label>
					{/if}
					<div class="flex gap-2">
						<Button class="h-11 font-bold uppercase" disabled={ovrBusy} onclick={saveOverride}>{ovrBusy ? 'Saving…' : 'Save override'}</Button>
						{#if !ovr.station && ovr.dir === 'in' && overrideOf(ovr.bib)}<Button variant="outline" class="h-11 border-2 font-bold uppercase" disabled={ovrBusy} onclick={clearOverride}>Remove override</Button>{/if}
						<Button variant="outline" class="h-11 border-2 font-bold uppercase" onclick={() => (ovr = null)}>Cancel</Button>
					</div>
				</div>
	</Dialog.Content>
{/if}
</Dialog.Root>
{/snippet}

{#snippet catPicker()}
	<div class="flex flex-wrap items-center gap-2 print:hidden" role="group" aria-label="Categories to print">
		<span class="text-sm font-bold uppercase">Print:</span>
		{#each data.categories as c (c.id)}
			<button type="button" aria-pressed={!printCats.includes(c.name)} class="h-9 border-2 border-border px-3 text-sm font-bold uppercase {printCats.includes(c.name) ? 'bg-card text-muted-foreground line-through hover:bg-accent' : 'bg-primary text-primary-foreground'}" onclick={() => (printCats = printCats.includes(c.name) ? printCats.filter((n) => n !== c.name) : [...printCats, c.name])}>{c.name}</button>
		{/each}
		<button type="button" class="h-9 px-2 text-sm font-bold uppercase underline" onclick={() => (printCats = [])}>All</button>
		<button type="button" class="h-9 px-2 text-sm font-bold uppercase underline" onclick={() => (printCats = data.categories.map((c) => c.name))}>None</button>
	</div>
{/snippet}
<svelte:head>{#if tab === 'tally' || tab === 'bibs' || tab === 'marshal'}{@html '<style>@page{size:8.5in 13in;margin:0.5in}</style>'}{:else if tab === 'release' || tab === 'count'}{@html '<style>@page{size:A4;margin:0.5in}</style>'}{:else if tab === 'progress'}{@html '<style>@page{size:A4 landscape;margin:0.4in}</style>'}{/if}</svelte:head>

<Toaster position="top-center" />
<main class="space-y-5 p-5 print:p-0">
	<header class={printTab || tab === 'progress' ? 'print:hidden' : ''}>
		<h1 class="font-display text-5xl leading-[0.85] font-black uppercase">{printTab ? 'Printables' : titles[tab]}</h1>
		<p class="mt-1 text-muted-foreground">{data.event.name} &middot; {countRunners(data.participants)} runners{#if countRunners(data.participants) !== data.participants.length}&nbsp;({data.participants.length} entries){/if} &middot; {data.categories.length} categories</p>
	</header>

	{#if printTab}
		<!-- Printables: one menu item, one tab per sheet -->
		<div class="flex flex-wrap gap-2 print:hidden" role="tablist" aria-label="Printables">
			{#each [['tally', 'Tally sheets'], ['bibs', 'Bib list'], ['marshal', 'Marshal tap list'], ['release', 'Wave release tally'], ['count', 'Headcount']] as [id, label]}
				<a href="?tab={id}" role="tab" aria-selected={tab === id} class="flex h-11 items-center border-2 border-border px-4 text-lg font-bold uppercase {tab === id ? 'bg-primary text-primary-foreground' : 'bg-card hover:bg-accent'}">{label}</a>
			{/each}
		</div>
	{/if}
	{#if form?.error && !importOpen}<p class="border-2 border-destructive p-3 font-bold text-destructive" role="alert">{form.error}</p>{/if}
	{#if form?.imported}
		<p class="border-2 border-border bg-card p-3 font-bold">
			Imported {form.imported} {form.teamsImported ? `teams (${form.teamsImported.members} runners)` : 'participants'}.
			{#if form.skipped?.length}Notes: {form.skipped.join('; ')}{/if}
		</p>
	{/if}
	{#if form?.tagReport}
		{@const t = form.tagReport}
		<div class="space-y-1 border-2 border-border bg-card p-3 font-bold" role="status">
			<p>{t.tags} tags for {t.participants} participants (a team counts once).</p>
			<p class={t.missing.length ? 'text-destructive' : ''}>{t.missing.length ? `${t.missing.length} participants without a tag: ${t.missing.join(', ')}` : 'Everyone has a tag.'}</p>
			{#if t.tags > t.participants}<p class="text-destructive">More tags than participants.</p>{/if}
			{#if t.notes.length}<p class="text-destructive">Skipped: {t.notes.join('; ')}</p>{/if}
		</div>
	{/if}
	{#if form?.awardsSaved}<p class="border-2 border-border bg-card p-3 font-bold print:hidden">Awards settings saved.</p>{/if}
	{#if form?.revealSet !== undefined}<p class="border-2 border-border bg-card p-3 font-bold">{form.revealSet ? 'Awards are now visible on the live board.' : 'Awards are now hidden from the public board.'}</p>{/if}
	{#if form?.saved}<p class="border-2 border-border bg-card p-3 font-bold">Participant saved.</p>{/if}
	{#if form?.manualAdded}<p class="border-2 border-border bg-card p-3 font-bold">Manual read added.</p>{/if}
	{#if form?.readsUploaded}<p class="border-2 border-border bg-card p-3 font-bold">File read: {form.readsUploaded.received} reads. {form.readsUploaded.inserted} new, {form.readsUploaded.duplicates} already here (skipped){form.readsUploaded.updated ? `, ${form.readsUploaded.updated} void changes applied` : ''}{form.readsUploaded.refused ? `, ${form.readsUploaded.refused} undos refused (the runner already has a later read)` : ''}.</p>{/if}
	{#if form?.cleared !== undefined}<p class="border-2 border-border bg-card p-3 font-bold">Cleared {form.cleared} reads.</p>{/if}


		<!-- one confirmation dialog for Reset start, Delete wave and Release results, on every tab -->
		<Dialog.Root open={ask !== null} onOpenChange={(o) => !o && (ask = null)}>
			{#if ask}
				<Dialog.Content class="border-2 border-border sm:max-w-md">
					<Dialog.Header>
						<Dialog.Title class="font-display text-4xl leading-[0.85] font-black uppercase">{ask.title}</Dialog.Title>
						<Dialog.Description>{ask.text}</Dialog.Description>
					</Dialog.Header>
					<div class="flex gap-2">
						<Button class="h-11 font-bold uppercase" onclick={() => { const go = ask?.run; ask = null; go?.(); }}>{ask.ok}</Button>
						<Button variant="outline" class="h-11 border-2 font-bold uppercase" onclick={() => (ask = null)}>Cancel</Button>
					</div>
				</Dialog.Content>
			{/if}
		</Dialog.Root>

		<!-- PARTICIPANTS -->
		{#if tab === 'participants'}
		<div class="space-y-3">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<p class="text-lg" role="status">
					{#if filtering}Showing <b>{countRunners(filtered)}</b> of <b>{countRunners(data.participants)}</b> runners{:else}<b>{countRunners(data.participants)}</b> runners{#if countRunners(data.participants) !== data.participants.length}&nbsp;({data.participants.length} entries){/if} in <b>{data.categories.length}</b> categories{/if}
				</p>
				<div class="flex gap-2 print:hidden">
					<Button variant="outline" class="h-11 border-2 font-bold uppercase" onclick={() => window.print()}>Print</Button>
					<Button class="h-11 font-bold uppercase" onclick={() => ((importError = ''), (importOpen = true))}>Import participants</Button>
				</div>
			</div>
			<h2 class="hidden font-display text-4xl font-black uppercase print:block">
				{data.event.name} · Participants{catFilter ? ` · ${catFilter === 'none' ? 'No category' : (data.categories.find((c) => String(c.id) === catFilter)?.name ?? '')}` : ''}{genderFilter ? ` · ${({ M: 'Men', F: 'Women', X: 'Mixed' } as Record<string, string>)[genderFilter]}` : ''}{ageGroup ? ` · Age ${ageGroup.label}` : ''}{search.trim() ? ` · "${search.trim()}"` : ''}
			</h2>
			<div class="flex flex-wrap items-end gap-3 print:hidden">
				<div class="min-w-64 flex-1">
					<Label class={lbl} for="psearch">Search</Label>
					<Input id="psearch" type="search" bind:value={search} placeholder="Bib, name, tag, gender, age…" autocomplete="off" class="h-11 border-2" />
				</div>
				<div class="w-60">
					<Label class={lbl} for="pcat">Category</Label>
					<select id="pcat" bind:value={catFilter} class={field}>
						<option value="">All categories</option>
						{#each data.categories as c}<option value={String(c.id)}>{c.name} ({countRunners(data.participants.filter((p) => p.category_id === c.id))})</option>{/each}
						<option value="none">No category ({countRunners(data.participants.filter((p) => p.category_id === null))})</option>
					</select>
				</div>
				<div class="w-40">
					<Label class={lbl} for="pgen">Gender</Label>
					<select id="pgen" bind:value={genderFilter} class={field}>
						<option value="">All</option>
						<option value="M">Men</option>
						<option value="F">Women</option>
						<option value="X">Mixed teams</option>
					</select>
				</div>
				<div class="w-40">
					<Label class={lbl} for="pagegrp">Age group</Label>
					<select id="pagegrp" bind:value={ageFilter} class={field}>
						<option value="">All ages</option>
						{#each ageGroups as g (g.label)}<option value={g.label}>{g.label}</option>{/each}
					</select>
				</div>
				{#if filtering}<Button type="button" variant="outline" class="h-11 border-2 border-border bg-card font-bold uppercase hover:bg-accent" onclick={() => ((search = ''), (catFilter = ''), (genderFilter = ''), (ageFilter = ''))}>Clear</Button>{/if}
			</div>
			<div class="border-2 border-border bg-card">
				<Table.Root>
					<Table.Header>
						<Table.Row class="bg-primary hover:bg-primary">
							{#each ['Bib', 'Name', 'Team name', 'Category', 'Gender', 'Age', 'Tag', 'Station reading', ''] as h}
								<Table.Head class="font-bold tracking-wide text-primary-foreground uppercase {h ? '' : 'print:hidden'}">{h}</Table.Head>
							{/each}
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each filtered as p (p.id)}
							{#if editing === p.id}
								<Table.Row class="bg-accent">
									<Table.Cell colspan={9}>
										<form method="POST" action="?tab={tab}&/updateParticipant" use:enhance={closeOnSave} class="flex flex-wrap items-end gap-2">
											<input type="hidden" name="id" value={p.id} />
											<div class="w-28"><Label class={lbl} for="eb{p.id}">Bib</Label><Input id="eb{p.id}" name="bib" value={p.bib} class="h-11 border-2" required /></div>
											<div class="min-w-48 flex-1"><Label class={lbl} for="en{p.id}">Name</Label><Input id="en{p.id}" name="name" value={p.name} class="h-11 border-2" /></div>
											<div class="w-48">
												<Label class={lbl} for="ec{p.id}">Category</Label>
												<select id="ec{p.id}" name="category" class={field}>
													<option value="">None</option>
													{#each data.categories as c}<option value={c.id} selected={c.id === p.category_id}>{c.name}</option>{/each}
												</select>
											</div>
											{#if data.batches.some((b) => b.category_id === p.category_id)}
												<div class="w-40">
													<Label class={lbl} for="eba{p.id}">Wave</Label>
													<select id="eba{p.id}" name="batch" class={field}>
														<option value="">None</option>
														{#each data.batches.filter((b) => b.category_id === p.category_id) as b}<option value={b.id} selected={b.id === p.batch_id}>{b.name}</option>{/each}
													</select>
												</div>
											{/if}
											{#if !p.members?.length}
												<div class="w-32">
													<Label class={lbl} for="eg{p.id}">Gender</Label>
													<select id="eg{p.id}" name="gender" class={field}>
														<option value="">—</option>
														<option value="M" selected={p.gender === 'M'}>Male</option>
														<option value="F" selected={p.gender === 'F'}>Female</option>
													</select>
												</div>
												<div class="w-24"><Label class={lbl} for="ea{p.id}">Age</Label><Input id="ea{p.id}" name="age" inputmode="numeric" value={p.age ?? ''} class="h-11 border-2" /></div>
												<div class="w-44"><Label class={lbl} for="et{p.id}">Tag</Label><Input id="et{p.id}" name="tag" value={p.tag} class="h-11 border-2" /></div>
											{/if}
											{#each p.members ?? [] as m, mi (m.id)}
												<!-- a relay/duo runner: change the name here when a substitute takes their place -->
												<div class="flex w-full flex-wrap items-end gap-2 border-t-2 border-border/20 pt-2">
													<input type="hidden" name="mid" value={m.id} />
													<div class="min-w-48 flex-1"><Label class={lbl} for="mn{m.id}">Runner {mi + 1} name</Label><Input id="mn{m.id}" name="mname" value={m.name} class="h-11 border-2" required /></div>
													<div class="w-32">
														<Label class={lbl} for="mg{m.id}">Gender</Label>
														<select id="mg{m.id}" name="mgender" class={field}>
															<option value="">—</option>
															<option value="M" selected={m.gender === 'M'}>Male</option>
															<option value="F" selected={m.gender === 'F'}>Female</option>
														</select>
													</div>
													<div class="w-24"><Label class={lbl} for="ma{m.id}">Age</Label><Input id="ma{m.id}" name="mage" inputmode="numeric" value={m.age ?? ''} class="h-11 border-2" /></div>
													<div class="w-44"><Label class={lbl} for="mt{m.id}">Tag</Label><Input id="mt{m.id}" name="mtag" value={m.tag} class="h-11 border-2" /></div>
												</div>
											{/each}
											<Button type="submit" class="h-11 font-bold uppercase">Save</Button>
											<Button type="button" variant="outline" class="h-11 border-2 font-bold uppercase" onclick={() => (editing = null)}>Cancel</Button>
										</form>
										<div class="mt-3 border-t-2 border-border/20 pt-3"><span class="mr-3 font-bold tracking-wide uppercase">Winner photo</span><PhotoUpload slug={data.event.slug} id={p.id} bib={p.bib} photo={p.photo} tab={tab} /></div>
									</Table.Cell>
								</Table.Row>
							{:else}
								<!-- a relay/duo team shows one row per runner (team name beside them); Edit/Delete act on the whole team from its first row -->
								{#each p.members?.length ? p.members : [p] as m, mi}
								<Table.Row class="print:break-inside-avoid">
									<Table.Cell class="font-display text-3xl font-black">{p.bib}</Table.Cell>
									<Table.Cell class="text-lg">{m.name || '—'}</Table.Cell>
									<Table.Cell class="text-lg">{p.members?.length ? p.name : '—'}</Table.Cell>
									<Table.Cell>{p.category ?? '—'}</Table.Cell>
									<Table.Cell>{m.gender === 'M' ? 'Male' : m.gender === 'F' ? 'Female' : '—'}</Table.Cell>
									<Table.Cell>{m.age ?? '—'}</Table.Cell>
									<Table.Cell>{m.tag || '—'}</Table.Cell>
									<Table.Cell>{m.tag ? epcToCard(m.tag) : '—'}</Table.Cell>
									<Table.Cell class="text-right whitespace-nowrap print:hidden">
										{#if mi === 0}
										<Button variant="outline" size="sm" class={small} onclick={() => (editing = p.id)}>Edit</Button>
										<form method="POST" action="?tab={tab}&/deleteParticipant" use:enhance class="inline">
											<input type="hidden" name="id" value={p.id} />
											<Button type="button" onclick={(e) => confirmSubmit('Delete runner?', `Delete ${p.bib} ${p.name || ''} for good? Their photo, finish override and team members go too. Their reads are kept.`, 'Delete', e)} variant="outline" size="sm" class={small}>Delete</Button>
										</form>
										{/if}
									</Table.Cell>
								</Table.Row>
								{/each}
							{/if}
						{:else}
							<Table.Row>
								<Table.Cell colspan={9} class="p-6 text-muted-foreground">{filtering ? 'No participants match this search.' : 'No participants yet. Press Import participants.'}</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			</div>
		</div>
		{/if}

		<!-- CATEGORIES -->
		{#if tab === 'categories'}
		<div class="space-y-4">
			<form method="POST" action="?tab={tab}&/addCategory" use:enhance class="flex gap-2 border-2 border-border bg-card p-4">
				<Input name="name" placeholder="e.g. 10K Women 18-29" class="h-11 border-2" required />
				<Input name="sort" type="number" step="1" placeholder="Order" title="Display order on every board and list (1 first). Blank = after the last." aria-label="Display order" class="h-11 w-28 border-2" />
				<Button type="submit" class="h-11 font-bold uppercase">Add</Button>
			</form>
			{#if data.categories.length > 1}
				<div class="flex flex-wrap gap-2" role="tablist" aria-label="Category">
					{#each data.categories as c (c.id)}
						<button type="button" role="tab" aria-selected={c.id === catShown?.id} onclick={() => (catSel = c.id)} class="h-11 border-2 border-border px-4 font-display text-2xl font-black uppercase {c.id === catShown?.id ? 'bg-primary text-primary-foreground' : 'bg-card'}">{c.name} ({c.n})</button>
					{/each}
				</div>
			{/if}
			<ul class="divide-y-2 divide-border border-2 border-border bg-card">
				{#each catShown ? [catShown] : [] as c (c.id)}
					<li class="p-3">
						<div class="flex flex-wrap items-center justify-between gap-3">
							<span class="text-xl font-bold uppercase">{c.name} <span class="font-normal text-muted-foreground">({c.n})</span></span>
							<div class="flex flex-wrap items-center gap-3">
								{@render gunControls('category', c.id, c.gun_ms, c.name, c.out_ms)}
								<form method="POST" action="?tab={tab}&/archiveCategory" use:enhance>
									<input type="hidden" name="id" value={c.id} />
									<Button type="button" onclick={(e) => confirmSubmit('Archive category?', `Hide ${c.name} from the boards? Results and reads are kept; Restore brings it back.`, 'Archive', e)} variant="outline" size="sm" class={small} title="Hide this category from the boards. Results and reads are kept; Restore brings it back.">Archive</Button>
								</form>
							</div>
						</div>
						<div class="mt-3 flex flex-wrap items-center justify-between gap-3">
							<form method="POST" action="?tab={tab}&/setCategorySort" use:enhance={() => ({ update }) => update({ reset: false })} class="flex items-center gap-2">
								<input type="hidden" name="id" value={c.id} />
								<Label class={lbl} for="so{c.id}">Display order</Label>
								<Input id="so{c.id}" name="sort" type="number" step="1" required value={c.sort} onchange={(e) => e.currentTarget.form?.requestSubmit()} class="h-11 w-24 border-2" title="Lower comes first on every board and list; same number = by name" />
							</form>
							<form method="POST" action="?tab={tab}&/setRankBy" use:enhance={() => ({ update }) => update({ reset: false })} class="flex flex-wrap items-center gap-2">
								<input type="hidden" name="id" value={c.id} />
								<Label class={lbl} for="rb{c.id}">Winner decided by</Label>
								<select id="rb{c.id}" name="rank_by" class="h-11 border-2 border-border bg-card px-3" value={c.rank_by} onchange={(e) => e.currentTarget.form?.requestSubmit()}>
									<option value="elapsed">Shortest time from the start</option>
									<option value="chip">Shortest time from own start read</option>
									<option value="finish">First across the finish line</option>
								</select>
							</form>
						</div>
					</li>
				{:else}
					<li class="p-3 text-muted-foreground">No categories yet.</li>
				{/each}
			</ul>
			{#if data.archived.length}
				<div class="border-2 border-border bg-card p-3">
					<h2 class="font-bold tracking-wide uppercase">Archived</h2>
					<ul class="mt-2 divide-y-2 divide-border/15">
						{#each data.archived as c (c.id)}
							<li class="flex items-center justify-between py-2">
								<span class="font-bold uppercase text-muted-foreground">{c.name}</span>
								<form method="POST" action="?tab={tab}&/restoreCategory" use:enhance>
									<input type="hidden" name="id" value={c.id} />
									<Button type="submit" variant="outline" size="sm" class={small}>Restore</Button>
								</form>
							</li>
						{/each}
					</ul>
				</div>
			{/if}
		</div>
		{/if}

		<!-- STARTS: tick runners -> batch; start and release each wave; watch every category -->
		{#if tab === 'starts'}
		<div class="space-y-5">
			<!-- Next wave: one tap from anywhere on the page. Pinned to the top so staff never scroll to a Start button -->
			{#if stGroups.length}
				<div class="sticky top-0 z-20 flex flex-wrap items-center gap-3 border-2 border-border bg-card p-3" role="region" aria-label="Next wave">
					{#if nextWave}
						{@const g = nextWave}
						<div class="min-w-0 flex-1">
							<p class="text-xs font-bold text-muted-foreground uppercase">Next wave{#if lastStarted} &middot; last started: Wave {lastStarted.name} at {new Date(Number(lastStarted.gun_ms)).toLocaleTimeString()}{/if}</p>
							<p class="font-display text-4xl leading-none font-black uppercase">Wave {g.name} <span class="text-xl">({g.members.length} runner{g.members.length === 1 ? '' : 's'})</span></p>
							<p class="truncate text-sm font-bold">{g.members.map((p) => `${p.bib} ${p.name}`).join(' · ')}</p>
						</div>
						<form method="POST" action="?tab=starts&/startGun" class="w-full sm:w-auto" use:enhance={() => {
							const [name, id] = [g.name, g.ids[0]]; // the bar moves on to the next wave as soon as the page refreshes
							return async ({ result, update }) => {
								await update({ reset: false });
								if (result.type === 'failure') return void toast.error(String(result.data?.error ?? 'Not started'));
								toast.success(`Wave ${name} started ${new Date().toLocaleTimeString()}`, { duration: 10000, action: { label: 'Undo', onClick: () => void undoStart(id) } });
							};
						}}>
							<input type="hidden" name="kind" value="batch" />
							<input type="hidden" name="id" value={g.ids[0]} />
							<Button type="submit" class="h-16 w-full px-10 font-display text-3xl font-black uppercase sm:w-auto" aria-label="Start Wave {g.name} now">Start Wave {g.name}</Button>
						</form>
					{:else}
						<p class="font-display text-3xl font-black uppercase">All waves started</p>
						{#if lastStarted}<p class="text-sm font-bold text-muted-foreground uppercase">Last: Wave {lastStarted.name} at {new Date(Number(lastStarted.gun_ms)).toLocaleTimeString()}</p>{/if}
					{/if}
				</div>
			{/if}
			{#if form?.batchCreated}<p class="border-2 border-border bg-card p-3 font-bold" role="status">Wave {form.batchCreated.name} created with {form.batchCreated.n} runner(s). It is queued until you press Start.</p>{/if}
			{#if relMsg}<p class="font-bold {relMsg.startsWith('Not') ? 'text-destructive' : 'text-muted-foreground'}" role="status">{relMsg}</p>{/if}
			<!-- the live board's Start view: roll random runners into the next wave and start it from the board -->
			<form method="POST" action="?tab=starts&/setLiveStart" use:enhance={() => async ({ update }) => update({ reset: false })} class="flex flex-wrap items-center gap-3 border-2 border-border bg-card p-3">
				<label class="flex items-center gap-2 font-bold uppercase"><input type="checkbox" name="on" checked={data.liveStart.on} class="size-5" /> Start menu on the live board</label>
				<label class="flex items-center gap-2 font-bold uppercase">Runners per roll <input type="number" name="size" min="1" max="500" value={data.liveStart.size} class="h-10 w-20 border-2 border-border bg-card px-2" required /></label>
				<Button type="submit" variant="outline" class="h-10 border-2 font-bold uppercase">Save</Button>
				{#if data.liveStart.on}<a href="/e/{data.event.slug}?view=start" target="_blank" class="font-bold underline">Open the live Start view</a>{/if}
				{#if form?.liveStartSaved}<span class="text-muted-foreground" role="status">Saved ✓</span>{/if}
			</form>
			<!-- with IN and OUT, Start is the IN (the clock starts) and OUT sends the wave on to station 1; without, Start goes straight to station 1 -->
			<form method="POST" action="?tab=starts&/setInOut" use:enhance={() => async ({ update }) => update({ reset: false })} class="flex flex-wrap items-center gap-3 border-2 border-border bg-card p-3">
				<label class="flex items-center gap-2 font-bold uppercase"><input type="checkbox" name="start" checked={data.startInOut} class="size-5" /> Start has IN and OUT</label>
				<span class="text-sm text-muted-foreground">{data.startInOut ? 'Start = IN (the clock starts). OUT sends the wave on to station 1.' : 'Start goes straight to station 1.'}</span>
				<label class="flex items-center gap-2 font-bold uppercase"><input type="checkbox" name="finish" checked={data.finishInOut} class="size-5" /> Finish has IN and OUT</label>
				<span class="text-sm text-muted-foreground">{data.finishInOut ? 'Total time ends at the Finish OUT.' : 'Total time ends at the Finish IN.'}</span>
				<Button type="submit" variant="outline" class="h-10 border-2 font-bold uppercase">Save</Button>
			</form>
			<!-- a checkpoint with an IN and no OUT is closed this many seconds before the runner's next arrival -->
			<form method="POST" action="?tab=starts&/setAutoOutGap" use:enhance={() => async ({ update }) => update({ reset: false })} class="flex flex-wrap items-center gap-3 border-2 border-border bg-card p-3">
				<label class="flex items-center gap-2 font-bold uppercase">Auto OUT gap (seconds) <input type="number" name="gap" min="0" max="3600" value={data.autoOutGap} class="h-10 w-24 border-2 border-border bg-card px-2" required /></label>
				<span class="text-sm text-muted-foreground">A checkpoint with an IN and no OUT closes this many seconds before the runner's next arrival.</span>
				<Button type="submit" variant="outline" class="h-10 border-2 font-bold uppercase">Save</Button>
				{#if form?.autoOutGapSaved}<span class="text-muted-foreground" role="status">Saved ✓</span>{/if}
			</form>
			<!-- a start schedule (Wave + Race Number columns) becomes the waves of every category; the same wave number in two categories is one wave -->
			<details bind:open={schedOpen} class="border-2 border-border bg-card">
				<summary class="cursor-pointer bg-primary px-4 py-2 font-display text-3xl font-black text-primary-foreground uppercase">Import start schedule <span class="font-sans text-sm font-bold">{schedOpen ? '' : '(click to open)'}</span></summary>
				<form method="POST" action="?tab=starts&/importSchedule" enctype="multipart/form-data" use:enhance={() => async ({ result, update }) => {
					await update({ reset: false });
					if (result.type === 'success') (schedText = ''), (schedFiles = 0), (schedInput && (schedInput.value = ''));
				}} class="space-y-3 p-4">
					<p class="text-sm text-muted-foreground">Paste every category's schedule from Excel, or choose one or more files (.xlsx, .csv or .txt; every sheet of an .xlsx is read). It needs a "Wave" (or "Heat") and a "Race Number" column. Each runner goes into the wave of their own category, and the same wave number in two categories is one wave that starts together. Moved a team? Change its wave number in the sheet and import again. Runners in a wave that has started are never moved.</p>
					<textarea name="schedule" bind:value={schedText} rows="5" aria-label="Start schedule" placeholder={'Wave\tRace Number\n1\tD115\n1\tD165\n2\tD233'} class="w-full border-2 border-border bg-card p-2 font-mono text-sm"></textarea>
					<div class="flex flex-wrap items-center gap-2">
						<input bind:this={schedInput} type="file" name="files" multiple accept=".xlsx,.csv,.txt" aria-label="Schedule files" onchange={(e) => (schedFiles = e.currentTarget.files?.length ?? 0)} class="text-sm" />
						<Button type="submit" class="h-11 font-bold uppercase" disabled={!schedText.trim() && !schedFiles}>Create waves from schedule</Button>
					</div>
					{#if form?.scheduleImported}
						{@const s = form.scheduleImported}
						<div class="space-y-1 text-sm" role="status">
							<p class="font-bold">{s.runners} runner{s.runners === 1 ? '' : 's'} put into {s.waves} wave{s.waves === 1 ? '' : 's'}.</p>
							{#if s.missing.length}<p class="text-destructive">Race numbers not in this event, left out: {s.missing.join(', ')}</p>{/if}
							{#if s.skipped.length}<p class="text-destructive">Already in a started wave, left alone: {s.skipped.join(', ')}</p>{/if}
							{#each s.errors as err}<p class="text-destructive">{err}</p>{/each}
						</div>
					{/if}
				</form>
			</details>
			<!-- one card per category: what has started and what the public board shows. Click one to work on it -->
			<div class="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
				{#if data.categories.length > 1}
					<button type="button" aria-pressed={stAllOn} onclick={() => ((stAll = true), (stGrp = null))} class="space-y-0.5 border-2 border-border p-2.5 text-left text-sm {stAllOn ? 'bg-primary text-primary-foreground' : 'bg-card hover:bg-accent'}">
						<span class="flex items-baseline justify-between gap-2 font-display text-2xl leading-none font-black uppercase"><span>All categories</span><span>{data.participants.length}</span></span>
						<span class="block font-bold uppercase">{stGroups.length ? `${stGroups.filter((g) => g.gun_ms).length} of ${stGroups.length} waves started` : 'No waves yet'} · {data.participants.filter((p) => !p.batch_id).length} not in a wave</span>
						<span class="block">Shared waves show as one, with every category's runners</span>
					</button>
				{/if}
				{#each data.categories as c (c.id)}
					{@const bs = data.batches.filter((b) => b.category_id === c.id)}
					{@const st = countStates(data.participants.filter((p) => p.category_id === c.id).map((p) => p.bib))}
					{@const on = !stAllOn && c.id === stShown?.id}
					<button type="button" aria-pressed={on} onclick={() => ((stAll = false), (stCat = c.id), (stBatch = null), (picked = []), (stQ = ''))} class="space-y-0.5 border-2 border-border p-2.5 text-left text-sm {on ? 'bg-primary text-primary-foreground' : 'bg-card hover:bg-accent'}">
						<span class="flex items-baseline justify-between gap-2 font-display text-2xl leading-none font-black uppercase"><span>{c.name}</span><span>{c.n}</span></span>
						<span class="block font-bold uppercase">{bs.length ? `${bs.filter((b) => b.gun_ms).length} of ${bs.length} waves started` : 'No waves yet'} · {data.participants.filter((p) => p.category_id === c.id && !p.batch_id).length} not in a wave</span>
						<span class="block">{st.finished} finished · {st.course} on course · {st.waiting} not started</span>
						<span class="block">Live board: {levelName[catLevel(c.id) as keyof typeof levelName]}</span>
					</button>
				{:else}
					<p class="border-2 border-border bg-card p-4 text-muted-foreground">No categories yet. Import participants first.</p>
				{/each}
			</div>

			{#if stAllOn}
				<section class="border-2 border-border bg-card">
					<div class="flex flex-wrap items-center justify-between gap-2 bg-primary px-4 py-2 text-primary-foreground">
						<h2 class="font-display text-3xl font-black uppercase">All waves</h2>
						<Button type="button" variant="outline" size="sm" class="text-foreground" aria-pressed={stShowTeams} onclick={() => (stShowTeams = !stShowTeams)}>{stShowTeams ? 'Compact waves' : 'Show teams on every card'}</Button>
					</div>
					{#each stGrpShown ? [stGrpShown] : [] as g (g.key)}
						{@const st = countStates(g.members.map((p) => p.bib))}
						{@const wb = data.batches.filter((x) => g.ids.includes(x.id))}
						{@const shared = wb.some((x) => x.shared)}
						{@const lvs = [...new Set(wb.map((x) => batchLevel(x)))]}
						{@const own = lvs.length === 1 ? lvs[0] : undefined}
						<div class="space-y-2 border-t-2 border-border/15 p-4 first:border-t-0">
							<div class="flex flex-wrap items-center justify-between gap-3">
								<div>
									<span class="text-xl font-bold uppercase">Wave {g.name} <span class="font-normal text-muted-foreground">({g.members.length} runner{g.members.length === 1 ? '' : 's'})</span></span>
									{#if g.members.length}<p class="font-bold break-words">{g.members.map((p) => p.bib).join(', ')}</p>{/if}
								</div>
								<span class="border-2 border-border px-2 py-1 font-bold uppercase {g.gun_ms ? 'bg-primary text-primary-foreground' : ''}">{g.gun_ms ? 'Started' : 'Queued'}</span>
							</div>
							<div class="flex flex-wrap items-center gap-3">{@render gunControls('batch', g.ids[0], g.gun_ms, `Wave ${g.name}`, g.out_ms)}{#if g.ids.length > 1}<span class="text-xs font-bold text-muted-foreground uppercase">Starts every category's Wave {g.name} together</span>{/if}</div>
							<div class="space-y-1">
								<span class="font-bold uppercase">Live board: {own === undefined ? 'different per category' : own === null ? 'follows category' : levelName[own as keyof typeof levelName]}</span>
								{@render releaseButtons('wave', g.ids[0], own, true)}
							</div>
							<p>{st.finished} finished · {st.course} on course · {st.waiting} not started</p>
							<ul class="flex flex-wrap gap-2" aria-label="Runners in Wave {g.name}">
								{#each g.members as p (p.id)}
									<li class="flex items-center gap-2 border-2 border-border/30 py-1 pr-1 pl-2" title={stateOf.get(p.bib) ?? ''}>
										<span class="font-bold">{p.bib}</span>
										<span class="leading-tight">{p.name}<span class="block text-xs text-muted-foreground">{p.category}{#if p.members?.length} · {p.members.map((m: { name: string }) => m.name).join(' · ')}{/if}</span></span>
										{#if !g.gun_ms}
											<button type="button" onclick={() => (rmTarget = { id: p.id, bib: p.bib, name: p.name, batch: g.name })} class="size-7 font-bold hover:bg-accent" aria-label="Remove {p.bib} from Wave {g.name}">&times;</button>
										{/if}
									</li>
								{:else}
									<li class="text-muted-foreground">No runners in this wave.</li>
								{/each}
							</ul>
							<!-- add or force-move runners by bib, from any category, also into a started wave (they take its start time); several bibs separated by commas -->
							<form method="POST" action={shared ? '?tab=starts&/assignWave' : '?tab=starts&/assignBatch'} use:enhance={() => async ({ result, update }) => {
								await update();
								// say it where the click happened: the page-top error banner is off-screen here
								if (result.type === 'failure') toast.error(String(result.data?.error ?? 'Nothing moved'));
								else if (result.type === 'success') toast.success(result.data?.waveMoved || result.data?.batchMoved ? `Moved to Wave ${g.name}` : `Added to Wave ${g.name}`);
							}} class="flex flex-wrap items-center gap-2">
								{#if shared}
									<input type="hidden" name="wave" value={g.name} />
								{:else}
									<input type="hidden" name="category" value={wb[0]?.category_id} />
									<input type="hidden" name="batch" value={g.ids[0]} />
									<input type="hidden" name="move" value="1" />
								{/if}
								<Input name="bibs" list="free-w{g.key}" placeholder="Add or move runner: bib (D12, D40…)" class="h-10 w-72 border-2" aria-label="Add or move runners to Wave {g.name}" required />
								<datalist id="free-w{g.key}">{#each data.participants.filter((p) => !g.ids.includes(p.batch_id ?? -1) && (shared || p.category_id === wb[0]?.category_id)) as p (p.id)}<option value={p.bib}>{p.name} · {p.category}{p.batch_id ? ` · now in Wave ${data.batches.find((x) => x.id === p.batch_id)?.name}` : ''}</option>{/each}</datalist>
								<Button type="submit" variant="outline" size="sm" class={small}>Add / move to Wave {g.name}</Button>
							</form>
							{#if !g.gun_ms}
								<form method="POST" action={shared ? '?tab=starts&/deleteWave' : '?tab=starts&/deleteBatch'} use:enhance>
									<input type="hidden" name="id" value={g.ids[0]} />
									<Button type="button" onclick={(e) => confirmDeleteBatch(`Wave ${g.name}${g.ids.length > 1 ? ' in every category' : ''}`, g.members.length, false, e)} variant="outline" size="sm" class={small} title="Its runners go back to no wave">Delete wave</Button>
								</form>
							{/if}
						</div>
					{:else}
						<p class="p-4 text-muted-foreground">No waves yet. Import a start schedule above, or pick a category to make one.</p>
					{/each}
					{#if stGroups.length}
						{#if stShowTeams}
							<div class="flex flex-wrap gap-2 border-t-2 border-border/15 p-3" role="tablist" aria-label="Wave">
							{#each stGroups as g (g.key)}
								<button type="button" role="tab" aria-selected={g.key === stGrpShown?.key} onclick={() => (stGrp = g.key)} class="flex w-56 flex-col gap-1 border-2 border-border p-3 text-left {g.key === stGrpShown?.key ? 'bg-primary text-primary-foreground' : 'bg-card hover:bg-accent'}">
									<span class="flex items-baseline justify-between gap-2">
										<span class="font-display text-2xl leading-none font-black uppercase">Wave {g.name} <span class="text-lg">({g.members.length})</span></span>
										<span class="text-xs font-bold uppercase">{g.gun_ms ? '● Started' : 'Queued'}</span>
									</span>
									{#each g.members as p (p.id)}
										<span class="border-t border-current/20 pt-1 leading-tight first:border-t-0 first:pt-0">
											<span class="flex items-baseline gap-2"><span class="text-base font-bold">{p.bib}</span><span class="min-w-0 text-sm font-bold break-words">{p.name}</span></span>
											<span class="block text-xs uppercase opacity-70">{p.category}</span>
										</span>
									{:else}
										<span class="text-base font-bold">No runners</span>
									{/each}
								</button>
							{/each}
							</div>
						{:else}
							<!-- compact: one chip per wave, so every wave and the panel above fit on one screen. Outlined ring = the next wave to start -->
							<div class="grid grid-cols-[repeat(auto-fill,minmax(5rem,1fr))] gap-2 border-t-2 border-border/15 p-3" role="tablist" aria-label="Wave">
								{#each stGroups as g (g.key)}
									<button type="button" role="tab" aria-selected={g.key === stGrpShown?.key} aria-label="Wave {g.name}, {g.members.length} runner{g.members.length === 1 ? '' : 's'}, {g.gun_ms ? 'started' : 'queued'}" onclick={() => (stGrp = g.key)} class="flex h-16 flex-col items-center justify-center border-2 border-border {g.key === stGrpShown?.key ? 'bg-primary text-primary-foreground' : g.gun_ms ? 'bg-muted text-muted-foreground' : 'bg-card hover:bg-accent'} {g.key === nextWave?.key ? 'outline-4 outline-offset-2 outline-foreground' : ''}">
										<span class="font-display text-3xl leading-none font-black">{g.name}</span>
										<span class="text-[11px] font-bold uppercase">{g.gun_ms ? '✓ ' : ''}{g.members.length}</span>
									</button>
								{/each}
							</div>
						{/if}
					{/if}
				</section>
			{/if}

			{#if stShown && !stAllOn}
				<section class="border-2 border-border bg-card">
					<h2 class="bg-primary px-4 py-2 font-display text-3xl font-black text-primary-foreground uppercase">New wave from {stShown.name}</h2>
					<form method="POST" action="?tab=starts&/createBatch" use:enhance={() => async ({ result, update }) => {
						await update();
						if (result.type !== 'success') return;
						picked = [];
						// open the tab of the wave just created
						const made = (result.data as { batchCreated?: { name: string } } | undefined)?.batchCreated?.name;
						stBatch = data.batches.find((b) => b.category_id === stShown?.id && b.name === made)?.id ?? null;
					}} class="space-y-3 p-4">
						<input type="hidden" name="category" value={stShown.id} />
						<!-- the selection lives in `picked`, so it survives searching; hidden ticked runners are still submitted -->
						{#each picked as id (id)}<input type="hidden" name="ids" value={id} />{/each}
						<div class="flex flex-wrap items-center gap-2">
							<Input bind:value={stQ} placeholder="Search by bib or name" class="h-11 w-full border-2 sm:w-72" aria-label="Search runners in {stShown.name}" />
							<Button type="button" variant="outline" class="h-11 border-2 font-bold uppercase" onclick={() => (picked = [...new Set([...picked, ...stFree.map((p) => p.id)])])}>Tick all shown ({stFree.length})</Button>
							<Button type="button" variant="outline" class="h-11 border-2 font-bold uppercase" onclick={() => (picked = [])}>Clear</Button>
							<Button type="submit" class="h-11 font-bold uppercase" disabled={!picked.length}>Create Wave {stNext} with {picked.length} runner{picked.length === 1 ? '' : 's'}</Button>
						</div>
						<ul class="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-8">
							{#each stFree as p (p.id)}
								{@const on = picked.includes(p.id)}
								<li><label class="flex h-full cursor-pointer items-center gap-2 border-2 border-border px-2.5 py-1.5 text-sm {on ? 'bg-primary text-primary-foreground' : 'bg-card hover:bg-accent'}"><input type="checkbox" checked={on} onchange={() => (picked = on ? picked.filter((x) => x !== p.id) : [...picked, p.id])} class="size-4 shrink-0" /><span class="min-w-0 leading-tight"><span class="block font-bold">{p.bib}</span><span class="block break-words">{p.name}</span></span></label></li>
							{:else}
								<li class="col-span-full py-2 text-muted-foreground">{stQ ? 'No free runner matches that.' : 'Everyone in this category is already in a wave.'}</li>
							{/each}
						</ul>
					</form>
				</section>

				<section class="border-2 border-border bg-card">
					<div class="flex flex-wrap items-center justify-between gap-2 bg-primary px-4 py-2 text-primary-foreground">
						<h2 class="font-display text-3xl font-black uppercase">{stShown.name} batches</h2>
						{#if stBatches.length}
							<div class="flex flex-wrap gap-2">
							<Button type="button" variant="outline" size="sm" class="text-foreground" aria-pressed={stShowTeams} onclick={() => (stShowTeams = !stShowTeams)}>{stShowTeams ? 'Compact waves' : 'Show teams on every card'}</Button>
							<Button type="button" variant="outline" size="sm" class="text-foreground" onclick={() => copy('batches', stBatches.map((b) => `WAVE ${b.name} ${stShown.name.slice(0, 3).toUpperCase()}\n${data.participants.filter((p) => p.batch_id === b.id).map((p) => p.bib).join('\n')}`).join('\n\n'))}>{copied === 'batches' ? 'Copied' : 'Copy waves as text'}</Button>
							</div>
						{/if}
					</div>
					{#each stBatchShown ? [stBatchShown] : [] as b (b.id)}
						{@const members = data.participants.filter((p) => p.batch_id === b.id)}
						{@const st = countStates(members.map((p) => p.bib))}
						{@const own = batchLevel(b)}
						<div class="space-y-2 border-t-2 border-border/15 p-4 first:border-t-0">
							<div class="flex flex-wrap items-center justify-between gap-3">
								<div>
									<span class="text-xl font-bold uppercase">Wave {b.name} <span class="font-normal text-muted-foreground">({members.length} runner{members.length === 1 ? '' : 's'})</span></span>
									{#if members.length}<p class="font-bold break-words">{members.map((p) => p.bib).join(', ')}</p>{/if}
								</div>
								<span class="border-2 border-border px-2 py-1 font-bold uppercase {b.gun_ms ? 'bg-primary text-primary-foreground' : ''}">{b.gun_ms ? 'Started' : 'Queued'}</span>
							</div>
							<div class="flex flex-wrap items-center gap-3">{@render gunControls('batch', b.id, b.gun_ms, `${stShown.name} Wave ${b.name}`, b.out_ms)}{#if b.shared}<span class="text-xs font-bold text-muted-foreground uppercase" title="Made by a schedule import: Start and Reset act on this wave number in every category">Same wave in every category</span>{/if}</div>
							<div class="space-y-1">
								<span class="font-bold uppercase">Live board: {levelName[(own ?? catLevel(stShown.id)) as keyof typeof levelName]}{own === null ? ' (follows category)' : ''}</span>
								{@render releaseButtons('batch', b.id, own, true)}
							</div>
							<p>{st.finished} finished · {st.course} on course · {st.waiting} not started</p>
							<ul class="flex flex-wrap gap-2" aria-label="Runners in Wave {b.name}">
								{#each members as p (p.id)}
									<li class="flex items-center gap-2 border-2 border-border/30 py-1 pr-1 pl-2" title={stateOf.get(p.bib) ?? ''}>
										<span class="font-bold">{p.bib}</span>
										<span class="leading-tight">{p.name}{#if p.members?.length}<span class="block text-xs text-muted-foreground">{p.members.map((m: { name: string }) => m.name).join(' · ')}</span>{/if}</span>
										{#if !b.gun_ms}
											<button type="button" onclick={() => (rmTarget = { id: p.id, bib: p.bib, name: p.name, batch: b.name })} class="size-7 font-bold hover:bg-accent" aria-label="Remove {p.bib} from Wave {b.name}">&times;</button>
										{/if}
									</li>
								{:else}
									<li class="text-muted-foreground">No runners in this wave.</li>
								{/each}
							</ul>
							<!-- add or force-move runners by bib, also into a started wave (they take its start time); several bibs separated by commas -->
								<form method="POST" action="?tab={tab}&/assignBatch" use:enhance={() => async ({ result, update }) => {
									await update();
									// say it where the click happened: the page-top error banner is off-screen here
									if (result.type === 'failure') toast.error(String(result.data?.error ?? 'Nothing moved'));
									else if (result.type === 'success') toast.success(result.data?.batchMoved ? `Moved to Wave ${b.name}` : `Added to Wave ${b.name}`);
								}} class="flex flex-wrap items-center gap-2">
									<input type="hidden" name="category" value={stShown.id} />
									<input type="hidden" name="batch" value={b.id} />
									<input type="hidden" name="move" value="1" />
									<Input name="bibs" list="free-{b.id}" placeholder="Add or move runner: bib (D12, D40…)" class="h-10 w-72 border-2" aria-label="Add or move runners to Wave {b.name}" required />
									<datalist id="free-{b.id}">{#each data.participants.filter((p) => p.category_id === stShown?.id && p.batch_id !== b.id) as p (p.id)}<option value={p.bib}>{p.name}{p.batch_id ? ` · now in Wave ${data.batches.find((x) => x.id === p.batch_id)?.name}` : ''}</option>{/each}</datalist>
									<Button type="submit" variant="outline" size="sm" class={small}>Add / move to Wave {b.name}</Button>
								</form>
							{#if !b.gun_ms}
								<form method="POST" action="?tab={tab}&/deleteBatch" use:enhance>
									<input type="hidden" name="id" value={b.id} />
									<Button type="button" onclick={(e) => confirmDeleteBatch(`${stShown.name} Wave ${b.name}`, members.length, false, e)} variant="outline" size="sm" class={small} title="Its runners go back to the list above">Delete wave</Button>
								</form>
							{/if}
						</div>
					{:else}
						<p class="p-4 text-muted-foreground">No waves yet. Tick runners above and create one.</p>
					{/each}
					{#if stBatches.length && !stShowTeams}
						<!-- compact: one chip per wave, same as the All waves panel -->
						<div class="grid grid-cols-[repeat(auto-fill,minmax(5rem,1fr))] gap-2 border-t-2 border-border/15 p-3" role="tablist" aria-label="Wave">
							{#each stBatches as b (b.id)}
								<button type="button" role="tab" aria-selected={b.id === stBatchShown?.id} aria-label="Wave {b.name}, {b.n} runner{b.n === 1 ? '' : 's'}, {b.gun_ms ? 'started' : 'queued'}" onclick={() => (stBatch = b.id)} class="flex h-16 flex-col items-center justify-center border-2 border-border {b.id === stBatchShown?.id ? 'bg-primary text-primary-foreground' : b.gun_ms ? 'bg-muted text-muted-foreground' : 'bg-card hover:bg-accent'}">
									<span class="font-display text-3xl leading-none font-black">{b.name}</span>
									<span class="text-[11px] font-bold uppercase">{b.gun_ms ? '✓ ' : ''}{b.n}</span>
								</button>
							{/each}
						</div>
					{:else if stBatches.length}
						<div class="flex flex-wrap gap-2 border-t-2 border-border/15 p-3" role="tablist" aria-label="Wave">
							{#each stBatches as b (b.id)}
								<!-- a card per wave: its bibs show under the name, so a runner's batch is found at a glance -->
								<button type="button" role="tab" aria-selected={b.id === stBatchShown?.id} onclick={() => (stBatch = b.id)} class="flex w-56 flex-col gap-1 border-2 border-border p-3 text-left {b.id === stBatchShown?.id ? 'bg-primary text-primary-foreground' : 'bg-card hover:bg-accent'}">
									<span class="flex items-baseline justify-between gap-2">
										<span class="font-display text-2xl leading-none font-black uppercase">Wave {b.name} <span class="text-lg">({b.n})</span></span>
										<span class="text-xs font-bold uppercase">{b.gun_ms ? '● Started' : 'Queued'}</span>
									</span>
									{#each data.participants.filter((p) => p.batch_id === b.id) as p (p.id)}
											<span class="border-t border-current/20 pt-1 leading-tight first:border-t-0 first:pt-0">
												<span class="flex items-baseline gap-2"><span class="text-base font-bold">{p.bib}</span><span class="min-w-0 text-sm font-bold break-words">{p.name}</span></span>
											</span>
										{:else}
											<span class="text-base font-bold">No runners</span>
										{/each}
								</button>
							{/each}
						</div>
					{/if}
				</section>
			{/if}
		</div>
		{/if}

		{#if tab === 'starts'}
		<Dialog.Root open={rmTarget !== null} onOpenChange={(o) => !o && (rmTarget = null)}>
			{#if rmTarget}
				<Dialog.Content class="border-2 border-border sm:max-w-md">
					<Dialog.Header>
						<Dialog.Title class="font-display text-4xl leading-[0.85] font-black uppercase">Remove runner?</Dialog.Title>
						<Dialog.Description><b>{rmTarget.bib} {rmTarget.name}</b> will be taken out of Wave {rmTarget.batch} and go back to the free list.</Dialog.Description>
					</Dialog.Header>
					<form method="POST" action="?tab=starts&/removeFromBatch" use:enhance={() => async ({ update }) => { await update(); rmTarget = null; }} class="flex gap-2">
						<input type="hidden" name="id" value={rmTarget.id} />
						<Button type="submit" class="h-11 font-bold uppercase">Remove</Button>
						<Button type="button" variant="outline" class="h-11 border-2 font-bold uppercase" onclick={() => (rmTarget = null)}>Cancel</Button>
					</form>
				</Dialog.Content>
			{/if}
		</Dialog.Root>
		{/if}

		<!-- STATIONS -->
		{#if tab === 'stations'}
		<div class="space-y-4">
			<form method="POST" action="?tab={tab}&/addStation" use:enhance class="flex flex-wrap gap-2 border-2 border-border bg-card p-4">
				<Input name="name" placeholder="Station name (must match the name in the station app)" class="h-11 min-w-56 flex-1 border-2" required />
				<select name="kind" class="h-11 border-2 border-border bg-card px-3">
					<option value="start">Start</option>
					<option value="checkpoint">Checkpoint</option>
					<option value="finish">Finish</option>
				</select>
				<Input name="label" maxlength={60} placeholder="Label on the boards (optional), e.g. Wall ball" class="h-11 w-64 border-2" />
				<Button type="submit" class="h-11 font-bold uppercase">Add</Button>
			</form>
			<ul class="divide-y-2 divide-border border-2 border-border bg-card">
				{#each data.stations as s (s.id)}
					{@const lk = linkOf(s.name)}
					{#if stEdit === s.id}
					<li class="p-3">
						<form method="POST" action="?tab={tab}&/editStation" use:enhance={() => async ({ result, update }) => { await update({ reset: false }); if (result.type === 'success') stEdit = null; }} class="flex flex-wrap items-end gap-2">
							<input type="hidden" name="id" value={s.id} />
							<label class="block text-sm font-bold uppercase">Name <span class="font-normal normal-case text-muted-foreground">(same as in the station app)</span><Input name="name" value={s.name} required class="mt-1 h-11 min-w-56 border-2" /></label>
							<label class="block text-sm font-bold uppercase">Kind<select name="kind" value={s.kind} class="mt-1 block h-11 border-2 border-border bg-card px-3"><option value="start">Start</option><option value="checkpoint">Checkpoint</option><option value="finish">Finish</option></select></label>
							<label class="block text-sm font-bold uppercase">Label on the boards<Input name="label" value={s.label} maxlength={60} placeholder="e.g. Wall ball" class="mt-1 h-11 w-56 border-2" /></label>
							<Button type="submit" class="h-11 font-bold uppercase">Save</Button>
							<Button type="button" variant="outline" class="h-11 border-2 font-bold uppercase" onclick={() => (stEdit = null)}>Cancel</Button>
						</form>
						<p class="mt-2 text-sm text-muted-foreground">Renaming: the station app must send the new name too, or its new reads land under "Reads that match no station". Reads already in keep counting.</p>
					</li>
					{:else}
					<li class="flex items-center justify-between p-3">
						<span class="flex items-center gap-3">
							<span class="border-2 border-border px-2 font-bold text-white uppercase" style="background:{kindColor(s.kind)}">{s.kind}</span>
							<span class="text-xl font-bold uppercase">{s.name}{#if s.label} <span class="font-normal normal-case">({s.label})</span>{/if}</span>
							<span class="ml-2 inline-flex items-center gap-2 font-bold uppercase" title={linkWho(s.name)}><span class="inline-block size-4 border-2 border-border" style="background:{linkColor(lk)}"></span>{linkWords[lk]}{linkWho(s.name) ? ` · ${linkWho(s.name)}` : ''}</span>
						</span>
						<div class="flex items-center gap-2">
							{#if s.kind === 'checkpoint'}
								{#each [['up', 'Up'], ['down', 'Down']] as [dir, label]}
									<form method="POST" action="?tab={tab}&/moveStation" use:enhance>
										<input type="hidden" name="id" value={s.id} />
										<input type="hidden" name="dir" value={dir} />
										<Button type="submit" variant="outline" size="sm" class={small}>{label}</Button>
									</form>
								{/each}
							{/if}
							<Button type="button" variant="outline" size="sm" class={small} onclick={() => (stEdit = s.id)}>Edit</Button>
							<form method="POST" action="?tab={tab}&/deleteStation" use:enhance>
								<input type="hidden" name="id" value={s.id} />
								<Button type="button" onclick={(e) => confirmSubmit('Delete station?', `Delete ${s.name}? It is taken out of every category's course.`, 'Delete', e)} variant="outline" size="sm" class={small}>Delete</Button>
							</form>
						</div>
					</li>
					{/if}
				{/each}
			</ul>
			{#if form?.coursesSaved}<p class="border-2 border-border bg-card p-3 font-bold">Courses saved.</p>{/if}
			<CourseEditor categories={data.categories} stations={data.stations} courses={data.courses} />
		</div>
		{/if}

		<!-- ROUTE -->
		{#if tab === 'route'}
			{#if form?.routeSaved}<p class="border-2 border-border bg-card p-3 font-bold">Route saved.</p>{/if}
			{#if form?.stationRouteSaved}<p class="border-2 border-border bg-card p-3 font-bold">Station saved.</p>{/if}
			<RouteEditor slug={data.event.slug} categories={data.categories} routes={data.routes} stationKm={data.stationKm} stations={data.stations} courses={data.courses} {tab} />
		{/if}

		<!-- AWARDS -->
		{#if tab === 'awards'}
		<div class="flex flex-wrap gap-2 print:hidden" role="tablist" aria-label="Awards">
			{#each [['list', 'Awards'], ['settings', 'Settings']] as [id, label]}
				<button type="button" role="tab" aria-selected={awardsView === id} onclick={() => (awardsView = id as 'list' | 'settings')} class="h-11 border-2 border-border px-4 font-display text-2xl font-black uppercase {awardsView === id ? 'bg-primary text-primary-foreground' : 'bg-card'}">{label}</button>
			{/each}
		</div>
		{#if awardsView === 'settings'}
		<AwardsEditor categories={data.categories} awards={data.awards} extraFields={data.extraFields} preview={data.awardPreview} people={data.participants} slug={data.event.slug} />
		{/if}
		{/if}

		<!-- PROGRESS: who has reached which station -->
		{#if tab === 'progress'}
		<div class="space-y-5">
			<div class="space-y-2 border-2 border-border bg-card p-4 print:hidden">
				<h2 class="flex flex-wrap items-baseline gap-3 font-display text-2xl font-black uppercase">What the public live board shows {#if relMsg}<span class="text-base font-bold tracking-wide {relMsg.startsWith('Not') ? 'text-destructive' : 'text-muted-foreground'}" role="status">{relMsg}</span>{/if}</h2>
				<p class="text-muted-foreground">Finishes stay off the live board until you release them. <b>Results pending</b> shows live progress and marks finishers as FINISHED with their start time, but holds back finish times, ranks and awards.</p>
				<div class="flex flex-wrap items-center gap-3 border-b-2 border-border/15 pb-3"><span class="w-40 font-bold uppercase">All categories</span>{@render releaseButtons('all', 0, allLevel)}</div>
				{#if progShown}
					{#each data.categories.filter((c) => c.id === progShown.id) as cat (cat.id)}
						<div class="flex flex-wrap items-center gap-3"><span class="w-40 font-display text-2xl leading-none font-black uppercase">{cat.name}</span>{@render releaseButtons('category', cat.id, catLevel(cat.id))}</div>
					{/each}
					{#if progBatches.length}
						<!-- one card per wave: its bibs, how many finished, what the board shows, and its own buttons; folded so many batches don't bury the table -->
						<details class="group border-2 border-border">
						<summary class="flex cursor-pointer list-none items-center gap-3 p-3 font-display text-xl font-black uppercase select-none [&::-webkit-details-marker]:hidden">
							<span class="inline-block transition-transform group-open:rotate-90" aria-hidden="true">▶</span>
							Waves ({progBatches.length})
							<span class="font-sans text-sm font-bold tracking-wide text-muted-foreground">{progBatches.filter((b) => b.gun_ms).length} started · {progBatches.filter((b) => (batchLevel(b) ?? catLevel(b.category_id)) === 'released').length} released</span>
						</summary>
						<ul class="grid gap-3 border-t-2 border-border p-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
							{#each progBatches as b (b.id)}
								{@const own = batchLevel(b)}
								{@const shows = own ?? catLevel(b.category_id)}
								{@const bibs = data.participants.filter((p) => p.batch_id === b.id).map((p) => p.bib)}
								{@const st = countStates(bibs)}
								<li class="flex flex-col gap-2 border-2 p-3 {shows === 'released' ? 'border-start' : 'border-border'}">
									<button type="button" onclick={() => (progBatch = b.id)} class="text-left" title="Show only this wave in the table below">
										<span class="flex items-baseline justify-between gap-2">
											<span class="font-display text-2xl leading-none font-black uppercase">Wave {b.name} <span class="text-lg">({bibs.length})</span></span>
											<span class="text-xs font-bold uppercase">{b.gun_ms ? '● Started' : 'Queued'}</span>
										</span>
										<span class="mt-1 block font-bold break-words">{bibs.join(', ') || 'No runners'}</span>
										<span class="block text-sm text-muted-foreground">{st.finished} of {bibs.length} finished · {st.course} on course</span>
									</button>
									<span class="text-sm font-bold uppercase">Live board: <span class={shows === 'released' ? 'text-start' : ''}>{levelName[shows as keyof typeof levelName]}</span>{own === null ? ' (follows category)' : ''}</span>
									{@render releaseButtons('batch', b.id, own, true, true)}
								</li>
							{/each}
						</ul>
						</details>
					{/if}
				{/if}
			</div>
			{#if data.progressData.length > 1}
				<div class="flex flex-wrap gap-2 print:hidden" role="tablist" aria-label="Category">
					{#each data.progressData as c (c.id)}
						<button type="button" role="tab" aria-selected={c.id === progShown?.id} onclick={() => ((progCat = c.id), (progBatch = 'all'))} class="h-11 border-2 border-border px-4 font-display text-2xl font-black uppercase {c.id === progShown?.id ? 'bg-primary text-primary-foreground' : 'bg-card'}">{c.name}</button>
					{/each}
				</div>
			{/if}
			{#if progBatches.length}
				<div class="flex flex-wrap gap-2 print:hidden" role="tablist" aria-label="Wave">
					{#each [['all', 'All waves'], ...progBatches.map((b) => [b.id, b.name]), ['none', 'No wave']] as [id, label]}
						<button type="button" role="tab" aria-selected={id === progBatch} onclick={() => (progBatch = id as typeof progBatch)} class="h-11 border-2 border-border px-4 text-lg font-bold uppercase {id === progBatch ? 'bg-primary text-primary-foreground' : 'bg-card'}">{label}</button>
					{/each}
				</div>
			{/if}
			{#each progShown ? [progShown] : [] as c (c.id)}
				{@const flagged = progRows.filter((r) => r.missed.length).length}
				{@const byHand = progRows.reduce((n, r) => n + r.src.filter((k) => k && k !== 'rfid').length, 0)}
				{@const penalised = progRows.filter((r) => r.penalty)}
				{@const missedReads = progRows.reduce((n, r) => n + r.missed.length, 0)}
				{@const corrected = progRows.filter((r) => overrideOf(r.bib)).length}
				{@const pmin = (ms: number) => Math.round((ms / 60000) * 100) / 100}
				<h2 class="hidden font-display text-3xl font-black uppercase print:block">{data.event.name} · Progress · {c.name}{progBatch === 'all' || !progBatches.length ? '' : progBatch === 'none' ? ' · No wave' : ` · Wave ${progBatches.find((b) => b.id === progBatch)?.name ?? ''}`} <span class="text-base font-normal">printed {new Date(now).toLocaleString()}</span></h2>
				<section class="border-2 border-border bg-card print:border-0 print:[print-color-adjust:exact] print:[zoom:0.65]">
					<h3 class="flex flex-wrap items-center justify-between gap-2 bg-primary px-4 py-2 font-display text-3xl font-black text-primary-foreground uppercase">
						<span class="flex flex-wrap items-center gap-3">
							{c.name}
							<!-- search sits in the header, beside the category name -->
							<Input type="search" bind:value={progQ} placeholder="Search by bib or name" autocomplete="off" class="h-9 w-56 border-2 bg-card font-sans text-base font-normal tracking-normal text-foreground normal-case sm:w-72 print:hidden" aria-label="Search runners in {c.name}" />
							{#if progQ.trim()}<span role="status" class="font-sans text-base font-normal tracking-wide normal-case print:hidden">Showing <b>{progTableRows.length}</b> of <b>{progRows.length}</b></span>{/if}
						</span>
						<span class="text-base font-normal tracking-wide">{progRows.filter((r) => r.state === 'finished').length} finished · {progRows.filter((r) => r.start !== null).length} started · {progRows.length} registered{flagged ? ` · ${flagged} to check` : ''}</span>
						<button type="button" class="border-2 border-primary-foreground px-3 py-1 text-sm font-bold tracking-wide uppercase print:hidden" onclick={printProgress}>Print</button>
					</h3>
					<p class="flex flex-wrap items-center gap-x-4 gap-y-1 border-b-2 border-border px-4 py-2 text-sm print:[print-color-adjust:exact]">
						<span class="font-bold uppercase">Legend:</span>
						<span><b class="text-red-600 dark:text-red-400">■ Red</b> = override (corrected by the admin)</span>
						<span><b class="text-blue-600 dark:text-blue-400">■ Blue</b> = marshal tap</span>
						<span><b class="text-green-700 dark:text-green-400">■ Green</b> = RFID reader</span>
						<span><b>■ Black</b> = station tap or admin entry</span>
						<span class="text-muted-foreground"><b>{byHand}</b> read{byHand === 1 ? '' : 's'} not from the reader</span>
					</p>
					{#key `${c.id}-${progBatch}-${progQ}`}<ProgressTable course={c.course} rows={progTableRows} category={c.name} flags pageSize={printing ? 0 : 20} still={printing} onOverride={(r) => openOverride({ bib: r.bib, name: r.name, finishAt: r.at[c.course.findIndex((s) => s.kind === 'finish')] ?? null, ...finishOf(c.course, r), cps: c.course.flatMap((s, i) => (s.kind === 'checkpoint' ? [{ id: s.id, name: s.name, at: r.at[i], out: outOf(r, i) }] : [])) })} onPenalty={(r) => openPenalty(r)} onWait={(r) => openPenalty(r, 'wait')} onRemoveWait={(r) => openRemoveWait(r, c.course)} overridden={(bib) => !!overrideOf(bib)} changes={(bib) => ({ voided: data.adminVoided.filter((v) => v.bib === bib), override: overrideOf(bib), penaltyNote: data.participants.find((p) => p.bib === bib)?.penalty_note, waitNote: data.participants.find((p) => p.bib === bib)?.wait_note, waitCfg: data.waitCfg })} release={runnerRelease} batchOf={progBatchCol} />{/key}
				</section>
				<!-- print only: the summary that closes the printed sheet -->
				<section class="hidden space-y-3 border-2 border-black p-4 text-black print:block print:break-inside-avoid">
					<h3 class="font-display text-2xl font-black uppercase">Summary · {c.name}</h3>
					<p><b>{progRows.length}</b> registered · <b>{progRows.filter((r) => r.start !== null).length}</b> started · <b>{progRows.filter((r) => r.state === 'on-course').length}</b> on course · <b>{progRows.filter((r) => r.state === 'not-started').length}</b> not started · <b>{progRows.filter((r) => r.state === 'finished').length}</b> finished · <b>{flagged}</b> to check</p>
					<table class="w-full border-collapse text-sm">
						<thead><tr class="border-b-2 border-black text-left"><th class="py-1">Station</th><th>Read</th><th>Missed</th><th>Hand-entered</th></tr></thead>
						<tbody>
							{#each c.course as s, i (s.id)}
								<tr class="border-b border-black/30">
									<td class="py-1 font-bold uppercase">{s.name}</td>
									<td>{progRows.filter((r) => (s.kind === 'start' ? r.start !== null || r.at[i] !== null : r.at[i] !== null)).length}</td>
									<td>{progRows.filter((r) => r.missed.includes(s.name)).length}</td>
									<td>{progRows.filter((r) => r.src[i] && r.src[i] !== 'rfid').length}</td>
								</tr>
							{/each}
						</tbody>
					</table>
					<p><b>{flagged}</b> runner{flagged === 1 ? '' : 's'} missed at least one checkpoint · <b>{missedReads}</b> missed read{missedReads === 1 ? '' : 's'} in total · <b>{byHand}</b> read{byHand === 1 ? '' : 's'} not from the reader</p>
					{#if penalised.length}
						<div>
							<p><b>{penalised.length}</b> runner{penalised.length === 1 ? '' : 's'} with a penalty · <b>{pmin(penalised.reduce((n, r) => n + (r.penalty ?? 0), 0))} min</b> in total</p>
							<ul class="list-disc pl-5">
								{#each penalised as r (r.bib)}<li>{r.bib} {r.name} · +{pmin(r.penalty ?? 0)} min{data.participants.find((p) => p.bib === r.bib)?.penalty_note ? ` · ${data.participants.find((p) => p.bib === r.bib)?.penalty_note}` : ''}</li>{/each}
							</ul>
						</div>
					{/if}
					{#if corrected}<p><b>{corrected}</b> finish time{corrected === 1 ? '' : 's'} corrected by the admin</p>{/if}
					<div class="grid grid-cols-3 gap-6 pt-8 text-sm"><span class="border-t border-black pt-1">Prepared by</span><span class="border-t border-black pt-1">Checked by</span><span class="border-t border-black pt-1">Date and time: {new Date(now).toLocaleString()}</span></div>
				</section>
				<!-- per checkpoint: who has passed and who has not yet (the start counts a gun start too, like the table) -->
				<section class="border-2 border-border bg-card print:hidden">
					<h3 class="bg-primary px-4 py-2 font-display text-3xl font-black text-primary-foreground uppercase">By checkpoint</h3>
					<div class="grid gap-4 p-4 md:grid-cols-2">
						{#each c.course as s, i (s.id)}
							{@const passed = progRows.filter((r) => (s.kind === 'start' ? r.start !== null || r.at[i] !== null : r.at[i] !== null))}
							{@const waiting = progRows.filter((r) => !passed.includes(r))}
							<div class="border-2 border-border/15 p-3">
								<h4 class="font-display text-2xl font-black uppercase">{s.name} <span class="text-base font-normal text-muted-foreground">{passed.length} passed · {waiting.length} not yet</span></h4>
								<p class="mt-2 text-sm font-bold uppercase">Passed</p>
								<p class="break-words">{passed.length ? passed.map((r) => r.bib).join(', ') : '—'}</p>
								<p class="mt-2 text-sm font-bold uppercase">Not yet</p>
								<p class="break-words text-muted-foreground">{waiting.length ? waiting.map((r) => r.bib).join(', ') : '—'}</p>
							</div>
						{/each}
					</div>
				</section>
			{:else}
				<p class="border-2 border-border bg-card p-4 text-muted-foreground">No participants yet.</p>
			{/each}
		</div>
		{/if}

		<!-- RACE-DAY CHECK: what is not ready before the gun -->
		{#if tab === 'ready'}
		{@const fails = checks.filter((c) => c.level === 'fail').length}
		{@const warns = checks.filter((c) => c.level === 'warn').length}
		<div class="space-y-3">
			<p class="border-2 border-border bg-card p-4 text-lg font-bold" role="status">
				{fails || warns ? `${fails} problem${fails === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}` : 'Ready: nothing to fix.'}
				<span class="font-normal text-muted-foreground">Updates live as station laptops come online.</span>
			</p>
			<ul class="divide-y-2 divide-border/15 border-2 border-border bg-card">
				{#each checks as c, i (i)}
					<li class="flex flex-wrap items-center gap-3 p-3">
						<span class="w-16 shrink-0 border-2 border-border px-2 text-center text-sm font-bold uppercase" style="background:{checkColor[c.level]}">{c.level === 'ok' ? 'Info' : c.level === 'warn' ? 'Check' : 'Fix'}</span>
						<span class="flex-1">{c.text}</span>
						<a class="font-bold underline" href="?tab={c.tab}">{titles[c.tab]}</a>
					</li>
				{/each}
			</ul>
		</div>
		{/if}

		<!-- STILL ON COURSE: for the sweeper and the safety team -->
		{#if tab === 'sweep'}
		<div class="space-y-4">
			<div class="flex flex-wrap items-center gap-2 print:hidden">
				{#if data.progressData.length > 1}
					{#each [['all', 'All'] as const, ...data.progressData.map((c) => [c.id, c.name] as const)] as [id, label]}
						<button type="button" aria-pressed={id === sweepCat} onclick={() => (sweepCat = id)} class="h-11 border-2 border-border px-4 font-display text-2xl font-black uppercase {id === sweepCat ? 'bg-primary text-primary-foreground' : 'bg-card'}">{label}</button>
					{/each}
				{/if}
				<Button class="h-11 font-bold uppercase" onclick={() => window.print()}>Print</Button>
			</div>
			<h2 class="hidden font-display text-4xl font-black uppercase print:block">{data.event.name} · Still on course · {phTime(now)}</h2>
			<section class="border-2 border-border bg-card">
				<h3 class="bg-primary px-4 py-2 font-display text-3xl font-black text-primary-foreground uppercase print:text-black">On course: {sweep.out.length}</h3>
				<p class="px-4 py-2 text-muted-foreground">Seen at a checkpoint but not finished. Longest without a read first; over 30 minutes is marked.</p>
				<Table.Root>
					<Table.Header><Table.Row><Table.Head>Bib</Table.Head><Table.Head>Name</Table.Head><Table.Head>Category</Table.Head><Table.Head>Last seen at</Table.Head><Table.Head>Clock</Table.Head><Table.Head>Ago</Table.Head><Table.Head>Race time</Table.Head></Table.Row></Table.Header>
					<Table.Body>
						{#each sweep.out as r (r.category + r.bib)}
							{@const silent = now - r.lastAt > SILENT_MS}
							<Table.Row class={silent ? 'font-bold text-destructive' : ''}>
								<Table.Cell>{r.bib}</Table.Cell><Table.Cell>{r.name}</Table.Cell><Table.Cell>{r.category}</Table.Cell><Table.Cell>{r.last}</Table.Cell>
								<Table.Cell>{phTime(r.lastAt)}</Table.Cell><Table.Cell>{ago(r.lastAt, now)}{silent ? ' ⚠' : ''}</Table.Cell><Table.Cell>{r.raceMs === null ? '—' : hms(r.raceMs)}</Table.Cell>
							</Table.Row>
						{:else}
							<Table.Row><Table.Cell colspan={7} class="text-muted-foreground">Nobody is out on course.</Table.Cell></Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			</section>
			{#if sweep.noRead.length}
				<section class="border-2 border-border bg-card p-4">
					<h3 class="font-display text-2xl font-black uppercase">No read since the start: {sweep.noRead.length}</h3>
					<p class="text-muted-foreground">Their category has started but they have no read on course. Most likely they did not run; check with the start marshal.</p>
					<p class="mt-2 break-words">{sweep.noRead.map((r) => `${r.bib} ${r.name}${sweepCat === 'all' ? ` (${r.category})` : ''}`).join(' · ')}</p>
				</section>
			{/if}
		</div>
		{/if}

		<!-- RESULTS: ranked list per category, to read, print or export -->
		{#if tab === 'results' || (tab === 'awards' && awardsView === 'list')}
		{@const isRes = tab === 'results'}
		<div class="space-y-5">
			<div class="flex flex-wrap items-center gap-2 print:hidden">
				<a class="inline-flex h-11 items-center border-2 border-border bg-card px-5 font-bold uppercase hover:bg-accent" href="/admin/{data.event.slug}/export?kind={isRes ? 'results' : 'winners'}&mode=gun" download>Download CSV</a>
				{#if isRes}<a class="inline-flex h-11 items-center border-2 border-border bg-card px-5 font-bold uppercase hover:bg-accent" href="/admin/{data.event.slug}/export?kind=sheet" download title="All Men, All Women and All Mixed on one sheet, plus a tab for each, fastest first, with the time spent at every station. Times read like 0:20:07.">Download results sheet (Excel)</a>{/if}
				{#if resSel === 'all'}<Button class="h-11 font-bold uppercase" onclick={() => window.print()}>Print all</Button>{/if}
				<p class="text-muted-foreground">{isRes ? 'Ranked as set under Categories.' : 'The podium for every award.'}</p>
			</div>
			{#if data.resultsData.length > 1}
				<div class="flex flex-wrap gap-2 print:hidden" role="tablist" aria-label="Category">
					{#each [...data.resultsData.map((c) => [c.id, c.name] as const), ['all', 'All'] as const] as [id, label]}
						<button type="button" role="tab" aria-selected={id === (resSel ?? data.resultsData[0]?.id)} onclick={() => (resSel = id)} class="h-11 border-2 border-border px-4 font-display text-2xl font-black uppercase {id === (resSel ?? data.resultsData[0]?.id) ? 'bg-primary text-primary-foreground' : 'bg-card'}">{label}</button>
					{/each}
				</div>
			{/if}
			<h2 class="hidden font-display text-4xl font-black uppercase print:block">{data.event.name} · {isRes ? 'Results' : 'Award list'}</h2>
			{#each resShown as c, i (c.id)}
				<section class="border-2 border-border bg-card {i ? 'print:break-before-page' : ''}">
					<h3 class="flex flex-wrap items-baseline justify-between gap-2 bg-primary px-4 py-2 font-display text-3xl font-black text-primary-foreground uppercase print:text-black">
						<span>{c.name}</span>
						<span class="flex items-center gap-3">
							<span class="text-base font-normal tracking-wide">{c.rows.length} finished · {c.total} registered</span>
							{#if resSel !== 'all'}<button type="button" class="border-2 border-primary-foreground px-3 py-1 text-sm font-bold tracking-wide uppercase print:hidden" onclick={() => window.print()}>Print</button>{/if}
						</span>
					</h3>
					<p class="border-b-2 border-border/15 px-4 py-2 text-muted-foreground">Ranked by: {c.rankBy === 'finish' ? 'first across the finish line' : c.rankBy === 'chip' ? "shortest time from each runner's own start read" : 'shortest time from the category or wave start'}</p>
					{#if c.badStart}
						<p class="border-b-2 border-border/15 px-4 py-2 font-bold text-destructive" role="alert">{c.badStart} {c.badStart === 1 ? 'runner has' : 'runners have'} a finish at or before the start time, so no time — the start was probably set too late. Correct it on the Categories page; no reads were lost.</p>
					{/if}
					{#if c.noStart}
						<p class="border-b-2 border-border/15 px-4 py-2 font-bold text-destructive" role="alert">{c.noStart} {c.noStart === 1 ? 'runner has' : 'runners have'} crossed the finish but {c.noStart === 1 ? 'has' : 'have'} no start time — press Start for this category, or add their start read on the Reads page.</p>
					{/if}
					{#if isRes}
						<Table.Root>
							<Table.Header>
								<Table.Row>{#each ['Rank', 'Bib', 'Name', 'Gender', 'Age', 'Elapsed', 'Penalty', 'Wait', 'Total'] as h}<Table.Head class="font-bold tracking-wide uppercase">{h}</Table.Head>{/each}</Table.Row>
							</Table.Header>
							<Table.Body>
								{#each c.rows as r (r.bib)}
									<Table.Row class="print:break-inside-avoid">
										<Table.Cell class="font-display text-2xl font-black">{r.rank}</Table.Cell>
										<Table.Cell class="font-bold">{r.bib}</Table.Cell>
										<Table.Cell>{r.name || '—'}</Table.Cell>
										<Table.Cell>{genderLabel(r.gender) || '—'}</Table.Cell>
										<Table.Cell>{r.age ?? '—'}</Table.Cell>
										<Table.Cell class="tabular-nums">{fmt(r.time! - (r.penalty ?? 0) + (r.wait ?? 0))}</Table.Cell>
											<Table.Cell class="tabular-nums {r.penalty ? 'font-bold text-destructive' : 'text-muted-foreground'}">{r.penalty ? '+' + fmt(r.penalty) : '—'}</Table.Cell>
											<Table.Cell class="tabular-nums {r.wait ? 'font-bold text-start' : 'text-muted-foreground'}">{r.wait ? '−' + fmt(r.wait) : '—'}</Table.Cell>
											<Table.Cell class="font-bold tabular-nums">{fmt(r.time!)}</Table.Cell>
									</Table.Row>
								{:else}
									<Table.Row><Table.Cell colspan={9} class="p-4 text-muted-foreground">No finishers yet.</Table.Cell></Table.Row>
								{/each}
							</Table.Body>
						</Table.Root>
					{:else}
						<div class="space-y-4 p-4">
							{#each c.awards as a (a.key)}
								<div class="border-2 border-border/15 p-3 print:break-inside-avoid">
									<h4 class="font-display text-2xl font-black uppercase">{a.name}</h4>
									<ol class="mt-1 divide-y divide-border/15">
										{#each a.winners as w (w.place + w.bib)}
											<li class="flex items-baseline gap-3 py-1"><span class="w-6 font-display text-xl font-black">{w.place}</span><span class="font-bold">{w.bib}</span><span class="flex-1">{w.name || '—'}</span><span class="font-bold tabular-nums">{fmt(w.time)}</span></li>
										{/each}
									</ol>
								</div>
							{:else}
								<p class="text-muted-foreground">No awards yet.</p>
							{/each}
						</div>
					{/if}
				</section>
			{:else}
				<p class="border-2 border-border bg-card p-4 text-muted-foreground">No categories with runners yet.</p>
			{/each}
		</div>
		{/if}

		<!-- TALLY: printable sheets to write finish times by hand, one wave per long bond page -->
		{#if tab === 'tally'}
		{@const sheets = groupTally(printable, data.batches, data.participants)}
		<div class="space-y-5">
			<div class="flex flex-wrap items-center gap-3 print:hidden">
				<Button class="h-11 font-bold uppercase" onclick={() => window.print()} disabled={!sheets.length}>Print tally sheets</Button>
				<p class="text-muted-foreground">One sheet per category and wave, runners by bib, packed onto each page (a wave is never split across pages unless it is longer than a page). Prints on long bond paper (8.5 &times; 13 in): pick that size in the print dialog if it is not already selected.</p>
			</div>
			{@render catPicker()}
			{#each sheets as s}
				<section class="border-2 border-border bg-card p-4 print:mb-4 print:break-inside-avoid print:border-0 print:p-0">
					<div class="mb-1 flex items-baseline justify-between gap-3">
						<div>
							<h2 class="font-display text-xl leading-none font-black uppercase">{s.category} &middot; {s.batch} <span class="font-sans text-xs font-bold">&mdash; {data.event.name}</span></h2>
						</div>
						<div class="flex items-baseline gap-4 text-xs font-bold whitespace-nowrap uppercase"><span>Checkpoint #: <span class="inline-block w-24 border-b border-black align-baseline">&nbsp;</span></span><span>{s.runners.length} runners</span></div>
					</div>
					<table class="w-full table-fixed border-collapse border-2 border-black text-left">
						<thead>
							<tr class="border-b-2 border-black bg-black/5 text-xs font-bold uppercase">
								<th class="border border-black w-8 px-1 py-0.5">#</th><th class="border border-black w-16 px-1 py-0.5">Bib</th><th class="border border-black px-1 py-0.5">Name of participant</th><th class="border border-black w-60 px-1 py-0.5">Time (write here)</th>
							</tr>
						</thead>
						<tbody>
							{#each s.runners as r, n (r.bib)}
								<tr class="h-[0.3in] border-b border-black print:break-inside-avoid">
									<td class="border border-black px-1 text-xs">{n + 1}</td>
									<td class="font-display border border-black px-1 text-lg leading-none font-black">{r.bib}</td>
									<td class="border border-black px-1 text-sm leading-tight font-bold break-words uppercase">{r.name || '—'}</td>
									<td class="border border-black"></td>
								</tr>
							{/each}
						</tbody>
					</table>
				</section>
			{:else}
				<p class="text-muted-foreground">{printCats.length ? 'No runners in the selected categories.' : 'No participants yet.'}</p>
			{/each}
		</div>
		{/if}

		<!-- BIB LIST: organizer checklist, tick each runner once registered and their bib is written -->
		{#if tab === 'bibs'}
		<!-- teams (duo/relay) expand to one row per runner, all under the team's bib -->
		{@const batchSheets = groupTally(printable,data.batches, data.participants.flatMap((p) => (p.members?.length ? p.members.map((m: { name: string }) => ({ ...p, name: m.name })) : [p])))}
		{@const sheets = bibView === 'category' ? byCategory(batchSheets) : batchSheets}
		<div class="space-y-5">
			<div class="flex flex-wrap items-center gap-3 print:hidden">
				<Button class="h-11 font-bold uppercase" onclick={() => window.print()} disabled={!sheets.length}>Print bib list</Button>
				<div class="flex gap-2" role="group" aria-label="List by">
					{#each [['batch', 'Per wave'], ['category', 'Per category']] as [id, label]}
						<button type="button" aria-pressed={bibView === id} class="h-11 border-2 border-border px-4 font-bold uppercase {bibView === id ? 'bg-primary text-primary-foreground' : 'bg-card hover:bg-accent'}" onclick={() => (bibView = id as 'batch' | 'category')}>{label}</button>
					{/each}
				</div>
				<p class="text-muted-foreground">Checklist for the organizer: tick each runner once they have registered and their bib is written. {bibView === 'batch' ? 'One list per category and wave, packed onto each page (a wave is never split across pages unless it is longer than a page)' : 'One list per category, starting on a new page'}, runners by bib. Prints on long bond paper (8.5 &times; 13 in).</p>
			</div>
			{@render catPicker()}
			{#each sheets as s, i}
				<section class="border-2 border-border bg-card p-4 print:border-0 print:p-0 {bibView === 'category' ? `print:break-inside-auto ${i ? 'print:break-before-page' : ''}` : 'print:mb-4 print:break-inside-avoid'}">
					<div class="mb-1 flex items-baseline justify-between gap-3">
						<h2 class="font-display text-xl leading-none font-black uppercase">{s.category}{s.batch ? ` · ${s.batch}` : ''} <span class="font-sans text-xs font-bold">&mdash; {data.event.name}</span></h2>
						<span class="text-xs font-bold whitespace-nowrap uppercase">{s.runners.length} runners</span>
					</div>
					<table class="w-full table-fixed border-collapse border-2 border-black text-left">
						<thead>
							<tr class="border-b-2 border-black bg-black/5 text-xs font-bold uppercase">
								<th class="border border-black w-10 px-1 py-0.5 text-center">&check;</th><th class="border border-black w-8 px-1 py-0.5">#</th><th class="border border-black w-20 px-1 py-0.5">Bib</th><th class="border border-black px-1 py-0.5">Name of participant</th><th class="border border-black w-48 px-1 py-0.5">Remarks</th>
							</tr>
						</thead>
						<tbody>
							{#each s.runners as r, n (n)}
								<tr class="h-[0.3in] border-b border-black print:break-inside-avoid">
									<td class="border border-black text-center"><span class="inline-block size-4 border-2 border-black align-middle"></span></td>
									<td class="border border-black px-1 text-xs">{n + 1}</td>
									<td class="font-display border border-black px-1 text-lg leading-none font-black">{r.bib}</td>
									<td class="border border-black px-1 text-sm leading-tight font-bold break-words uppercase">{r.name || '—'}</td>
									<td class="border border-black"></td>
								</tr>
							{/each}
						</tbody>
					</table>
					<div class="mt-2 flex justify-end gap-6 text-xs font-bold uppercase">
						<span>Checked: <span class="inline-block w-12 border-b border-black">&nbsp;</span> / {s.runners.length}</span>
						<span>Checked by: <span class="inline-block w-40 border-b border-black">&nbsp;</span></span>
					</div>
				</section>
			{:else}
				<p class="text-muted-foreground">{printCats.length ? 'No runners in the selected categories.' : 'No participants yet.'}</p>
			{/each}
		</div>
		{/if}

		<!-- MARSHAL TAP LIST: every bib on one list, for a marshal writing times by hand -->
		{#if tab === 'marshal'}
		{@const catName = new Map(data.categories.map((c: { id: number; name: string }) => [c.id, c.name]))}
		{@const rows = data.participants.filter((p) => !printCats.includes(catName.get(p.category_id) ?? '')).sort((a, b) => a.bib.localeCompare(b.bib, undefined, { numeric: true }))}
		<div class="space-y-5">
			<div class="flex flex-wrap items-center gap-3 print:hidden">
				<Button class="h-11 font-bold uppercase" onclick={() => window.print()} disabled={!rows.length}>Print marshal tap list</Button>
				{@render catPicker()}
				<p class="text-muted-foreground">Every bib on one list, by bib number. Teams show the team name. Prints on long bond paper (8.5 &times; 13 in).</p>
			</div>
			<section class="border-2 border-border bg-card p-4 print:border-0 print:p-0">
				<div class="mb-1 flex items-baseline justify-between gap-3">
					<h2 class="font-display text-xl leading-none font-black uppercase">Marshal tap list <span class="font-sans text-xs font-bold">&mdash; {data.event.name}</span></h2>
					<div class="flex items-baseline gap-4 text-xs font-bold whitespace-nowrap uppercase"><span>Checkpoint #: <span class="inline-block w-24 border-b border-black align-baseline">&nbsp;</span></span><span>{rows.length} bibs</span></div>
				</div>
				<table class="w-full table-fixed border-collapse border-2 border-black text-left">
					<thead>
						<tr class="border-b-2 border-black bg-black/5 text-xs font-bold uppercase">
							<th class="border border-black w-20 px-1 py-0.5">Bib</th><th class="border border-black px-1 py-0.5">Team name or name</th><th class="border border-black w-60 px-1 py-0.5">Time</th>
						</tr>
					</thead>
					<tbody>
						{#each rows as r (r.bib)}
							<tr class="h-[0.3in] border-b border-black print:break-inside-avoid">
								<td class="font-display border border-black px-1 text-lg leading-none font-black">{r.bib}</td>
								<td class="border border-black px-1 text-sm leading-tight font-bold break-words uppercase">{r.name || '—'}</td>
								<td class="border border-black"></td>
							</tr>
						{:else}
							<tr><td colspan="3" class="px-1 py-2 text-muted-foreground">No participants yet.</td></tr>
						{/each}
					</tbody>
				</table>
			</section>
		</div>
		{/if}

		<!-- WAVE RELEASE TALLY: blank A4 sheet, filled in by hand as each wave is sent off -->
		{#if tab === 'release'}
		<div class="space-y-5">
			<div class="flex flex-wrap items-center gap-3 print:hidden">
				<Button class="h-11 font-bold uppercase" onclick={() => window.print()}>Print wave release tally</Button>
				<label class="flex items-center gap-2 font-bold uppercase">Rows <input type="number" min="1" max="200" bind:value={releaseRows} class="h-11 w-20 border-2 border-border bg-card px-2" /></label>
				<Button variant="outline" class="h-11 border-2 font-bold uppercase" onclick={() => (releaseRows = RELEASE_ROWS_A4)}>Fit one page</Button>
				<p class="text-muted-foreground">A blank sheet to fill in by hand. {RELEASE_ROWS_A4} rows fill one A4 page; more rows continue on the next page. Pick A4 in the print dialog if it is not already selected.</p>
			</div>
			<section class="border-2 border-border bg-card p-4 print:border-0 print:p-0">
				<div class="mb-2 flex items-baseline justify-between gap-4">
					<h2 class="font-display text-2xl leading-none font-black uppercase">Wave release tally <span class="font-sans text-xs font-bold">&mdash; {data.event.name}</span></h2>
					<span class="text-sm font-bold whitespace-nowrap uppercase">Category: <span class="inline-block w-56 border-b-2 border-black align-baseline">&nbsp;</span></span>
				</div>
				<table class="w-full table-fixed border-collapse border-2 border-black text-left">
					<thead>
						<tr class="border-b-2 border-black bg-black/5 text-xs font-bold uppercase">
							<th class="w-20 border border-black px-1 py-1">Wave</th><th class="border border-black px-1 py-1">Bibs</th><th class="w-32 border border-black px-1 py-1">Time</th><th class="w-44 border border-black px-1 py-1">Signature</th>
						</tr>
					</thead>
					<tbody>
						{#each { length: Math.max(1, Math.min(200, Math.floor(releaseRows) || RELEASE_ROWS_A4)) } as _, n (n)}
							<tr class="h-[0.45in] border-b border-black print:break-inside-avoid"><td class="border border-black"></td><td class="border border-black"></td><td class="border border-black"></td><td class="border border-black"></td></tr>
						{/each}
					</tbody>
				</table>
			</section>
		</div>
		{/if}

		<!-- HEADCOUNT: how many men, women, mixed and per age group, counted the way the awards count -->
		{#if tab === 'count'}
		{@const hc = headcount(data.participants.filter((p) => p.category_id === null || printable.some((c) => c.id === p.category_id)), printable, data.awards, data.awards.config)}
		{@const warn = 'font-black underline text-destructive print:text-black'}
		{@const th = 'border border-black px-2 py-1 text-right'}
		{@const td = 'border border-black px-2 py-1 text-right text-lg font-bold tabular-nums'}
		<div class="space-y-5">
			<div class="flex flex-wrap items-center gap-3 print:hidden">
				<Button class="h-11 font-bold uppercase" onclick={() => window.print()} disabled={!hc.entries}>Print headcount</Button>
				<p class="text-muted-foreground">How many men, women, mixed and per age group in each category, counted the way the awards count them: a duo or relay is one entry, Mixed when it has both men and women, and its age is the members' average. Age groups follow the Awards settings. Underlined numbers are entries with no gender or no age: who they are is listed at the bottom ("Needs fixing"), so you can correct them on the Participants tab. Prints on A4.</p>
			</div>
			{@render catPicker()}
			{#if hc.entries}
				<section class="border-2 border-border bg-card p-4 print:break-inside-avoid print:border-0 print:p-0">
					<div class="mb-2 flex items-baseline justify-between gap-4">
						<h2 class="font-display text-2xl leading-none font-black uppercase">Headcount <span class="font-sans text-xs font-bold">&mdash; {data.event.name}</span></h2>
						<span class="text-sm font-bold whitespace-nowrap uppercase">{hc.runners} runners &middot; {hc.entries} entries</span>
					</div>
					<table class="w-full table-fixed border-collapse border-2 border-black text-left">
						<thead>
							<tr class="border-b-2 border-black bg-black/5 text-xs font-bold uppercase">
								<th class="w-36 border border-black px-2 py-1">Category</th><th class={th}>Men</th><th class={th}>Women</th><th class={th}>Mixed</th><th class={th}>No gender</th><th class={th}>Entries</th><th class={th}>Runners</th>
							</tr>
						</thead>
						<tbody>
							{#each hc.categories as c (c.id)}
								<tr>
									<td class="font-display border border-black px-2 py-1 text-lg leading-none font-black uppercase">{c.name}</td>
									{#each c.rows as r (r.key)}<td class="{td} {r.key === '' && r.counts.total ? warn : ''}">{r.counts.total || '–'}</td>{/each}
									<td class={td}>{c.entries}</td><td class={td}>{c.runners}</td>
								</tr>
							{/each}
							<tr class="border-t-2 border-black bg-black/5">
								<td class="border border-black px-2 py-1 text-xs font-bold uppercase">Total</td>
								{#each [hc.byGender.M, hc.byGender.F, hc.byGender.X, hc.byGender['']] as n, i}<td class="{td} font-black {i === 3 && n ? warn : ''}">{n || '–'}</td>{/each}
								<td class="{td} font-black">{hc.entries}</td><td class="{td} font-black">{hc.runners}</td>
							</tr>
						</tbody>
					</table>
				</section>
				{#each hc.categories.filter((c) => c.entries) as c (c.id)}
					<section class="border-2 border-border bg-card p-4 print:break-inside-avoid print:border-0 print:p-0">
						<div class="mb-1 flex items-baseline justify-between gap-3">
							<h2 class="font-display text-xl leading-none font-black uppercase">{c.name} <span class="font-sans text-xs font-bold">&mdash; by age group</span></h2>
							<span class="text-xs font-bold whitespace-nowrap uppercase">{c.entries} entries{c.runners !== c.entries ? ` · ${c.runners} runners` : ''}</span>
						</div>
						<table class="w-full table-fixed border-collapse border-2 border-black text-left">
							<thead>
								<tr class="border-b-2 border-black bg-black/5 text-xs font-bold uppercase">
									<th class="w-28 border border-black px-2 py-1"></th>
									{#each c.groups as g (g.label)}<th class={th}>{g.label}</th>{/each}
									<th class={th}>No age</th><th class={th}>Total</th>
								</tr>
							</thead>
							<tbody>
								{#each c.rows.filter((r) => r.counts.total || r.key === 'M' || r.key === 'F') as r (r.key)}
									<tr>
										<td class="border border-black px-2 py-1 text-sm font-bold uppercase">{r.label}</td>
										{#each r.counts.groups as n}<td class={td}>{n || '–'}</td>{/each}
										<td class="{td} {r.counts.noAge ? warn : ''}">{r.counts.noAge || '–'}</td><td class="{td} font-black">{r.counts.total || '–'}</td>
									</tr>
								{/each}
								<tr class="border-t-2 border-black bg-black/5">
									<td class="border border-black px-2 py-1 text-sm font-black uppercase">All</td>
									{#each c.all.groups as n}<td class="{td} font-black">{n || '–'}</td>{/each}
									<td class="{td} font-black {c.all.noAge ? warn : ''}">{c.all.noAge || '–'}</td><td class="{td} font-black">{c.all.total}</td>
								</tr>
							</tbody>
						</table>
					</section>
				{/each}
				{#if hc.missing.length}
					<section class="border-2 border-border bg-card p-4 print:border-0 print:p-0">
						<div class="mb-1 flex items-baseline justify-between gap-3">
							<h2 class="font-display text-xl leading-none font-black uppercase">Needs fixing <span class="font-sans text-xs font-bold">&mdash; no gender or no age</span></h2>
							<span class="text-xs font-bold whitespace-nowrap uppercase">{hc.missing.length} to fix</span>
						</div>
						<table class="w-full table-fixed border-collapse border-2 border-black text-left">
							<thead>
								<tr class="border-b-2 border-black bg-black/5 text-xs font-bold uppercase">
									<th class="w-24 border border-black px-2 py-1">Category</th><th class="w-20 border border-black px-2 py-1">Bib</th><th class="border border-black px-2 py-1">Name</th><th class="w-40 border border-black px-2 py-1">Missing</th>
								</tr>
							</thead>
							<tbody>
								{#each hc.missing as m}
									<tr class="print:break-inside-avoid">
										<td class="border border-black px-2 py-1 text-sm font-bold uppercase">{m.category}</td>
										<td class="font-display border border-black px-2 py-1 text-lg leading-none font-black">{m.bib}</td>
										<td class="border border-black px-2 py-1 text-sm leading-tight font-bold break-words uppercase">{m.name || '—'}{#if m.member}<span class="font-normal"> &middot; member {m.member || '—'}</span>{/if}</td>
										<td class="border border-black px-2 py-1 text-sm font-bold uppercase">{[m.gender && 'Gender', m.age && 'Age'].filter(Boolean).join(', ')}</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</section>
				{/if}
			{:else}
				<p class="text-muted-foreground">{printCats.length ? 'No runners in the selected categories.' : 'No participants yet.'}</p>
			{/if}
		</div>
		{/if}

		<!-- READS: manual corrections -->
		{#if tab === 'reads'}
		<div class="space-y-4">
			<form method="POST" action="?tab={tab}&/manualRead" use:enhance={manualTime} class="space-y-3 border-2 border-border bg-card p-4">
				<h2 class="font-display text-3xl font-black uppercase">Add a read by hand</h2>
				<p class="text-muted-foreground">For a missed tag, or to test the board before the event. Pick a runner and a station; leave the time empty to use now.</p>
				<div class="flex flex-wrap items-end gap-2">
					<div class="w-32"><Label class={lbl} for="mb">Bib</Label><Input id="mb" name="bib" class="h-11 border-2" required /></div>
					<div class="w-56">
						<Label class={lbl} for="ms">Station</Label>
						<select id="ms" name="station" class={field} required>
							{#each data.stations as s}<option value={s.id}>{s.name} ({s.kind})</option>{/each}
						</select>
					</div>
					<div class="w-60"><Label class={lbl} for="mt">Time (optional)</Label><Input id="mt" name="time" type="datetime-local" step="1" class="h-11 border-2" /></div>
					<div class="w-60"><Label class={lbl} for="mr">Reason (optional)</Label><Input id="mr" name="reason" maxlength={200} placeholder="e.g. tag fell off" class="h-11 border-2" /></div>
					<Button type="submit" class="h-11 font-bold uppercase">Add read</Button>
				</div>
			</form>

			<div class="border-2 border-border bg-card">
				<Table.Root>
					<Table.Header>
						<Table.Row class="bg-primary hover:bg-primary">
							{#each ['Time', 'Station', 'Bib', 'Name', 'Source', ''] as h}
								<Table.Head class="font-bold tracking-wide text-primary-foreground uppercase">{h}</Table.Head>
							{/each}
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each data.reads as r (r.id)}
							<Table.Row class={r.voided ? 'text-muted-foreground line-through' : ''}>
								<Table.Cell class="whitespace-nowrap">{new Date(r.read_at_ms).toLocaleString()}</Table.Cell>
								<Table.Cell>{r.station ?? '—'}</Table.Cell>
								<Table.Cell class="font-display text-2xl font-black">{r.bib ?? '?'}</Table.Cell>
								<Table.Cell>{r.name || (r.bib ? '—' : r.tag)}</Table.Cell>
								<Table.Cell><b class={r.source === 'rfid' ? 'text-muted-foreground' : ''}>{sourceLabel(r.source)}</b>{#if r.source === 'marshal' && !r.is_out && !r.is_wait}<b class="ml-1 border-2 border-border px-1" title="Marshal IN: the runner went into this station (after a WAIT, the tap that ended the wait)">IN</b>{/if}{#if r.is_out}<b class="ml-1 border-2 border-border px-1" title="The marshal's second tap: the runner checked out of this station">OUT</b>{/if} {#if r.is_wait}<b class="ml-1 border-2 border-border px-1" title="Marshal WAIT: the runner queued here; the IN after it ends the wait">WAIT</b>{/if}{#if r.device_id && !['MANUAL', 'MANUAL-CENTRAL'].includes(r.device_id)}<span class="block text-xs text-muted-foreground">{r.device_id}</span>{/if}</Table.Cell>
								<Table.Cell class="text-right">
									<form method="POST" action="?tab={tab}&/voidRead" use:enhance class="inline">
										<input type="hidden" name="id" value={r.id} />
										<input type="hidden" name="voided" value={r.voided ? 'false' : 'true'} />
										<input name="reason" maxlength="200" placeholder="Reason" aria-label="Reason" class="mr-1 h-8 w-28 border-2 border-border bg-card px-2 text-sm" />
										<Button type="submit" variant="outline" size="sm" class={small}>{r.voided ? 'Restore' : 'Void'}</Button>
									</form>
								</Table.Cell>
							</Table.Row>
						{:else}
							<Table.Row><Table.Cell colspan={6} class="p-6 text-muted-foreground">No reads yet.</Table.Cell></Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			</div>
			<div class="flex flex-wrap items-center gap-3">
				<a class="inline-flex h-11 items-center border-2 border-border bg-card px-5 font-bold uppercase hover:bg-accent" href="/admin/{data.event.slug}/export?kind=reads" download>Download all reads (CSV)</a>
				<p class="text-muted-foreground">Every read, including voided ones, with exact times. Good as a backup or for disputes.{data.reads.length === 300 ? ' The list above shows only the latest 300.' : ''}</p>
			</div>

			<form method="POST" action="?tab={tab}&/clearReads" use:enhance class="flex flex-wrap items-end gap-2 border-2 border-destructive bg-card p-4">
				<div class="min-w-64 flex-1">
					<h2 class="font-display text-3xl font-black text-destructive uppercase">Clear all reads</h2>
					<p class="text-muted-foreground">Deletes every read for this event, for wiping test data before the start. Participants and stations stay. Station apps still hold their own copies and will not re-send them, but exports and the board start empty. Export first if unsure.</p>
				</div>
				<div class="w-40"><Label class={lbl} for="cc">Type CLEAR</Label><Input id="cc" name="confirm" class="h-11 border-2" autocomplete="off" /></div>
				<Button type="submit" class="h-11 border-2 border-border bg-destructive font-bold text-white uppercase hover:bg-destructive/90">Clear reads</Button>
			</form>
		</div>
		{/if}

		<!-- STATION DATA: what each station has sent -->
		{#if tab === 'data'}
		<div class="space-y-4">
			{#if marshalPhones.length}
				<section class="space-y-3 border-2 border-border bg-card p-4" aria-label="Marshal phones">
					<h2 class="font-display text-3xl font-black uppercase">Marshal phones</h2>
					<div class="divide-y-2 divide-border/20 border-2 border-border/40">
						{#each marshalPhones as l (l.laptop_id)}
							{@const st = linkState(l.last_seen_ms, now)}
							{@const at = l.payload.stations?.[0]}
							<div class="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2">
								<span class="inline-flex items-center border-2 border-border px-2 py-0.5 font-bold uppercase {st === 'late' ? 'text-black' : 'text-white'}" style="background:{linkColor(st)}">{linkWords[st]}</span>
								<b class="text-xl uppercase">{l.laptop_name}</b>
								<span class="font-bold uppercase">{at?.name ?? 'No station picked'}</span>
								<span class={l.payload.pending ? 'font-bold text-destructive' : 'text-muted-foreground'}>{l.payload.pending ?? 0} waiting to send</span>
								<span class="text-muted-foreground">last tap {ago(at?.lastReadMs ?? null, now)} &middot; last heartbeat {ago(l.last_seen_ms, now)}</span>
								{#if clockWarning(l.clock_skew_ms)}<span class="font-bold text-destructive">Clock off by {(Math.abs(Number(l.clock_skew_ms)) / 1000).toFixed(1)} s</span>{/if}
							</div>
						{/each}
					</div>
					<p class="text-sm text-muted-foreground">Each marshal page checks in every 10 seconds. Offline with taps waiting = that phone lost signal; its taps are saved on it and send when it reconnects.</p>
				</section>
			{/if}
			<section class="space-y-3 border-2 border-border bg-card p-4" aria-label="Station laptops">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<h2 class="font-display text-3xl font-black uppercase">Station laptops</h2>
					<span class="flex items-center gap-2 font-bold uppercase" role="status"><span class="inline-block size-4 border-2 border-border" style="background:{monitor.connected ? 'var(--start)' : 'var(--finish)'}"></span>{monitor.connected ? 'Live: updates as they arrive' : 'Reconnecting…'}</span>
				</div>
				{#each stationLaptops as l (l.laptop_id)}
					{@const st = linkState(l.last_seen_ms, now)}
					<div class="border-2 border-border/40">
						<div class="flex flex-wrap items-center gap-3 px-3 py-2">
							<span class="inline-flex items-center border-2 border-border px-2 py-0.5 font-bold uppercase {st === 'late' ? 'text-black' : 'text-white'}" style="background:{linkColor(st)}">{linkWords[st]}</span>
							<span class="text-2xl font-bold uppercase">{l.laptop_name}</span>
							<span class="text-muted-foreground">last heartbeat {ago(l.last_seen_ms, now)}{l.app_version ? ` · app v${l.app_version}` : ''}</span>
						</div>
						<div class="space-y-1 border-t-2 border-border/20 px-3 py-2">
							{#each l.payload.stations ?? [] as ls}
								<p class="flex flex-wrap gap-x-4">
									<b class="min-w-32 uppercase">{ls.name}</b>
									<span class={ls.readersTotal && !ls.readersOnline ? 'font-bold text-destructive' : ''}>readers online {ls.readersOnline} of {ls.readersTotal}</span>
									<span class={ls.pending ? 'font-bold' : 'text-muted-foreground'}>{ls.pending} waiting to upload</span>
									<span class="text-muted-foreground">last read {ago(ls.lastReadMs, now)}</span>
								</p>
							{:else}
								<p class="text-muted-foreground">No stations set up in the station app yet.</p>
							{/each}
							<p class={clockWarning(l.clock_skew_ms) ? 'font-bold text-destructive' : 'text-muted-foreground'}>
								{#if clockWarning(l.clock_skew_ms)}Clock is off by {(Math.abs(Number(l.clock_skew_ms)) / 1000).toFixed(1)} s ({Number(l.clock_skew_ms) > 0 ? 'behind' : 'ahead of'} the server). Its read times will be wrong by that much. Set the laptop's clock to automatic.{:else}Clock in sync with the server{/if}
							</p>
							{#if l.payload.lastError}<p class="font-bold text-destructive">Reports a problem: {l.payload.lastError}</p>{/if}
						</div>
					</div>
				{:else}
					<p class="text-muted-foreground">No station laptop has checked in yet. In the station app, Setup &rarr; Central app, press Save and connect. A laptop appears here within a few seconds and shows Online while it keeps checking in (every 5 seconds).</p>
				{/each}
				<p class="text-sm text-muted-foreground">Online = a heartbeat in the last 15 seconds. Late = 15 to 45 seconds. Offline = longer. A laptop that goes quiet is shown even if no tags are being read.</p>
			</section>

			<form method="POST" action="?tab={tab}&/uploadReads" enctype="multipart/form-data" use:enhance class="space-y-3 border-2 border-border bg-card p-4">
				<h2 class="font-display text-3xl font-black uppercase">Upload a station or marshal file</h2>
				<p class="text-muted-foreground">For a laptop or marshal phone that could not connect during the race. Marshal phone: Menu &rarr; Export taps. In the station app: Results &rarr; Export &rarr; All reads (CSV or JSON), or Setup &rarr; Export this station. Reads already received are skipped, so uploading the same file twice, or a file that overlaps what was sent live, adds nothing twice.</p>
				<div class="flex flex-wrap items-end gap-2">
					<input type="file" name="file" accept=".csv,.json,text/csv,application/json" required class="h-11 min-w-0 flex-1 border-2 border-border bg-card px-3 py-2" aria-label="Station app or marshal export file" />
					<Button type="submit" class="h-11 font-bold uppercase">Upload reads</Button>
				</div>
			</form>

			{#if sd.unknown.length}
				<div class="space-y-3 border-2 border-destructive bg-card p-4" role="alert">
					<h2 class="font-display text-3xl font-black text-destructive uppercase">Reads that match no station</h2>
					<p>These arrived under a station name that is not on the Stations page, so they are stored but <b>do not count toward results</b>. Add a station with exactly that name and they are counted straight away.</p>
					{#each sd.unknown as u}
						<div class="flex flex-wrap items-center justify-between gap-2 border-t-2 border-border/20 pt-2">
							<span><b class="text-xl">{u.name ? `"${u.name}"` : '(no station name sent)'}</b> &middot; {u.n} reads &middot; last {ago(u.last_in_ms, now)}</span>
							{#if u.name}
								<form method="POST" action="?tab={tab}&/addStation" use:enhance class="flex gap-2">
									<input type="hidden" name="name" value={u.name} />
									<select name="kind" class="h-11 border-2 border-border bg-card px-3">
										<option value="checkpoint">Checkpoint</option>
										<option value="start">Start</option>
										<option value="finish">Finish</option>
									</select>
									<Button type="submit" class="h-11 font-bold uppercase">Add as station</Button>
								</form>
							{:else}
								<span class="text-muted-foreground">In the station app, assign the reader to a station.</span>
							{/if}
						</div>
					{/each}
				</div>
			{/if}

			<div class="border-2 border-border bg-card">
				<Table.Root>
					<Table.Header>
						<Table.Row class="bg-primary hover:bg-primary">
							{#each ['Station', 'Reads', 'Runners', 'Voided', 'Not in roster', 'Last data received', 'Laptop link', 'Devices', ''] as h}
								<Table.Head class="font-bold tracking-wide text-primary-foreground uppercase">{h}</Table.Head>
							{/each}
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each sd.stations as s (s.id)}
							<Table.Row>
								<Table.Cell>
									<span class="flex items-center gap-2">
										<span class="border-2 border-border px-1 text-sm font-bold text-white uppercase" style="background:{kindColor(s.kind)}">{s.kind}</span>
										<span class="text-xl font-bold uppercase">{s.name}</span>
									</span>
								</Table.Cell>
								<Table.Cell class="font-display text-3xl font-black">{s.total}</Table.Cell>
								<Table.Cell>{s.runners}</Table.Cell>
								<Table.Cell>{s.voided || '—'}</Table.Cell>
								<Table.Cell class={s.unmatched ? 'font-bold text-destructive' : ''}>{s.unmatched || '—'}</Table.Cell>
								<Table.Cell class="whitespace-nowrap">{ago(s.last_in_ms, now)}</Table.Cell>
								<Table.Cell class="whitespace-nowrap">
									{@const lk = linkOf(s.name)}
									<span class="inline-flex items-center gap-2 font-bold uppercase"><span class="inline-block size-4 border-2 border-border" style="background:{linkColor(lk)}"></span>{linkWords[lk]}</span>
								</Table.Cell>
								<Table.Cell>{s.devices.length ? s.devices.map((d: { device_id: string }) => d.device_id || '?').join(', ') : '—'}</Table.Cell>
								<Table.Cell class="text-right"><a href="/admin/{data.event.slug}/station/{s.id}" class="inline-flex h-9 items-center border-2 border-border bg-card px-3 font-bold uppercase hover:bg-accent">View reads</a></Table.Cell>
							</Table.Row>
						{:else}
							<Table.Row><Table.Cell colspan={8} class="p-6 text-muted-foreground">No stations yet. Add them on the Stations page.</Table.Cell></Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			</div>
			<p class="text-muted-foreground">
				<b>Runners</b> = different people read at that station. <b>Not in roster</b> = reads whose tag matches no participant (check tags on the Participants page). Refreshes by itself every few seconds.
			</p>
		</div>
		{/if}

		<!-- CONNECT -->
		{#if tab === 'connect'}
		<div class="space-y-4">
			<div class="space-y-3 border-2 border-border bg-card p-4">
				<h2 class="font-display text-3xl font-black uppercase">Connect a station laptop</h2>
				<ol class="list-decimal space-y-1 pl-6 text-lg">
					<li>{#if data.publicUrl}Make sure the station laptop has an <b>internet connection</b> (venue WiFi or a phone hotspot).{:else}Put the station laptop on the <b>same WiFi</b> as this laptop.{/if}</li>
					<li>In the station app open <b>Setup &rarr; Central app</b>.</li>
					<li>Paste the <b>connection code</b> below and press <b>Fill from code</b>, then <b>Save and connect</b>.</li>
					<li>Name the station's stations exactly like on the Stations page (<b>{data.stations.map((s) => s.name).join(', ') || 'none yet'}</b>).</li>
				</ol>
			</div>

			{#if data.publicUrl}
				<p class="border-2 border-border bg-card p-4 text-lg">This app is hosted at <b>{data.publicUrl}</b>. Station laptops reach it over the internet, so there is no shared WiFi or address to pick.</p>
			{:else if !data.addresses.length}
				<p class="border-2 border-destructive p-3 font-bold text-destructive">This laptop has no network address. Connect it to the WiFi first.</p>
			{:else}
				<div class="space-y-2 border-2 border-border bg-card p-4">
					<h3 class="font-bold tracking-wide uppercase">This laptop's address</h3>
					{#each data.addresses as a, i}
						<label class="flex items-center gap-3 text-lg">
							<input type="radio" name="addr" checked={addrIdx === i} onchange={() => (addrIdx = i)} class="size-5" />
							<span class="font-bold">{a.ip}</span>
							<span class="text-muted-foreground">{a.name}{a.virtual ? ' · virtual adapter, probably not the WiFi' : ''}</span>
						</label>
					{/each}
					<p class="text-muted-foreground">Pick the one on the venue WiFi (usually 192.168.x.x or 10.x.x.x).</p>
				</div>
			{/if}

			{#if data.apiKey}
				<div class="space-y-3 border-2 border-border bg-card p-4">
					<h3 class="font-bold tracking-wide uppercase">Connection code (paste into the station app)</h3>
					<code class="block border-2 border-border bg-muted p-3 break-all select-all">{code}</code>
					<div class="flex flex-wrap items-center gap-2">
						<Button class="h-11 font-bold uppercase" onclick={() => copy('Connection code copied', code)}>Copy code</Button>
						{#if copied}<span class="font-bold" role="status">{copied}</span>{/if}
					</div>
				</div>

				<div class="grid gap-3 border-2 border-border bg-card p-4 md:grid-cols-3">
					{#each [['Address', baseUrl], ['Event name', data.event.slug], ['API key', data.apiKey]] as [label, value]}
						<div class="min-w-0 space-y-1">
							<p class="font-bold tracking-wide uppercase">{label}</p>
							<code class="block border-2 border-border bg-muted p-2 text-sm break-all select-all">{value}</code>
							<Button variant="outline" size="sm" class={small} onclick={() => copy(label + ' copied', value)}>Copy</Button>
						</div>
					{/each}
				</div>
				<div class="space-y-3 border-2 border-border bg-card p-4">
					<h3 class="font-bold tracking-wide uppercase">Marshal tagging link (open on a phone)</h3>
					<p>Have the marshal scan this QR code with their phone camera, or send them the link. They pick their station, then tap each runner as they arrive. Taps become reads like the readers' own.</p>
					{#if marshalQr}<img src={marshalQr} alt="QR code for the marshal tagging link" class="size-56 border-2 border-border bg-white p-1" />{/if}
					<code class="block border-2 border-border bg-muted p-3 break-all select-all">{marshalUrl}</code>
					<div class="flex flex-wrap items-center gap-2">
						<Button class="h-11 font-bold uppercase" onclick={() => copy('Marshal link copied', marshalUrl)}>Copy link</Button>
						<a href="/m/{data.event.slug}#k={data.apiKey}" target="_blank" rel="noreferrer"><Button variant="outline" class="h-11 border-2 font-bold uppercase">Open</Button></a>
					</div>
					<p class="text-muted-foreground">Anyone with this link can tag runners, so give it only to your marshals. Rotating the key below stops the old links and the station laptops alike.</p>
				</div>
			{:else}
				<p class="border-2 border-border bg-card p-3 font-bold">This event has no key to show yet. Rotate the key to create one.</p>
			{/if}

			<div class="space-y-3 border-2 border-border bg-card p-4">
				<h3 class="font-bold tracking-wide uppercase">Station keys (one per laptop)</h3>
				<p class="text-muted-foreground">With the shared key above, a read cannot be traced to a laptop. Make a key for each station laptop and paste it as that laptop's API key. Every read it sends is then marked with it, and one laptop can be cut off alone.</p>
				<form method="POST" action="?tab={tab}&/createStationKey" use:enhance class="flex flex-wrap items-end gap-2">
					<div class="w-64"><Label class={lbl} for="skl">Laptop name</Label><Input id="skl" name="label" maxlength={60} placeholder="e.g. Finish laptop" class="h-11 border-2" required /></div>
					<Button type="submit" class="h-11 font-bold uppercase">Make key</Button>
				</form>
				{#if form?.stationKey}
					<div class="space-y-1 border-2 border-border bg-muted p-3">
						<p class="font-bold">Key for {form.stationKey.label} - copy it now, it is not shown again:</p>
						<code class="block text-sm break-all select-all">{form.stationKey.key}</code>
						<Button variant="outline" size="sm" class={small} onclick={() => copy('Station key copied', form.stationKey.key)}>Copy</Button>
					</div>
				{/if}
				{#each data.stationKeys as k (k.id)}
					<div class="flex flex-wrap items-center gap-3 border-t-2 border-border pt-2 {k.revoked ? 'text-muted-foreground line-through' : ''}">
						<span class="min-w-40 font-bold">{k.label}</span>
						<span>{k.last_used_ms ? 'last used ' + new Date(k.last_used_ms).toLocaleString() : 'never used'}</span>
						{#if !k.revoked}
							<form method="POST" action="?tab={tab}&/revokeStationKey" use:enhance><input type="hidden" name="id" value={k.id} /><Button type="submit" variant="outline" size="sm" class={small}>Revoke</Button></form>
						{:else}<span class="no-underline">revoked</span>{/if}
					</div>
				{/each}
				<form method="POST" action="?tab={tab}&/setRequireStationKeys" use:enhance class="flex flex-wrap items-center gap-3 border-t-2 border-border pt-2">
					<input type="hidden" name="on" value={data.requireKeys ? 'false' : 'true'} />
					<Button type="submit" variant="outline" class={small}>{data.requireKeys ? 'Stop requiring station keys' : 'Require station keys'}</Button>
					<p class="min-w-64 flex-1 text-muted-foreground">{data.requireKeys ? 'On: reader and station-tap uploads are refused unless they use a station key. Marshal phones are not affected.' : 'Off: the shared key still works for every laptop. Turn on once each laptop has its own key.'}</p>
				</form>
			</div>

			<form method="POST" action="?tab={tab}&/rotateKey" use:enhance class="flex flex-wrap items-center gap-3 border-2 border-border bg-card p-4">
				<Button type="button" onclick={(e) => confirmSubmit('Rotate key?', 'Every station and marshal phone stops uploading at once, until each one gets the new code. Only do this if the key has leaked.', 'Rotate key', e)} class="h-11 border-2 border-border bg-destructive font-bold text-white uppercase hover:bg-destructive/90">Rotate key</Button>
				<p class="min-w-64 flex-1 text-muted-foreground">Makes a new key. Stations using the old key stop uploading until you paste the new code.</p>
			</form>
			{#if !data.publicUrl}<p class="text-muted-foreground">Admin pages open only on this laptop at <code>http://localhost:{data.port}</code>. Stations and phones use the address above.</p>{/if}
		</div>
		{/if}

	{@render overridePanel()}

	<Dialog.Root bind:open={importOpen}>
		<Dialog.Content class="max-h-[90vh] overflow-y-auto border-2 border-border sm:max-w-3xl">
			<Dialog.Header>
				<Dialog.Title class="font-display text-4xl leading-[0.85] font-black uppercase">Import participants</Dialog.Title>
				<Dialog.Description>Add runners by bib numbers, from a CSV file, or one at a time.</Dialog.Description>
			</Dialog.Header>
			{#if importError}<p class="border-2 border-destructive p-3 font-bold text-destructive" role="alert">{importError}</p>{/if}
			<div class="space-y-4">
			<div class="flex flex-wrap gap-2">
						<Button variant={importMode === 'bibs' ? 'default' : 'outline'} class="h-11 border-2 font-bold uppercase" onclick={() => (importMode = 'bibs')}>Bib numbers into a category</Button>
						<Button variant={importMode === 'csv' ? 'default' : 'outline'} class="h-11 border-2 font-bold uppercase" onclick={() => (importMode = 'csv')}>Full detail (CSV)</Button>
						<Button variant={importMode === 'one' ? 'default' : 'outline'} class="h-11 border-2 font-bold uppercase" onclick={() => (importMode = 'one')}>Add one runner</Button>
						<Button variant={importMode === 'tags' ? 'default' : 'outline'} class="h-11 border-2 font-bold uppercase" onclick={() => (importMode = 'tags')}>Assign RFID tags (CSV)</Button>
					</div>

					{#if importMode === 'bibs'}
						<form method="POST" action="?tab={tab}&/importBibs" use:enhance={importEnhance} class="space-y-3 border-2 border-border bg-card p-4">
							<Label class={lbl} for="cat1">Category</Label>
							<select id="cat1" name="category" class={field} required>
								<option value="">Choose…</option>
								{#each data.categories as c}<option value={c.id}>{c.name}</option>{/each}
							</select>
							<Label class={lbl} for="bibs">Bib numbers</Label>
							<textarea id="bibs" name="bibs" rows="6" class="w-full border-2 border-border bg-card p-3" placeholder={'101-150\n201\n205'}></textarea>
							<Label class={lbl} for="gall">Gender for all these bibs (optional)</Label>
							<select id="gall" name="gender" class={field}>
								<option value="">Leave as is</option>
								<option value="M">Male</option>
								<option value="F">Female</option>
							</select>
							<p class="text-muted-foreground">One bib per line or comma-separated. Ranges like 101-150 expand. Existing bibs keep their name, tag and age and just move to this category. Add names and ages later on the Participants page, or use the CSV.</p>
							<Button type="submit" class="h-11 font-bold uppercase">Import bibs</Button>
						</form>
					{:else if importMode === 'one'}
						<form method="POST" action="?tab={tab}&/addParticipant" use:enhance={importEnhance} class="space-y-3 border-2 border-border bg-card p-4">
							<p class="text-muted-foreground">Add or update one runner. If the bib already exists, only the fields you fill in change.</p>
							<div class="grid gap-3 md:grid-cols-3">
								<div><Label class={lbl} for="ob">Bib</Label><Input id="ob" name="bib" class="h-11 border-2" required /></div>
								<div class="md:col-span-2"><Label class={lbl} for="on">Name</Label><Input id="on" name="name" class="h-11 border-2" /></div>
								<div>
									<Label class={lbl} for="oc">Category</Label>
									<select id="oc" name="category" class={field}>
										<option value="">None</option>
										{#each data.categories as c}<option value={c.id}>{c.name}</option>{/each}
									</select>
								</div>
								<div>
									<Label class={lbl} for="og">Gender</Label>
									<select id="og" name="gender" class={field}>
										<option value="">Not set</option>
										<option value="M">Male</option>
										<option value="F">Female</option>
									</select>
								</div>
								<div><Label class={lbl} for="oa">Age</Label><Input id="oa" name="age" inputmode="numeric" class="h-11 border-2" /></div>
								<div class="md:col-span-3"><Label class={lbl} for="ot">RFID tag (optional)</Label><Input id="ot" name="tag" class="h-11 border-2" /></div>
							</div>
							<Button type="submit" class="h-11 font-bold uppercase">Save runner</Button>
						</form>
					{:else if importMode === 'tags'}
						<form method="POST" action="?tab={tab}&/importTags" enctype="multipart/form-data" use:enhance={importEnhance} class="space-y-3 border-2 border-border bg-card p-4">
								<p class="text-muted-foreground"><b>Assign RFID tags:</b> upload the RFID writer CSV (<b>bib</b> and <b>tag</b> columns). Runners are matched by bib; only their tag is set. A relay/duo bib appears once in the file; its tag is written to every member of that bib. Re-uploading overwrites.</p>
								<input type="file" name="file" accept=".csv,text/csv,text/plain" required class={field + ' py-2'} aria-label="RFID writer CSV" />
								<Button type="submit" class="h-11 font-bold uppercase">Assign tags</Button>
							</form>
						{:else}
						
							<form method="POST" action="?tab={tab}&/importCsv" enctype="multipart/form-data" use:enhance={importEnhance} class="space-y-3 border-2 border-border bg-card p-4">
							<p class="text-muted-foreground">
								<b>One file per category:</b> choose the category below, then upload the runners of that distance. Header row required. Columns: <b>bib</b> (required), <b>name</b>, <b>gender</b> (M or F), <b>age</b> (a number), <b>tag</b>. Any other column (team, club…) is kept as extra data. Blank cells never erase existing data.
							</p>
							<div class="flex flex-wrap gap-2">
								<a class="inline-flex h-10 items-center border-2 border-border bg-card px-4 font-bold uppercase hover:bg-accent" href="/admin/{data.event.slug}/export?kind=template" download>Download template</a>
								<a class="inline-flex h-10 items-center border-2 border-border bg-card px-4 font-bold uppercase hover:bg-accent" href="/admin/{data.event.slug}/export?kind=participants" download>Download current participants</a>
							</div>
							<p class="text-muted-foreground">The participants download also lists each runner's category. Edit it in Excel and import it back to correct many runners at once (a category written in a file wins over the choice below).</p>
							<Label class={lbl} for="cat2">Category for these runners</Label>
							<select id="cat2" name="category" class={field} required>
								<option value="">Choose a category…</option>
								{#each data.categories as c}<option value={c.id}>{c.name}</option>{/each}
								<option value="keep">Don't change categories (only update details)</option>
							</select>
							{#if !data.categories.length}<p class="font-bold text-destructive">No categories yet. Create them on the Categories page first.</p>{/if}
							<Label class={lbl} for="file">CSV file</Label>
							<input id="file" type="file" name="file" accept=".csv,text/csv,text/plain" class={field + ' py-2'} />
							<Label class={lbl} for="csv">…or paste CSV</Label>
							<textarea id="csv" name="csv" rows="6" class="w-full border-2 border-border bg-card p-3 font-mono" placeholder={'bib,name,gender,age,tag\n101,Jane Doe,F,34,0000000001'}></textarea>
							<Button type="submit" class="h-11 font-bold uppercase">Import CSV</Button>
						</form>
					{/if}
			</div>
		</Dialog.Content>
	</Dialog.Root>
</main>
