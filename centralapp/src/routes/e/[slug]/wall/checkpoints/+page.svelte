<script lang="ts">
	import { onMount } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import CheckpointSplits from '$lib/components/CheckpointSplits.svelte';
	import { page } from '$app/state';
	import type { ProgressRow } from '$lib/progress';
	import { fly } from 'svelte/transition';

	let { data } = $props();

	// the runner published on the finish wall page: this screen follows the finish wall display, the live stream brings changes here
	const cat = $derived(data.display ? data.results.categories.find((c) => c.id === data.display!.catId) : undefined);
	// published while still on course too: the start shows now, the finish and total once their finish time is released
	const row = $derived(data.display ? cat?.progress.find((p) => p.bib === data.display!.bib) : undefined);
	const total = $derived(row ? (cat?.rows.find((r) => r.bib === row.bib)?.time ?? null) : null);

	// ?demo=10 (add &finished for the finished look): a made-up runner with that many checkpoints, to see how a long course fits on the TV (nothing is saved)
	const demoN = Math.min(30, Math.max(0, Math.floor(Number(page.url.searchParams.get('demo')) || 0)));
	const demo = demoN ? makeDemo(demoN, page.url.searchParams.has('finished')) : null;
	function makeDemo(n: number, finished: boolean) {
		const start = new Date().setHours(6, 0, 0, 0);
		const course = [{ id: 0, name: 'Start', kind: 'start' }, ...Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `Checkpoint ${i + 1}`, kind: 'checkpoint' })), { id: n + 1, name: 'Finish', kind: 'finish' }];
		const reached = finished ? n : Math.ceil(n * 0.7); // on course: the rest are still to come
		const at = course.map((s, i) => (s.kind === 'start' ? start : s.kind === 'finish' ? (finished ? start + (n + 1) * 7 * 60_000 : null) : i <= reached ? start + i * 7 * 60_000 + i * 13_000 : null));
		const row = { bib: 'D1', name: 'Demo Runner', state: 'on-course', rank: null, time: null, start, at, by: at.map(() => null), src: at.map(() => null), last: null, missed: [], dwell: course.map((c, i) => (c.kind === 'checkpoint' && at[i] !== null ? 90_000 : null)) } as ProgressRow; // 1:30 at each checkpoint, so Check out shows
		return { course, row, total: finished ? (n + 1) * 7 * 60_000 : null };
	}

	let full = $state(false);
	const toggle = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());

	onMount(() => {
		const sync = () => (full = !!document.fullscreenElement);
		document.addEventListener('fullscreenchange', sync);
		let t: ReturnType<typeof setTimeout>;
		const es = new EventSource(`/e/${data.slug}/stream`);
		es.onopen = () => invalidateAll(); // catch up on anything missed while disconnected
		es.onmessage = () => (clearTimeout(t), (t = setTimeout(() => invalidateAll(), 250)));
		return () => (document.removeEventListener('fullscreenchange', sync), clearTimeout(t), es.close());
	});
</script>

<svelte:head><title>{data.results.event} · Checkpoints display</title></svelte:head>

<!-- the whole screen is the button: a click (or Enter) toggles fullscreen, which browsers only allow after a click -->
<button type="button" onclick={toggle} class="theme-{data.theme} flex h-screen w-screen cursor-none items-stretch bg-background text-left" aria-label={full ? 'Leave fullscreen' : 'Go fullscreen'}>
	{#if demo}
		<CheckpointSplits course={demo.course} row={demo.row} name="Demo Runner" bib="D1" category="Demo" total={demo.total} fill />
	{:else if row && cat}
		{#key row.bib}
			<div class="flex h-full w-full" in:fly={{ y: 60, duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 800 }}>
				<CheckpointSplits course={cat.course} {row} name={data.display!.hideName ? 'Bib ' + row.bib : data.display!.name || row.name || 'Bib ' + row.bib} bib={row.bib} category={cat.name} {total} fill />
			</div>
		{/key}
	{/if}
</button>
{#if !full}<p class="pointer-events-none fixed bottom-2 left-1/2 -translate-x-1/2 text-sm text-white/50">Click anywhere for fullscreen</p>{/if}

<style>
	:global(body) {
		background: var(--background);
		overflow: hidden;
	}
</style>
