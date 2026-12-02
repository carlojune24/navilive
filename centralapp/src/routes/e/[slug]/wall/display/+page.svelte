<script lang="ts">
	import { onMount } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { fmt } from '$lib/results';
	import { layoutOf } from '$lib/wall';
	import WallStage from '$lib/components/WallStage.svelte';
	import CheckpointSplits from '$lib/components/CheckpointSplits.svelte';
	import { page } from '$app/state';
	import { fade, fly } from 'svelte/transition';

	let { data } = $props();

	// the runner the organizer picked on the finish wall page; it can be on any laptop, the live stream brings the change here
	const catId = $derived(data.display?.catId ?? -1);
	const back = $derived(data.backdrops.find((b) => b.category_id === catId));
	const runner = $derived(data.display ? data.results.categories.find((c) => c.id === catId)?.rows.find((r) => r.bib === data.display!.bib && r.time !== null) : undefined);
	const texts = $derived({ time: runner ? fmt(runner.time!) : '', name: runner && !data.display!.hideName ? data.display!.name || runner.name || 'Bib ' + runner.bib : '' });
	// ?cycle (one TV only): the finish picture and the checkpoints screen take turns every 15 s. With two TVs, open /wall/checkpoints on the other one instead
	const cycle = page.url.searchParams.has('cycle');
	const cat = $derived(data.display ? data.results.categories.find((c) => c.id === catId) : undefined);
	const row = $derived(data.display ? cat?.progress.find((p) => p.bib === data.display!.bib) : undefined);
	let turn = $state(0);
	// on course (no finish time yet) there is no picture to show, so the checkpoints stay up
	const showCp = $derived(cycle && !!row && !!cat && (!runner || turn % 2 === 1));
	let reduceMotion = $state(false);
	const inT = $derived({ y: 60, duration: reduceMotion ? 0 : 800 });
	const outT = $derived({ duration: reduceMotion ? 0 : 500 });
	let draft = $state(layoutOf(undefined));
	$effect(() => {
		draft = layoutOf(back);
	});

	let full = $state(false);
	const toggle = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());

	onMount(() => {
		reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
		const spin = cycle ? setInterval(() => turn++, 15_000) : undefined;
		const sync = () => (full = !!document.fullscreenElement);
		document.addEventListener('fullscreenchange', sync);
		let t: ReturnType<typeof setTimeout>;
		const es = new EventSource(`/e/${data.slug}/stream`);
		es.onopen = () => invalidateAll(); // catch up on anything missed while disconnected
		es.onmessage = () => (clearTimeout(t), (t = setTimeout(() => invalidateAll(), 250)));
		return () => (clearInterval(spin), document.removeEventListener('fullscreenchange', sync), clearTimeout(t), es.close());
	});
</script>

<svelte:head><title>{data.results.event} · Finish wall display</title></svelte:head>

<!-- the whole screen is the button: a click (or Enter) toggles fullscreen, which browsers only allow after a click -->
<button type="button" onclick={toggle} class="display relative h-screen w-screen cursor-none overflow-hidden bg-black" aria-label={full ? 'Leave fullscreen' : 'Go fullscreen'}>
	{#key `${showCp}-${data.display?.bib ?? ''}`}
		<div class="absolute inset-0 flex {showCp ? `theme-${data.theme} items-stretch bg-background text-left` : 'items-center justify-center'}" in:fly={inT} out:fade={outT}>
			{#if showCp && row && cat}
				<CheckpointSplits course={cat.course} {row} name={data.display!.hideName ? 'Bib ' + row.bib : data.display!.name || row.name || 'Bib ' + row.bib} bib={row.bib} category={cat.name} total={runner?.time ?? null} fill />
			{:else}
				<WallStage slug={data.slug} {catId} {back} bind:draft {texts} fill />
			{/if}
		</div>
	{/key}
</button>
{#if !full}<p class="pointer-events-none fixed bottom-2 left-1/2 -translate-x-1/2 text-sm text-white/50">Click anywhere for fullscreen</p>{/if}

<style>
	:global(body) {
		background: #000;
		overflow: hidden;
	}
</style>
