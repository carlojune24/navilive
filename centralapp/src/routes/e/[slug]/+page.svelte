<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { Toaster } from '$lib/components/ui/sonner/index.js';
	import Trophy from '@lucide/svelte/icons/trophy';
	import Maximize from '@lucide/svelte/icons/maximize-2';
	import RouteMap from '$lib/components/RouteMap.svelte';
	import ProgressTable from '$lib/components/ProgressTable.svelte';
	import { flip } from 'svelte/animate';
	import { fly } from 'svelte/transition';
	import { fmt, type Cat, type Mode } from '$lib/results';
	import * as Dialog from '$lib/components/ui/dialog/index.js';
	import { deserialize } from '$app/forms';
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import type { StartCat, StartRunner } from '$lib/server/batches';
	import type { FinishLineRow } from '$lib/recent';

	let { data } = $props();

	type Payload = { event: string; mode: Mode; serverMs: number; lastReadAgoMs: number | null; awardsHidden?: boolean; bg?: number | null; batches: { id: number; name: string; category_id: number }[]; batchOf: Record<string, number>; categories: Cat[]; finishLine?: FinishLineRow[] };

	let res = $state<Payload>(data.initial);
	let mode = $state<Mode>(data.initial.mode);
	// ?cat=<id>&batch=<id|none> keep the picked category and wave across a reload
	const urlCat = Number(page.url.searchParams.get('cat'));
	let active = $state(data.initial.categories.some((c) => c.id === urlCat) ? urlCat : (data.initial.categories[0]?.id ?? -1));
	let auto = $state(data.kiosk);
	let connected = $state(false);
	let fetchedAt = $state(Date.now());
	let now = $state(Date.now());
	let open = $state<Set<string>>(new Set());
	let fresh = $state<Set<string>>(new Set());
	// rows slide to their new place when the order changes; people who ask their system for less motion get none
	let reduceMotion = $state(false);
	const slide = $derived({ duration: reduceMotion ? 0 : 450 });
	const enter = $derived({ y: -24, duration: reduceMotion ? 0 : 350 });
	let seen: Set<string> | null = null; // null until the first load, so the initial list does not flash
	const cycleSec = data.cycle; // seconds each category stays on screen while auto-cycling (?cycle=, big screen)
	let view = $state<'results' | 'awards' | 'progress' | 'map' | 'start' | 'finish'>(data.view); // what the board shows for the selected category ('finish' = every category)

	const cat = $derived(res.categories.find((c) => c.id === active) ?? res.categories[0]);
	// race clock: the server's start time against the server's clock (this browser's own clock may be off)
	const clockMs = $derived(mode === 'gun' && cat?.gunManual && cat.gunMs ? Math.max(0, now + (res.serverMs - fetchedAt) - cat.gunMs) : null);
	const ago = $derived(res.lastReadAgoMs === null ? null : res.lastReadAgoMs + (now - fetchedAt));
	const agoText = $derived(
		ago === null ? 'No reads yet' : ago < 60000 ? `Last read ${Math.floor(ago / 1000)}s ago` : `Last read ${Math.floor(ago / 60000)} min ago`
	);

	// Progress view: the shown category's runners, narrowed to one wave when picked
	const urlBatch = page.url.searchParams.get('batch');
	let batchSel = $state<'all' | 'none' | number>(urlBatch === 'none' ? 'none' : urlBatch && Number.isInteger(Number(urlBatch)) ? Number(urlBatch) : 'all');
	// Progress table zoom (?zoom=0.8): 50% to 200% in 10% steps, so a big screen can fit more rows or make them bigger
	const urlZoom = Number(page.url.searchParams.get('zoom'));
	let zoom = $state(Number.isFinite(urlZoom) && urlZoom >= 0.5 && urlZoom <= 2 ? Math.round(urlZoom * 10) / 10 : 1);
	const zoomBy = (d: number) => (zoom = Math.round(Math.min(2, Math.max(0.5, zoom + d)) * 10) / 10);
	// big screen: zoom scales the whole board through the root font size (all sizes are rem), so the table itself stays at 1
	const tableZoom = $derived(data.kiosk ? 1 : zoom);
	$effect(() => {
		if (!data.kiosk) return;
		document.documentElement.style.fontSize = `${16 * zoom}px`;
		return () => (document.documentElement.style.fontSize = '');
	});
	// Awards view: one award shown full screen as a podium (2 · 1 · 3). Kept by key so it follows live updates.
	let podiumKey = $state<string | null>(null);
	const podium = $derived(podiumKey ? (cat?.awards.find((a) => a.key === podiumKey) ?? null) : null);
	let podiumEl = $state<HTMLElement | null>(null);
	function openPodium(key: string) {
		podiumKey = key;
		// the browser's own full screen too, when allowed (a click is a user gesture); the overlay alone still fills the window
		queueMicrotask(() => podiumEl?.requestFullscreen?.().catch(() => {}));
	}
	function closePodium() {
		podiumKey = null;
		if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
	}
	onMount(() => {
		// Esc leaves the browser's full screen first; take the podium down with it
		const left = () => !document.fullscreenElement && podiumKey && (podiumKey = null);
		document.addEventListener('fullscreenchange', left);
		return () => document.removeEventListener('fullscreenchange', left);
	});
	$effect(() => {
		// another category, another view, or the award went away (e.g. awards hidden again): close
		if (podiumKey && (view !== 'awards' || !podium)) closePodium();
	});
	// Awards tabs: Overall, or Team age group with one bracket picked. Age-group award keys are 'M:25-29', 'F:25-29', 'X:25-29', 'A:25-29' (buildAwards)
	const ageKey = /^([MFXA]):(.+)$/;
	let awardTab = $state<'overall' | 'age'>('overall');
	let bracket = $state<string | null>(null);
	const brackets = $derived([...new Set((cat?.awards ?? []).flatMap((a) => a.key.match(ageKey)?.[2] ?? []))]);
	const bracketShown = $derived(bracket && brackets.includes(bracket) ? bracket : (brackets[0] ?? null));
	const shownAwards = $derived(
		(cat?.awards ?? []).filter((a) => {
			const m = a.key.match(ageKey);
			return awardTab === 'age' && brackets.length ? m?.[2] === bracketShown : !m;
		})
	);
	const awardTitle = (a: { key: string; name: string }) => {
		const m = a.key.match(ageKey);
		if (m) return m[1] === 'A' ? m[2] : `${({ M: 'Men', F: 'Women', X: 'Mixed' } as Record<string, string>)[m[1]]} · ${m[2]}`;
		return ({ M: 'Overall Men', F: 'Overall Women', X: 'Overall Mixed' } as Record<string, string>)[a.key] ?? a.name;
	};
	const placeWord = (n: number) => (n === 1 ? 'Champion' : n === 2 ? 'Second' : n === 3 ? 'Third' : `${n}th`);
	function zoomKeys(e: KeyboardEvent) {
		if (podiumKey && e.key === 'Escape') return closePodium();
		if (!data.kiosk || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement)?.closest('input, select, textarea')) return;
		if (e.key === '+' || e.key === '=') zoomBy(0.1);
		else if (e.key === '-') zoomBy(-0.1);
		else if (e.key === '0') zoom = 1;
	}
	// Progress view, Latest finishers (?latest=1): the last 5 across the finish line, newest on top and highlighted
	let showLatest = $state(page.url.searchParams.get('latest') === '1');
	const LATEST_N = 5;
	const catBatches = $derived(res.batches.filter((b) => b.category_id === cat?.id));
	const progRows = $derived.by(() => {
		const rows = cat?.progress ?? [];
		if (batchSel === 'all' || !catBatches.length) return rows;
		return rows.filter((r) => (res.batchOf[r.bib] ?? null) === (batchSel === 'none' ? null : batchSel));
	});
	// the picked wave as its number (1 = the first batch), '' for All / No wave
	const batchNo = $derived(typeof batchSel === 'number' ? catBatches.findIndex((b) => b.id === batchSel) + 1 || '' : '');
	function pickBatchNo(e: Event) {
		const el = e.currentTarget as HTMLInputElement;
		const n = Math.round(Number(el.value));
		if (!Number.isFinite(n) || el.value === '') return void (el.value = String(batchNo));
		const i = Math.min(catBatches.length, Math.max(1, n)) - 1; // kept to 1 … last wave
		batchSel = catBatches[i].id;
		batchCycle = false;
		el.value = String(i + 1);
	}
	// Cycle waves: every 10 s the next wave on course; waves not started yet, and waves whose runners have all finished, are left out
	let batchCycle = $state(false);
	const liveBatches = $derived(
		catBatches.filter((b) => {
			const rs = (cat?.progress ?? []).filter((r) => res.batchOf[r.bib] === b.id);
			return rs.some((r) => r.state !== 'not-started') && rs.some((r) => r.state !== 'finished');
		})
	);
	const nextLive = () => {
		const list = liveBatches;
		if (!list.length) return void (batchCycle = false);
		batchSel = list[(list.findIndex((b) => b.id === batchSel) + 1) % list.length].id;
	};
	function toggleCycle() {
		batchCycle = !batchCycle;
		if (batchCycle && !liveBatches.some((b) => b.id === batchSel)) nextLive();
	}
	$effect(() => {
		if (!batchCycle) return;
		const t = setInterval(() => untrack(nextLive), 10000);
		return () => clearInterval(t);
	});
	// with All waves picked, a Wave column says which batch each runner is in
	const latestRows = $derived(
		(cat?.recent ?? [])
			.filter((r) => batchSel === 'all' || !catBatches.length || (res.batchOf[r.bib] ?? null) === (batchSel === 'none' ? null : batchSel))
			.slice(0, LATEST_N)
			.map((r) => ({ ...r, time: cat?.rows.find((x) => x.bib === r.bib)?.time ?? null })) // a time only once released
	);
	const batchCol = $derived(batchSel === 'all' && catBatches.length ? (bib: string) => catBatches.find((b) => b.id === res.batchOf[bib])?.name ?? null : undefined);

	function track(p: Payload) {
		const keys = p.categories.flatMap((c) => c.rows.map((r) => `${c.id}:${r.bib}`));
		if (seen) {
			const added = keys.filter((k) => !seen!.has(k));
			if (added.length) {
				fresh = new Set([...fresh, ...added]);
				setTimeout(() => (fresh = new Set([...fresh].filter((k) => !added.includes(k)))), 2600);
			}
		}
		seen = new Set(keys);
	}

	let latest = 0; // two refreshes close together can answer out of order: only the newest one may land
	async function refresh() {
		void refreshStarts();
		const mine = ++latest;
		try {
			const r = await fetch(`/e/${data.slug}/results?mode=${mode}`);
			if (!r.ok || mine !== latest) return;
			const p: Payload = await r.json();
			if (mine !== latest) return;
			track(p);
			res = p;
			fetchedAt = Date.now();
		} catch {
			/* connection state shows the problem */
		}
	}

	// the address follows what is shown, so a reload (or a restarted big screen) comes back to the same place
	$effect(() => {
		const [cat, v, b, z, l] = [active, view, batchSel, zoom, showLatest]; // the only things this follows; reading the address here would loop
		untrack(() => {
			const u = new URL(location.href);
			u.searchParams.set('cat', String(cat));
			u.searchParams.set('view', v);
			if (b === 'all') u.searchParams.delete('batch');
			else u.searchParams.set('batch', String(b));
			if (l) u.searchParams.set('latest', '1');
			else u.searchParams.delete('latest');
			if (z === 1) u.searchParams.delete('zoom');
			else u.searchParams.set('zoom', String(z));
			if (u.search !== location.search) void goto(u, { shallow: true, replace: true });
		});
	});

	// ---- Start view: roll random runners of a category into the next wave, then start it (organizer only) ----
	type Starts = { size: number; serverMs: number; categories: StartCat[] };
	let starts = $state<Starts | null>(data.starts);
	let startsAt = $state(Date.now());
	let latestStarts = 0;
	async function refreshStarts() {
		const mine = ++latestStarts;
		try {
			const r = await fetch(`/e/${data.slug}/starts`);
			const next = r.ok ? await r.json() : null; // 404 = the organizer turned the Start menu off
			if (mine !== latestStarts) return;
			starts = next;
			startsAt = Date.now();
			if (!starts && view === 'start') view = 'results';
		} catch {
			/* connection state shows the problem */
		}
	}
	const sc = $derived(starts?.categories.find((c) => c.id === cat?.id));
	let perGender = $state(false);
	const genderName = { M: 'Men', F: 'Women' } as const;
	const batchGender = (ms: StartRunner[]) => (ms.length && ms.every((m) => m.gender === ms[0].gender) && ms[0].gender in genderName ? genderName[ms[0].gender as 'M' | 'F'] : '');
	const poolOf = (c: StartCat, g: 'M' | 'F' | null) => c.free.filter((p) => !g || p.gender === g);
	const sinceStart = (gun: number) => fmt(Math.max(0, now + ((starts?.serverMs ?? 0) - startsAt) - gun));

	async function act(name: string, fields: Record<string, string>) {
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields)) fd.set(k, v);
		const r = await fetch(`?/${name}`, { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
		const res = deserialize(await r.text());
		if (res.type !== 'success') throw new Error((res.type === 'failure' && (res.data as { error?: string })?.error) || 'Something went wrong. Try again.');
		return res.data;
	}

	// the roll dialog: N empty boxes, then each box spins and lands one at a time on the runner the server drew
	type Roll = { cat: StartCat; gender: 'M' | 'F' | null; boxes: { shown: StartRunner | null; landed: boolean }[]; phase: 'ready' | 'rolling' | 'done'; err: string; batch: { id: number; name: string } | null };
	let roll = $state<Roll | null>(null);
	let rollRun = 0; // closing the dialog stops a spin that is still going
	function openRoll(c: StartCat, gender: 'M' | 'F' | null) {
		const n = Math.min(starts?.size ?? 5, poolOf(c, gender).length);
		roll = { cat: c, gender, boxes: Array.from({ length: n }, () => ({ shown: null, landed: false })), phase: 'ready', err: '', batch: null };
	}
	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	async function runRoll() {
		if (!roll || roll.phase !== 'ready') return;
		const run = ++rollRun;
		roll.phase = 'rolling';
		roll.err = '';
		let got: { batch: { id: number; name: string }; picks: StartRunner[] };
		try {
			got = (await act('roll', { category: String(roll.cat.id), ...(roll.gender ? { gender: roll.gender } : {}) })) as typeof got;
		} catch (err) {
			roll.phase = 'ready';
			roll.err = err instanceof Error ? err.message : 'Could not roll.';
			return;
		}
		// someone else may have rolled meanwhile: show as many boxes as the server actually drew
		roll.boxes = got.picks.map(() => ({ shown: null, landed: false }));
		roll.batch = got.batch;
		const pool = poolOf(roll.cat, roll.gender);
		const spinMs = reduceMotion ? 0 : 2200;
		for (let i = 0; i < got.picks.length; i++) {
			const t0 = Date.now();
			while (Date.now() - t0 < spinMs) {
				if (run !== rollRun || !roll) return;
				roll.boxes[i].shown = pool[Math.floor(Math.random() * pool.length)] ?? null; // display only; the draw is the server's
				const k = (Date.now() - t0) / spinMs;
				await wait(45 + 260 * k * k); // slows down before it lands
			}
			if (run !== rollRun || !roll) return;
			roll.boxes[i] = { shown: got.picks[i], landed: true };
			await wait(reduceMotion ? 150 : 600);
		}
		if (run === rollRun && roll) roll.phase = 'done';
		void refreshStarts();
	}
	function closeRoll() {
		rollRun++;
		roll = null;
	}

	// a wave card opens its runner list with the Start button
	let batchOpen = $state<number | null>(null);
	const openBatch = $derived(sc?.batches.find((b) => b.id === batchOpen) ?? null);
	let startErr = $state('');
	let starting = $state(false);
	async function startNow(id: number) {
		starting = true;
		startErr = '';
		try {
			await act('start', { id: String(id) });
			await refreshStarts();
		} catch (err) {
			startErr = err instanceof Error ? err.message : 'Could not start.';
		} finally {
			starting = false;
		}
	}

	function pick(id: number) {
		if (view === 'finish') view = 'results'; // the Finish view has no category: picking one leaves it
		active = id;
		batchSel = 'all';
		auto = false;
	}

	function toggle(key: string) {
		const s = new Set(open);
		s.has(key) ? s.delete(key) : s.add(key);
		open = s;
	}

	onMount(() => {
		reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
		track(res);
		const tick = setInterval(() => (now = Date.now()), 1000);
		let t: ReturnType<typeof setTimeout>;
		const es = new EventSource(`/e/${data.slug}/stream`);
		es.onopen = () => {
			connected = true;
			refresh(); // catch up on anything missed while disconnected
		};
		es.onerror = () => (connected = false);
		es.onmessage = () => (clearTimeout(t), (t = setTimeout(refresh, 250)));
		return () => (clearInterval(tick), clearTimeout(t), es.close());
	});

	// Categories the cycle visits: those with finishers (or all, when none have any yet).
	const cycleIds = $derived.by(() => {
		const list = res.categories.filter((c) => c.rows.length || res.categories.length === 1);
		return (list.length ? list : res.categories).map((c) => c.id);
	});
	const nextId = $derived(cycleIds.length ? cycleIds[(cycleIds.indexOf(active) + 1) % cycleIds.length] : -1);
	const nextName = $derived(res.categories.find((c) => c.id === nextId)?.name ?? '');

	let remaining = $state(0); // seconds until the next switch
	$effect(() => {
		if (!auto || view === 'finish') return; // the Finish view shows every category: nothing to cycle
		const total = cycleSec; // read here so changing the setting restarts the countdown
		remaining = total;
		const id = setInterval(() => {
			remaining -= 1;
			if (remaining <= 0) {
				if (nextId !== -1) (active = nextId), (batchSel = 'all');
				remaining = total;
			}
		}, 1000);
		return () => clearInterval(id);
	});
</script>

{#snippet medal(place: number, size: string)}
	<Trophy
		class="shrink-0 {size}"
		strokeWidth={2.5}
		role="img"
		aria-label={place === 1 ? 'Gold, first place' : place === 2 ? 'Silver, second place' : 'Bronze, third place'}
		style="fill: var(--{place === 1 ? 'gold' : place === 2 ? 'silver' : 'bronze'})"
	/>
{/snippet}

<!-- table zoom, used on Progress and Finish -->
{#snippet zoomControls()}
	<div class="flex items-center text-foreground" role="group" aria-label="Table zoom">
		<button type="button" onclick={() => zoomBy(-0.1)} disabled={zoom <= 0.5} aria-label="Zoom table out" class="h-11 w-12 border-2 border-border bg-card text-2xl font-bold hover:bg-accent disabled:opacity-40">−</button>
		<button type="button" onclick={() => (zoom = 1)} title="Back to 100%" class="h-11 min-w-20 border-y-2 border-border bg-card px-2 font-bold tabular-nums hover:bg-accent" aria-live="polite">{Math.round(zoom * 100)}%</button>
		<button type="button" onclick={() => zoomBy(0.1)} disabled={zoom >= 2} aria-label="Zoom table in" class="h-11 w-12 border-2 border-border bg-card text-2xl font-bold hover:bg-accent disabled:opacity-40">+</button>
	</div>
{/snippet}

{#snippet face(stamp: number | null | undefined, bib: string, size: string)}
	{#if stamp}<img src="/e/{data.slug}/photo/{bib}?v={stamp}" alt="" class="shrink-0 border-2 border-border object-cover {size}" loading="lazy" />{/if}
{/snippet}

<svelte:head><title>{res.event} · Live results</title></svelte:head>
<svelte:window onkeydown={zoomKeys} />
<Toaster position="top-center" />

<!-- with sponsors, a laptop or TV screen is locked to the screen height: only the board scrolls, so the sponsor strip always shows -->
<div class="chakra theme-{data.theme} flex min-h-screen flex-col p-4 md:p-6 {data.sponsors.length ? 'md:h-screen md:overflow-hidden' : ''}">
	<!-- the same backdrop as the Champions podium, behind every view (Admin > Sponsors & organizers > Background): the uploaded picture,
	     or the looping video with the red glows showing while it loads or with reduced motion -->
	{#if res.bg}
		<div class="fixed inset-0 -z-10 bg-cover bg-center" style="background-image: linear-gradient(rgb(0 0 0 / 0.35), rgb(0 0 0 / 0.55)), url(/e/{data.slug}/champions-bg?v={res.bg})" aria-hidden="true"></div>
	{:else}
		<div class="glow fixed inset-0 -z-10 overflow-hidden" aria-hidden="true"><span class="b1"></span><span class="b2"></span><span class="b3"></span></div>
		<video class="loop fixed inset-0 -z-10 size-full object-cover" src="/champions-loop.webm" autoplay muted loop playsinline disablepictureinpicture aria-hidden="true"></video>
	{/if}
	{#if podium && cat}
		<!-- full-screen Champions podium for one award (2nd · 1st · 3rd only). Its own dark red look whatever the board theme:
		     a slowly moving red backdrop (or the organizer's Champions background), partner logos top left, organizer logos
		     top center, timing logos top right (Admin > Sponsors & organizers). -->
		<div bind:this={podiumEl} class="champs fixed inset-0 z-50 flex flex-col overflow-auto text-white" role="dialog" aria-modal="true" aria-label="{cat.name} {podium.name} champions">
			{#if res.bg}
				<div class="absolute inset-0 -z-10 bg-cover bg-center" style="background-image: linear-gradient(rgb(0 0 0 / 0.35), rgb(0 0 0 / 0.55)), url(/e/{data.slug}/champions-bg?v={res.bg})"></div>
			{:else}
				<!-- the looping backdrop video (static/champions-loop.webm, VP9, no sound); the drifting CSS glows show underneath while it loads,
				     and instead of it where the browser cannot play WebM or the viewer asked for reduced motion -->
				<div class="glow absolute inset-0 -z-10 overflow-hidden" aria-hidden="true"><span class="b1"></span><span class="b2"></span><span class="b3"></span></div>
				<video class="loop absolute inset-0 -z-10 size-full object-cover" src="/champions-loop.webm" autoplay muted loop playsinline disablepictureinpicture aria-hidden="true"></video>
			{/if}
			<div class="stage m-auto flex w-full max-w-[110rem] flex-col px-[4vw] py-[3vh]">
				<!-- logos: partners · organizers · timing -->
				<div class="grid grid-cols-[1fr_auto_1fr] items-center gap-6">
					<div class="flex flex-wrap items-center gap-4">
						{#if data.partners.length}
							<span class="text-xs font-bold tracking-wide uppercase md:text-sm">In partnership with</span>
							{#each data.partners as s (s.id)}<img src="/e/{data.slug}/sponsor/{s.id}?v={s.v}" alt={s.name} title={s.name} class="h-10 w-auto max-w-44 object-contain md:h-[6vh]" />{/each}
						{/if}
					</div>
					<div class="flex items-center justify-center gap-6">
						{#each data.organizers as s (s.id)}<img src="/e/{data.slug}/sponsor/{s.id}?v={s.v}" alt={s.name} title={s.name} class="org h-16 w-auto max-w-72 object-contain md:h-[12vh]" />{/each}
					</div>
					<div class="flex flex-wrap items-center justify-end gap-4">
						{#if data.timing.length}
							<span class="text-sm font-bold uppercase italic md:text-lg">Timing by:</span>
							{#each data.timing as s (s.id)}<img src="/e/{data.slug}/sponsor/{s.id}?v={s.v}" alt={s.name} title={s.name} class="h-10 w-auto max-w-44 object-contain md:h-[6vh]" />{/each}
						{/if}
					</div>
				</div>

				<div class="head mt-[2vh] text-center">
					{#if !data.organizers.length}<p class="text-lg font-bold tracking-[0.3em] uppercase opacity-80 md:text-2xl">{res.event}</p>{/if}
					<h2 class="title font-black uppercase">Champions</h2>
					<p class="mt-[1vh] text-2xl font-bold uppercase md:text-[3.2vh]">{cat.name} {podium.name}</p>
				</div>

				<!-- 2 · 1 · 3, the champion highest -->
				<div class="pod mx-auto mt-[4vh] grid w-full max-w-[75rem] items-start gap-6 md:grid-cols-3 md:gap-[2vw]">
					{#each [2, 1, 3] as place (place)}
						{@const w = podium.winners.find((x) => x.place === place)}
						<section class="card p{place} flex flex-col items-center px-[1.5vw] text-center {place === 1 ? 'order-first md:order-none' : place === 2 ? 'md:mt-[3vh]' : 'md:mt-[5.5vh]'}">
							<span class="num font-black leading-none">{place}</span>
							<span class="word mt-[1vh] text-lg font-bold uppercase md:text-[1.9vh]">{placeWord(place)}</span>
							<hr class="my-[2.5vh] w-[85%] border-white/50" />
							{#if w}
								{@render face(w.photo, w.bib, 'face mb-2 size-20 rounded-full md:size-[10vh]')}
								<div class="space-y-[0.6vh]">
									{#each w.members?.length ? w.members : [{ name: w.name || 'Bib ' + w.bib }] as m}
										<p class="name text-lg font-bold uppercase md:text-[2vh]">{m.name}</p>
									{/each}
								</div>
								<span class="time mt-[1.5vh] font-black italic">{fmt(w.time)}</span>
								<p class="meta mt-[1.5vh] text-sm uppercase md:text-[1.6vh]">
									{#if w.members?.length && w.name}Team : <b>{w.name}</b>{:else}#{w.bib}{/if}{w.detail ? ` · ${w.detail}` : ''}
								</p>
							{:else}
								<span class="text-2xl opacity-60">—</span>
							{/if}
						</section>
					{/each}
				</div>
			</div>
		</div>
	{/if}
	<header class="flex flex-wrap items-start justify-between gap-4">
		<div class="min-w-0">
			<div class="flex items-center gap-3 md:gap-4">
				<!-- the event's own board logo (Admin > Sponsors & organizers), else the app logo (Settings) -->
				{#each data.boardLogos as s (s.id)}<img src="/e/{data.slug}/sponsor/{s.id}?v={s.v}" alt={s.name} title={s.name} class="w-auto max-w-80 object-contain {data.kiosk ? 'h-20 md:h-32' : 'h-14 md:h-20'}" />{:else}{#if data.logoV}<img src="/logo?v={data.logoV}" alt="" class="w-auto max-w-48 object-contain {data.kiosk ? 'h-16 md:h-24' : 'h-12 md:h-16'}" />{/if}{/each}
				<h1 class="font-display leading-[0.85] font-black uppercase italic {data.kiosk ? 'text-5xl md:text-8xl' : 'text-4xl md:text-7xl'}">{res.event}</h1>
			</div>
			{#if cat && view !== 'finish' && view !== 'map' && view !== 'start'}
				<p class="mt-3 uppercase italic {data.kiosk ? 'text-lg md:text-2xl' : 'text-sm md:text-base'}">
					Ranked by: <b>{cat.rankBy === 'finish' ? 'First across the finish line' : cat.rankBy === 'chip' || mode === 'own' ? 'Shortest time from own start' : 'Shortest time by category'}</b>
				</p>
			{/if}
		</div>
		<div class="flex flex-col items-end gap-2">
			{#if data.timing.length}
				<div class="flex items-center gap-3">
					<span class="font-bold uppercase italic {data.kiosk ? 'text-lg md:text-2xl' : 'text-sm md:text-base'}">Timing by:</span>
					{#each data.timing as s (s.id)}<img src="/e/{data.slug}/sponsor/{s.id}?v={s.v}" alt={s.name} title={s.name} class="w-auto max-w-44 object-contain {data.kiosk ? 'h-12 md:h-16' : 'h-10 md:h-12'}" />{/each}
				</div>
			{/if}
			<!-- the big screen is read from across the venue: everything up here is larger there -->
			<p class="flex flex-wrap items-center gap-x-2 font-bold tracking-widest uppercase {data.kiosk ? 'text-lg md:text-2xl' : 'text-xs'}" role="status">
				<span class="inline-block rounded-full {data.kiosk ? 'size-4 md:size-5' : 'size-2.5'}" style="background:{connected ? 'var(--start)' : 'var(--finish)'}"></span>
				{connected ? 'Live' : 'Reconnecting…'}
				<span class="font-normal tracking-normal text-muted-foreground normal-case">· {agoText}</span>
			</p>
		</div>
	</header>

	<div class="mt-4 flex flex-wrap items-center gap-3">
		<!-- the Finish view covers every category, so the category buttons are hidden there -->
		<div class="pills {view === 'finish' ? 'hidden' : ''}" role="tablist" aria-label="Categories">
			{#each res.categories as c (c.id)}
				<button role="tab" aria-selected={view !== 'finish' && c.id === cat?.id} onclick={() => pick(c.id)} class={data.kiosk ? 'h-14 px-6 text-2xl md:h-16 md:text-3xl' : ''}>
					{c.name} <span class="opacity-70">{c.rows.length}</span>
				</button>
			{/each}
		</div>
		{#if !data.kiosk}
			<div class="ml-auto flex flex-wrap gap-3">
				<div class="pills" role="group" aria-label="Show">
					{#each [['results', 'Results'], ['awards', 'Awards'], ['progress', 'Progress'], ...(data.hasRoute ? [['map', 'Map']] : []), ...(starts ? [['start', 'Start']] : []), ['finish', 'Finish']] as [v, label]}
						<button aria-pressed={view === v} onclick={() => (view = v as typeof view)}>{label}</button>
					{/each}
				</div>
				<div class="pills">
					<a href="/e/{data.slug}/wall">Finish wall</a>
					<a href="?kiosk&mode={mode}&cycle={cycleSec}&view={view}&cat={active}{zoom === 1 ? '' : `&zoom=${zoom}`}{showLatest ? '&latest=1' : ''}">Big screen</a>
				</div>
			</div>
		{:else}
			<div class="ml-auto opacity-25 transition-opacity hover:opacity-100 focus-within:opacity-100">{@render zoomControls()}</div>
			<p class="text-2xl font-bold uppercase md:text-3xl">{view === 'finish' ? 'Finish' : view === 'awards' ? 'Awards' : view === 'progress' ? 'Progress' : view === 'map' ? 'Map' : view === 'start' ? 'Start' : 'Results'}{auto && nextName && view !== 'finish' ? ` · next: ${nextName} in ${remaining}s` : ''}</p>
		{/if}
	</div>

	<!-- Awards: the category banner and the award cards sit straight on the backdrop; every other view is one rounded card with a red top band -->
	<main class="mt-6 {view === 'awards' && cat ? '' : 'rounded-[1.5rem] border border-foreground/20 bg-card'} {data.sponsors.length ? 'noscroll md:min-h-0 md:flex-1 md:overflow-y-auto' : ''}">
		{#if view === 'finish'}
			<!-- FINISH: the latest across the finish line in any category, newest on top. Times are unofficial until verified -->
			<div class="flex flex-wrap items-center justify-between gap-3 rounded-t-[1.4rem] bg-primary px-6 py-3 text-primary-foreground">
				<h2 class="font-display font-black uppercase {data.kiosk ? 'text-5xl md:text-8xl' : 'text-4xl md:text-6xl'}">Finish line</h2>
				<div class="flex flex-wrap items-center gap-3">
					<p class="font-bold tracking-wide uppercase {data.kiosk ? 'text-xl md:text-3xl' : 'text-lg'}">All categories · times are unofficial</p>
					{#if !data.kiosk}{@render zoomControls()}{/if}
				</div>
			</div>
			<div class="overflow-x-auto" style="zoom:{tableZoom}">
				<table class="w-full border-collapse text-left">
					<thead>
						<tr class="border-b-2 border-border font-bold tracking-wide uppercase {data.kiosk ? 'text-lg md:text-2xl' : 'text-sm'}">
							<th class="px-4 py-2">Bib</th>
							<th class="px-4 py-2">Name</th>
							<th class="px-4 py-2">Category</th>
							<th class="px-4 py-2">Finish time <span class="font-normal normal-case">(unofficial)</span></th>
						</tr>
					</thead>
					<tbody aria-live="polite">
						{#each res.finishLine ?? [] as r, i (r.category + ':' + r.bib)}
							<tr animate:flip={slide} in:fly|local={enter} class="border-b-2 border-border/15 last:border-b-0 {i === 0 ? 'latest bg-primary text-primary-foreground' : ''}">
								<td class="px-4 py-3 font-display leading-[0.85] font-black {data.kiosk ? 'text-6xl md:text-9xl' : 'text-5xl md:text-7xl'}">{r.bib}</td>
								<td class="px-4 py-3">
									{#if i === 0}<span class="mb-1 inline-block border-2 border-current px-2 text-sm font-bold tracking-widest uppercase {data.kiosk ? 'md:text-xl' : ''}">Just finished</span>{/if}
									<span class="block font-bold uppercase {data.kiosk ? 'text-3xl md:text-6xl' : 'text-2xl md:text-4xl'}">{r.name || 'Bib ' + r.bib}</span>
								</td>
								<td class="px-4 py-3 font-bold uppercase {data.kiosk ? 'text-2xl md:text-5xl' : 'text-xl md:text-3xl'}">{r.category}</td>
								<td class="px-4 py-3 whitespace-nowrap">
									<span class="block font-display leading-[0.85] font-black tabular-nums {data.kiosk ? 'text-5xl md:text-8xl' : 'text-3xl md:text-6xl'}">{r.time !== null ? fmt(r.time) : '—'}</span>
									<span class="text-sm font-bold tracking-widest uppercase opacity-80 {data.kiosk ? 'md:text-xl' : ''}">Unofficial</span>
								</td>
							</tr>
						{:else}
							<tr><td colspan="4" class="p-10 text-2xl text-muted-foreground">Nobody has crossed the finish line yet.</td></tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else if view === 'map' && data.hasRoute}
			<!-- the full route map, for showing the course and the checkpoints live -->
			<div class="relative h-[calc(100vh-2rem)] min-h-[600px]"><RouteMap slug={data.slug} category={cat?.id ?? null} /></div>
		{:else if view === 'start' && sc}
			<!-- START: roll runners into the next wave, then start each wave from its card -->
			<div class="flex flex-wrap items-center justify-between gap-3 rounded-t-[1.4rem] bg-primary px-6 py-3 text-primary-foreground">
				<h2 class="font-display text-4xl font-black uppercase md:text-6xl">{sc.name} start</h2>
				<p class="text-lg font-bold tracking-wide uppercase">{sc.freeCount} not yet in a wave · {sc.batches.length} batch{sc.batches.length === 1 ? '' : 'es'}</p>
			</div>
			{#if data.admin}
				<div class="flex flex-wrap items-center gap-3 border-b-2 border-border/15 px-4 py-3">
					<label class="flex h-12 items-center gap-2 border-2 border-border px-3 font-bold uppercase"><input type="checkbox" bind:checked={perGender} class="size-5" /> Roll per gender</label>
					{#each perGender ? (['M', 'F'] as const) : [null] as g}
						{@const n = poolOf(sc, g).length}
						<button type="button" disabled={!n} onclick={() => openRoll(sc, g)} class="h-12 border-2 border-border bg-primary px-5 text-lg font-bold text-primary-foreground uppercase disabled:opacity-40">
							Roll {g ? genderName[g] : 'runners'} <span class="opacity-70">({n} left)</span>
						</button>
					{/each}
					{#if perGender && sc.free.some((p) => !p.gender)}<p class="text-muted-foreground">{sc.free.filter((p) => !p.gender).length} runner(s) have no gender and are only rolled with Roll per gender off.</p>{/if}
				</div>
			{/if}
			<ul class="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
				{#each sc.batches as b (b.id)}
					{@const g = batchGender(b.members)}
					<li>
						<button type="button" onclick={() => ((batchOpen = b.id), (startErr = ''))} class="flex h-full w-full flex-col gap-1 border-2 border-border bg-card p-3 text-left hover:bg-accent">
							<span class="flex items-baseline justify-between gap-2">
								<span class="font-display text-4xl leading-none font-black uppercase">Wave {b.name}</span>
								<span class="border-2 border-border px-2 py-0.5 text-sm font-bold uppercase {b.gun_ms ? 'bg-primary text-primary-foreground' : ''}">{b.gun_ms ? 'Started' : 'Waiting'}</span>
							</span>
							<span class="font-bold uppercase">{b.members.length} runner{b.members.length === 1 ? '' : 's'}{g ? ` · ${g}` : ''}</span>
							{#if b.gun_ms}
								<span class="font-display text-3xl leading-none font-black tabular-nums">{sinceStart(b.gun_ms)}</span>
								<span class="font-bold uppercase">Started at {new Date(b.gun_ms).toLocaleTimeString()}</span>
							{/if}
							<span class="font-display text-2xl leading-tight font-black break-words text-start">{b.members.map((m) => m.bib).join(', ')}</span>
						</button>
					</li>
				{:else}
					<li class="col-span-full p-6 text-2xl text-muted-foreground">No waves yet in {sc.name}.{data.admin ? ' Press Roll to draw the first one.' : ''}</li>
				{/each}
			</ul>
		{:else if !cat}
			<p class="p-10 text-2xl text-muted-foreground">No participants registered for this event yet.</p>
		{:else}
			<div class="relative flex flex-wrap items-center justify-between gap-x-6 gap-y-1 overflow-hidden bg-primary px-6 py-3 text-primary-foreground md:px-8 {view === 'awards' ? 'rounded-full' : 'rounded-t-[1.4rem]'}">
				{#if auto}
					<div class="countdown absolute bottom-0 left-0 h-1.5 bg-primary-foreground" style="width:{(remaining / cycleSec) * 100}%" aria-hidden="true"></div>
				{/if}
				<h2 class="font-display text-3xl font-black uppercase italic md:text-5xl">{cat.name}</h2>
				<div class="flex flex-wrap items-center justify-end gap-x-4 gap-y-1">
					{#if clockMs !== null}<span class="font-display text-4xl leading-none font-black tabular-nums md:text-6xl" title="Race clock, from the gun start">{fmt(clockMs)}</span>{/if}
					<p class="text-sm font-bold tracking-wide uppercase italic md:text-lg">{cat.rows.length} finished{cat.held ? ` (+${cat.held} being verified)` : ''} <span class="mx-2">◆</span> {cat.started} started <span class="mx-2">◆</span> {cat.total} registered</p>
				</div>
			</div>
			{#if cat.provisional && cat.rows.length}
				<p class="px-6 py-2 text-lg font-bold">Finish times shown wave by batch. Places can still change until every wave is released.</p>
			{/if}
			{#if cat.noStart}
				<p class="border-b-2 border-border/15 bg-card px-4 py-2 text-lg font-bold text-destructive" role="alert">
					{cat.noStart} {cat.noStart === 1 ? 'runner has' : 'runners have'} crossed the finish but {cat.noStart === 1 ? 'has' : 'have'} no start time — press Start for this category, or add their start read on the Reads page.
				</p>
			{/if}
			{#if view === 'awards' && res.awardsHidden}
				<div class="p-10">
					<p class="font-display text-5xl leading-[0.85] font-black uppercase md:text-7xl">Awards coming soon</p>
					<p class="mt-3 text-2xl text-muted-foreground">The winners will be announced at the ceremony. Results are on the Results view.</p>
				</div>
			{:else if view === 'awards'}
				{#if brackets.length}
					<!-- Overall (overall, men/women/mixed, youngest/oldest, custom) or one age group at a time -->
					<div class="mt-6 flex flex-wrap items-center justify-between gap-3">
						<div class="pills" role="tablist" aria-label="Awards">
							<button role="tab" aria-selected={awardTab === 'overall'} onclick={() => (awardTab = 'overall')}>Overall</button>
							<button role="tab" aria-selected={awardTab === 'age'} onclick={() => (awardTab = 'age')}>Team age group</button>
						</div>
						<div class="pills {awardTab === 'overall' ? 'opacity-50' : ''}" role="tablist" aria-label="Age group">
							{#each brackets as b (b)}
								<button role="tab" aria-selected={awardTab === 'age' && b === bracketShown} onclick={() => ((awardTab = 'age'), (bracket = b))}>{b}</button>
							{/each}
						</div>
					</div>
				{/if}
				<div class="mt-6 grid gap-5 md:grid-cols-2 xl:grid-cols-3">
					{#each shownAwards as a (a.key)}
						<section class="award">
							<h3 class="flex items-center justify-between gap-2 bg-primary px-6 py-3 font-display text-3xl font-black text-primary-foreground uppercase italic md:text-4xl">
								{awardTitle(a)}
								<button type="button" onclick={() => openPodium(a.key)} class="shrink-0 p-1 hover:opacity-70" title="Show {a.name} full screen" aria-label="Show {a.name} full screen"><Maximize class="size-6 md:size-7" strokeWidth={2.5} /></button>
							</h3>
							<ol class="py-2">
								{#each a.winners as w (w.bib)}
									<li animate:flip={slide} class="grid grid-cols-[2.5rem_1fr_auto] items-center gap-3 px-6 py-3">
										<span class="font-display text-4xl leading-none font-black italic">{w.place}</span>
										<span class="flex min-w-0 items-center gap-3">
											{@render face(w.photo, w.bib, 'size-12 rounded-full')}
											<span class="min-w-0">
												<span class="block w-fit max-w-full border-b border-foreground/40 pb-1">
													{#each w.members?.length ? w.members : [{ name: w.name || 'Bib ' + w.bib }] as m}<span class="block truncate text-base leading-tight font-black uppercase italic md:text-lg">{m.name}</span>{/each}
												</span>
												<span class="mt-1 block truncate text-xs uppercase italic md:text-sm">{w.members?.length && w.name ? w.name : `#${w.bib}`}{w.detail ? ` · ${w.detail}` : ''}</span>
											</span>
										</span>
										<span class="font-display text-4xl leading-none font-black italic md:text-5xl">{fmt(w.time)}</span>
									</li>
								{/each}
							</ol>
						</section>
					{:else}
						<p class="p-6 text-2xl text-muted-foreground md:col-span-2 xl:col-span-3">
							{#if cat.provisional && (cat.held || cat.rows.length)}
								<!-- finishers exist, but awards wait until every runner in the category is released -->
								Awards for {cat.name} appear once all its results are released.{cat.held ? ` ${cat.held} finisher${cat.held === 1 ? ' is' : 's are'} being verified.` : ''}
							{:else}
								No finishers yet in {cat.name}, so no awards to show.
							{/if}
						</p>
					{/each}
				</div>
			{:else if view === 'progress'}
				{#if !data.kiosk}
					<div class="flex flex-wrap items-center gap-2 border-b-2 border-border/15 px-4 py-3">
						{#if catBatches.length}
							<div class="pills" role="tablist" aria-label="Wave">
								{#each [['all', 'All waves'], ['none', 'No wave']] as [id, label]}
									<button type="button" role="tab" aria-selected={id === batchSel} onclick={() => ((batchSel = id as typeof batchSel), (batchCycle = false))}>{label}</button>
								{/each}
							</div>
							<!-- one wave by its number, 1 to the last wave -->
							<label class="pills items-center px-4 font-extrabold uppercase italic">
								Wave
								<input type="number" min="1" max={catBatches.length} step="1" value={batchNo} onchange={pickBatchNo} aria-label="Wave number, 1 to {catBatches.length}" class="mx-2 h-9 w-20 rounded-lg border bg-background px-2 text-center not-italic {batchNo ? 'border-primary ring-2 ring-primary' : 'border-foreground/25'}" />
								of {catBatches.length}
							</label>
							<div class="pills"><button type="button" aria-pressed={batchCycle} onclick={toggleCycle} disabled={!liveBatches.length} title="Shows each wave still on course for 10 seconds; batches whose runners have all finished are skipped">Cycle waves {batchCycle ? 'on' : 'off'} · {liveBatches.length} running</button></div>
						{/if}
						<div class="pills ml-auto"><button type="button" aria-pressed={showLatest} onclick={() => (showLatest = !showLatest)}>Latest finishers {showLatest ? 'on' : 'off'}</button></div>
						{@render zoomControls()}
					</div>
				{/if}
				{#if showLatest}
					<!-- the last 5 across the finish line; a 6th pushes the oldest out. Newest on top, highlighted -->
					<ol class="min-w-0" style="zoom:{tableZoom}" aria-live="polite" aria-label="Latest finishers, newest first">
						{#each latestRows as r, i (r.bib)}
							<li animate:flip={slide} in:fly|local={enter} class="grid items-center gap-4 border-b-2 border-border/15 px-4 last:border-b-0 {data.kiosk ? 'grid-cols-[10rem_1fr_auto] py-4 md:grid-cols-[14rem_1fr_auto]' : 'grid-cols-[6rem_1fr_auto] py-3 md:grid-cols-[9rem_1fr_auto]'} {i === 0 ? 'latest bg-primary text-primary-foreground' : ''}">
								<span class="font-display leading-[0.85] font-black {data.kiosk ? 'text-6xl md:text-9xl' : 'text-5xl md:text-7xl'}">{r.bib}</span>
								<span class="min-w-0">
									{#if i === 0}<span class="mb-1 inline-block border-2 border-current px-2 text-sm font-bold tracking-widest uppercase {data.kiosk ? 'md:text-xl' : ''}">Just finished</span>{/if}
									<span class="block truncate font-bold uppercase {data.kiosk ? 'text-3xl md:text-6xl' : 'text-2xl md:text-4xl'}">{r.name || 'Bib ' + r.bib}</span>
								</span>
								<span class="font-display leading-[0.85] font-black tabular-nums {data.kiosk ? 'text-5xl md:text-8xl' : 'text-3xl md:text-6xl'}">{r.time !== null ? fmt(r.time) : 'Finished'}</span>
							</li>
						{:else}
							<li class="p-10 text-2xl text-muted-foreground">Nobody has crossed the finish line yet in {cat.name}.</li>
						{/each}
					</ol>
				{:else if data.routeCats.includes(cat.id)}
					<!-- the route map sits beside the table; its pins count who has passed each checkpoint, live -->
					<div class="grid xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
						<div class="min-w-0" style="zoom:{tableZoom}">{#key batchSel}<ProgressTable course={cat.course} rows={progRows} big={data.kiosk} batchOf={batchCol} category={cat.name} />{/key}</div>
						<div class="relative h-[70vh] min-h-[520px] border-t-2 border-border xl:sticky xl:top-0 xl:order-first xl:h-[max(460px,calc(100vh-19.5rem))] xl:border-t-0 xl:border-r-2"><RouteMap slug={data.slug} category={cat.id} compact /></div>
					</div>
				{:else}
					<div class="min-w-0" style="zoom:{tableZoom}">{#key batchSel}<ProgressTable course={cat.course} rows={progRows} big={data.kiosk} batchOf={batchCol} category={cat.name} />{/key}</div>
				{/if}
			{:else}
			{#key cat.id}
			<ol>
				{#each cat.rows as r (r.bib)}
					{@const key = `${cat.id}:${r.bib}`}
					<!-- the first `places` rows (the prizes this category awards) are large; the rest are smaller -->
					{@const big = r.rank !== null && r.rank <= cat.places}
					<li animate:flip={slide} in:fly|local={enter} class="border-b-2 border-border/15 last:border-b-0 {fresh.has(key) ? 'fresh' : ''}">
						<button
							class="grid w-full items-center text-left {big ? 'grid-cols-[2.5rem_4rem_1fr_auto] gap-2 px-3 py-2 md:grid-cols-[8rem_10rem_1fr_auto] md:gap-6' : 'grid-cols-[2rem_3rem_1fr_auto] gap-2 px-3 py-1 md:grid-cols-[5rem_6.5rem_1fr_auto] md:gap-5'}"
							onclick={() => toggle(key)}
							aria-expanded={open.has(key)}
						>
							<span class="font-display leading-[0.85] font-black {big ? 'text-4xl md:text-8xl' : 'text-2xl md:text-5xl'}">{r.rank ?? '–'}</span>
							<span class="font-display leading-[0.85] font-black {big ? 'text-3xl md:text-7xl' : 'text-xl md:text-4xl'}">{r.bib}</span>
							<span class="flex min-w-0 items-center gap-2 md:gap-4">
								{#if big}{@render face(r.photo, r.bib, 'size-12 md:size-20')}{/if}
								<span class="min-w-0 truncate font-bold uppercase {big ? 'text-lg md:text-5xl' : 'text-base md:text-3xl'}">{r.name || 'Bib ' + r.bib}{#if r.members}<span class="block truncate text-sm font-normal normal-case md:text-2xl" data-testid="team-runners">{r.members.map((m) => m.name).join(', ')}</span>{/if}</span>
								{#if big && r.rank !== null && r.rank <= 3}{@render medal(r.rank!, 'size-6 md:size-14')}{/if}
							</span>
							<span class="font-display leading-[0.85] font-black {big ? 'text-4xl md:text-8xl' : 'text-2xl md:text-5xl'}">{fmt(r.time!)}</span>
						</button>
						{#if open.has(key)}
							<p class="px-4 pb-3 text-xl md:pl-[10.5rem]">
								{#each r.splits as sp}<span class="mr-6 font-bold uppercase">{sp.station} <span class="font-normal">{fmt(sp.elapsed)}{#if sp.dwell !== undefined} · {fmt(sp.dwell)} at CP{/if}</span></span>{:else}<span class="text-muted-foreground">No checkpoint splits.</span>{/each}
							</p>
						{/if}
					</li>
				{:else}
					<li class="p-10 text-2xl text-muted-foreground">{cat.held ? `${cat.held} finisher${cat.held === 1 ? '' : 's'} in ${cat.name}: results are being verified.` : `No finishers yet in ${cat.name}.`} {cat.started} runner{cat.started === 1 ? '' : 's'} on course.</li>
				{/each}
			</ol>
			{/key}
			{/if}
		{/if}
	</main>

	{#if data.sponsors.length}
		<!-- sponsors, in the organizer's order (Admin > Sponsors); sits at the bottom of the screen when the board is short -->
		<footer class="mt-auto shrink-0 pt-3" aria-label="Sponsors">
			<!-- the logos are made for a dark backdrop: the Garage board is one already, other themes get a dark strip -->
			<div class="rounded-2xl px-4 py-2 text-white {data.theme === 'garage' ? '' : 'bg-[#101116]'}">
				<ul class="flex flex-wrap items-center justify-center gap-x-10 gap-y-2">
					{#each data.sponsors as s (s.id)}
						{@const logo = `/e/${data.slug}/sponsor/${s.id}?v=${s.v}`}
						<li>
							{#if s.url}<a href={s.url} target="_blank" rel="noopener noreferrer" title={s.name}><img src={logo} alt={s.name} class="h-10 w-auto max-w-48 object-contain {data.kiosk ? 'md:h-20' : 'md:h-12'}" loading="lazy" /></a>
							{:else}<img src={logo} alt={s.name} title={s.name} class="h-10 w-auto max-w-48 object-contain {data.kiosk ? 'md:h-20' : 'md:h-12'}" loading="lazy" />{/if}
						</li>
					{/each}
				</ul>
			</div>
		</footer>
	{/if}
</div>

<Dialog.Root open={roll !== null} onOpenChange={(o) => !o && closeRoll()}>
	{#if roll}
		<Dialog.Content class="max-h-[95vh] overflow-y-auto border-2 border-border sm:max-w-5xl" interactOutsideBehavior={roll.phase === 'rolling' ? 'ignore' : 'close'}>
			<Dialog.Header>
				<Dialog.Title class="font-display text-5xl leading-[0.85] font-black uppercase md:text-7xl">
					{roll.batch ? `Wave ${roll.batch.name}` : 'Roll'} · {roll.cat.name}{roll.gender ? ` · ${genderName[roll.gender]}` : ''}
				</Dialog.Title>
				<Dialog.Description class="text-lg">{roll.phase === 'done' ? `${roll.boxes.length} runner${roll.boxes.length === 1 ? '' : 's'} drawn. The batch is ready to start.` : `${roll.boxes.length} runner${roll.boxes.length === 1 ? '' : 's'} will be drawn at random, one at a time.`}</Dialog.Description>
			</Dialog.Header>
			<ol class="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-5" aria-live="polite">
				{#each roll.boxes as box, i}
					<li class="flex min-h-36 flex-col items-center justify-center gap-1 border-4 border-border p-3 text-center {box.landed ? 'landed bg-primary text-primary-foreground' : box.shown ? 'bg-accent' : 'bg-card'}">
						<span class="text-sm font-bold uppercase opacity-70">Box {i + 1}</span>
						{#if box.shown}
							<span class="font-display text-6xl leading-none font-black tabular-nums">{box.shown.bib}</span>
							<span class="line-clamp-2 font-bold uppercase">{box.shown.name}</span>
						{:else}
							<span class="font-display text-6xl leading-none font-black opacity-30">?</span>
						{/if}
					</li>
				{/each}
			</ol>
			{#if roll.err}<p class="font-bold text-destructive" role="alert">{roll.err}</p>{/if}
			<div class="flex flex-wrap gap-2">
				{#if roll.phase === 'ready'}
					<button type="button" onclick={runRoll} class="h-14 border-2 border-border bg-primary px-8 text-2xl font-bold text-primary-foreground uppercase">Start roll</button>
				{:else if roll.phase === 'rolling'}
					<p class="h-14 content-center text-2xl font-bold uppercase">Rolling…</p>
				{:else}
					{@const done = roll.batch}
					<button type="button" onclick={() => { closeRoll(); batchOpen = done?.id ?? null; startErr = ''; }} class="h-14 border-2 border-border bg-primary px-8 text-2xl font-bold text-primary-foreground uppercase">Open wave</button>
					<button type="button" onclick={closeRoll} class="h-14 border-2 border-border bg-card px-8 text-2xl font-bold uppercase">Close</button>
				{/if}
			</div>
		</Dialog.Content>
	{/if}
</Dialog.Root>

<Dialog.Root open={openBatch !== null} onOpenChange={(o) => !o && (batchOpen = null)}>
	{#if openBatch && sc}
		{@const g = batchGender(openBatch.members)}
		<Dialog.Content class="max-h-[95vh] overflow-y-auto border-2 border-border sm:max-w-3xl">
			<Dialog.Header>
				<Dialog.Title class="font-display text-5xl leading-[0.85] font-black uppercase md:text-6xl">{sc.name} · Wave {openBatch.name}{g ? ` · ${g}` : ''}</Dialog.Title>
				<Dialog.Description class="text-lg">
					{#if openBatch.gun_ms}Started at {new Date(openBatch.gun_ms).toLocaleTimeString()} · <b class="tabular-nums">{sinceStart(openBatch.gun_ms)}</b>{:else}{openBatch.members.length} runner{openBatch.members.length === 1 ? '' : 's'}, waiting for the start.{/if}
				</Dialog.Description>
			</Dialog.Header>
			<ol class="grid gap-1 sm:grid-cols-2">
				{#each openBatch.members as m (m.bib)}
					<li class="flex items-baseline gap-3 border-b-2 border-border/15 py-1.5"><span class="w-20 font-display text-3xl leading-none font-black">{m.bib}</span><span class="text-lg font-bold uppercase">{m.name}</span></li>
				{/each}
			</ol>
			{#if startErr}<p class="font-bold text-destructive" role="alert">{startErr}</p>{/if}
			{#if data.admin && !openBatch.gun_ms}
				{@const id = openBatch.id}
				<button type="button" disabled={starting} onclick={() => startNow(id)} class="h-16 border-2 border-border bg-primary px-8 text-3xl font-bold text-primary-foreground uppercase disabled:opacity-50">{starting ? 'Starting…' : 'Start race'}</button>
			{/if}
		</Dialog.Content>
	{/if}
</Dialog.Root>

<style>
	.landed {
		animation: land 0.45s cubic-bezier(0.16, 1, 0.3, 1);
	}
	@keyframes land {
		from {
			transform: scale(1.12);
		}
		to {
			transform: scale(1);
		}
	}
	.countdown {
		transition: width 1s linear;
	}
	.latest {
		animation: arrive 1.2s cubic-bezier(0.16, 1, 0.3, 1);
	}
	@keyframes arrive {
		from {
			box-shadow: inset 0 0 0 6px var(--fresh);
		}
		to {
			box-shadow: inset 0 0 0 0 transparent;
		}
	}
	.fresh {
		animation: flash 2.4s cubic-bezier(0.16, 1, 0.3, 1);
	}
	@keyframes flash {
		from {
			background: var(--fresh);
		}
		to {
			background: transparent;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.landed {
			animation: none;
		}
		.countdown {
			transition: none;
		}
		.latest {
			animation: none;
		}
		.fresh {
			animation: none;
			background: var(--fresh);
		}
	}
	/* the board still scrolls (wheel, touch, keys) but shows no scrollbar */
	.noscroll {
		scrollbar-width: none;
	}
	.noscroll::-webkit-scrollbar {
		display: none;
	}
	/* a rounded group of buttons or links (menus, categories, award tabs); the picked one is filled */
	.pills {
		display: flex;
		flex-wrap: wrap;
		overflow: hidden;
		border-radius: 1rem;
		border: 1px solid color-mix(in oklab, var(--foreground) 25%, transparent);
		background: color-mix(in oklab, var(--card) 60%, transparent);
	}
	.pills > :global(button),
	.pills > :global(a) {
		display: flex;
		align-items: center;
		gap: 0.4em;
		min-height: 2.75rem;
		padding: 0 1.1rem;
		font-weight: 800;
		font-style: italic;
		text-transform: uppercase;
		white-space: nowrap;
	}
	.pills > :global(:hover) {
		background: var(--accent);
		color: var(--accent-foreground);
	}
	.pills > :global([aria-selected='true']),
	.pills > :global([aria-pressed='true']) {
		background: var(--primary);
		color: var(--primary-foreground);
	}
	/* an award card: red header, dark see-through body, thin light border (the Champions glass, toned down) */
	.award {
		overflow: hidden;
		border-radius: 1.5rem;
		border: 1px solid color-mix(in oklab, var(--foreground) 22%, transparent);
		background: linear-gradient(160deg, color-mix(in oklab, var(--card) 85%, transparent), color-mix(in oklab, var(--background) 70%, transparent));
		-webkit-backdrop-filter: blur(6px);
		backdrop-filter: blur(6px);
		box-shadow: 0 1rem 2.5rem rgb(0 0 0 / 0.3);
	}
	/* Champions podium: dark red, like a stage screen, whatever the board theme */
	.champs {
		background: #0a0000;
		isolation: isolate;
	}
	.champs .title {
		font-size: min(11vw, 9vh);
		letter-spacing: 0.12em;
		line-height: 1;
		margin-top: 1vh;
	}
	/* transparent glassmorphism: the backdrop shows through with only a hint of frost and tint, a thin even white border
	   and a soft shadow */
	.champs .card {
		position: relative;
		overflow: hidden;
		padding-top: 4vh;
		padding-bottom: 4vh;
		border-radius: 1.5rem;
		background: linear-gradient(135deg, rgb(255 255 255 / 0.08), rgb(255 255 255 / 0.01));
		-webkit-backdrop-filter: blur(4px);
		backdrop-filter: blur(4px);
		border: 1px solid rgb(255 255 255 / 0.32);
		box-shadow: 0 1vh 4vh rgb(0 0 0 / 0.22);
		text-shadow: 0 1px 8px rgb(0 0 0 / 0.3);
	}
	/* a faint light along the top edge, as on a glass pane */
	.champs .card::after {
		content: '';
		position: absolute;
		inset: 0 0 auto 0;
		height: 1px;
		background: linear-gradient(90deg, transparent, rgb(255 255 255 / 0.7), transparent);
		pointer-events: none;
	}
	.champs .card > * {
		position: relative;
		z-index: 1;
	}
	.champs hr {
		border-color: rgb(255 255 255 / 0.35);
	}
	.champs .num {
		font-size: min(22vw, 13vh);
	}
	.champs .time {
		font-size: min(9vw, 6vh);
		line-height: 1;
	}
	/* LED wall (2352x843, about 2.8:1): wide and short, so the podium takes the width and every vertical gap shrinks,
	   keeping 1 · 2 · 3 and their names on one screen without scrolling */
	@media (min-aspect-ratio: 2/1) and (min-width: 768px) {
		.champs .stage { max-width: none; padding-top: 1.5vh; padding-bottom: 1.5vh; }
		.champs .org { height: 9vh; }
		.champs .head { margin-top: 0.5vh; }
		.champs .title { font-size: 7vh; margin-top: 0; }
		.champs .pod { max-width: 82vw; margin-top: 2vh; gap: 2.5vw; }
		.champs .card { padding-top: 2vh; padding-bottom: 2vh; margin-top: 0; }
		.champs .card.p2 { margin-top: 2vh; }
		.champs .card.p3 { margin-top: 3.5vh; }
		.champs .num { font-size: 10vh; }
		.champs .word { font-size: 2.4vh; margin-top: 0.5vh; }
		.champs hr { margin: 1.2vh 0; }
		.champs .face { width: 11vh; height: 11vh; }
		.champs .name { font-size: 3.4vh; line-height: 1.1; }
		.champs .time { font-size: 6.5vh; margin-top: 1vh; }
		.champs .meta { font-size: 2.2vh; margin-top: 1vh; }
	}
	/* the moving backdrop: three soft red glows drifting slowly over near-black, a seamless loop */
	.glow {
		background: radial-gradient(ellipse at 50% 55%, #3a0000 0%, #120000 55%, #050000 100%);
	}
	.glow span {
		position: absolute;
		border-radius: 50%;
		filter: blur(9vmax);
		mix-blend-mode: screen;
		will-change: transform;
	}
	.glow .b1 {
		width: 70vmax;
		height: 55vmax;
		left: 15%;
		top: 20%;
		background: rgb(150 0 0 / 0.5);
		animation: drift1 18s ease-in-out infinite alternate;
	}
	.glow .b2 {
		width: 50vmax;
		height: 45vmax;
		left: -10%;
		top: -15%;
		background: rgb(90 0 5 / 0.55);
		animation: drift2 23s ease-in-out infinite alternate;
	}
	.glow .b3 {
		width: 55vmax;
		height: 45vmax;
		right: -15%;
		bottom: -20%;
		background: rgb(170 10 5 / 0.3);
		animation: drift3 27s ease-in-out infinite alternate;
	}
	@keyframes drift1 {
		from { transform: translate(-8vw, -4vh) scale(1); }
		to { transform: translate(10vw, 8vh) scale(1.15); }
	}
	@keyframes drift2 {
		from { transform: translate(0, 0) scale(1.1); }
		to { transform: translate(25vw, 15vh) scale(0.9); }
	}
	@keyframes drift3 {
		from { transform: translate(0, 0) scale(0.9); }
		to { transform: translate(-30vw, -12vh) scale(1.2); }
	}
	@media (prefers-reduced-motion: reduce) {
		.glow span {
			animation: none;
		}
		.loop {
			display: none;
		}
	}
</style>
