<script lang="ts">
	import { categoryLabel, fmt, type CourseStation, type ProgressRow } from '$lib/results';
	import { sourceLabel } from '$lib/readtrail';
	import { onMount, type Snippet } from 'svelte';
	import { flip } from 'svelte/animate';
	import { DropdownMenu } from 'bits-ui';
	import Ellipsis from '@lucide/svelte/icons/ellipsis';

	// Who has reached which station. `flags` (admin) also shows runners who skipped a station, so a missed read can be fixed.
	type Props = { course: CourseStation[]; rows: ProgressRow[]; flags?: boolean; big?: boolean; pageSize?: number; onOverride?: (r: ProgressRow) => void; overridden?: (bib: string) => boolean; release?: Snippet<[ProgressRow]>; batchOf?: (bib: string) => string | null; category?: string; onPenalty?: (r: ProgressRow) => void; onWait?: (r: ProgressRow) => void; still?: boolean };
	let { course, rows, flags = false, big = false, pageSize = 0, onOverride, overridden, release, batchOf, category = '', onPenalty, onWait, still = false }: Props = $props();
	const mins = (ms: number) => `${Math.round((ms / 60000) * 100) / 100} min`;
	const showDivision = $derived(rows.some((r) => r.division)); // pageSize 0 = show every row

	// when a new finish changes the places, rows slide to their new spot; people who ask for less motion get none
	let reduceMotion = $state(false);
	onMount(() => (reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches));
	const slide = $derived({ duration: reduceMotion || still ? 0 : 600 });

	let page = $state(0);
	const pages = $derived(pageSize ? Math.max(1, Math.ceil(rows.length / pageSize)) : 1);
	const at = $derived(Math.min(page, pages - 1)); // rows can shrink under us (live updates, category switch)
	const shown = $derived(pageSize ? rows.slice(at * pageSize, (at + 1) * pageSize) : rows);

	const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
	// the start station shows the clock time; every later station shows the race time at that point
	// r.start is what the race time is measured from (the gun start in gun mode), so the Start column shows it even for a runner with no start read
	const isStart = (i: number) => course[i].kind === 'start';
	// a finisher whose finish read is held back until the results are released
	const held = (r: ProgressRow) => r.state === 'finished' && course.some((s, i) => s.kind === 'finish' && r.at[i] === null);
	const cell = (r: ProgressRow, i: number) => {
		const t = r.at[i];
		if (isStart(i)) return r.start !== null ? clock(r.start) : t === null ? null : clock(t);
		if (t === null) return course[i].kind === 'finish' && r.state === 'finished' ? 'FINISHED' : null;
		if (course[i].kind === 'finish') return clock(t); // the race time is the Total time column, so Finish shows the time of day
		return r.start === null ? clock(t) : fmt(Math.max(0, t - r.start));
	};
	const arrived = (i: number) => rows.filter((r) => (isStart(i) ? r.start !== null : course[i].kind === 'finish' ? r.state === 'finished' : r.at[i] !== null)).length;
	const status = { 'not-started': 'Not started', 'on-course': 'On course', finished: 'Finished' } as const;
	const text = $derived(big ? 'text-xl md:text-3xl' : 'text-base');
	const head = $derived(big ? 'text-base md:text-xl' : 'text-sm');
	// 5+ stations: one line per cell; the read time, source and marshal notes move to the hover text
	const compact = $derived(course.length >= 5);
	const tip = (r: ProgressRow, i: number) =>
		[
			r.at[i] !== null ? `Read at ${clock(r.at[i]!)} (station clock)` : '',
			flags && r.src[i] ? `Source: ${sourceLabel(r.src[i])}` : '',
			flags && r.by[i] && !['MANUAL', 'MANUAL-CENTRAL', 'Override'].includes(r.by[i]!) ? `By: ${r.by[i]}` : '',
			flags && r.dwell?.[i] != null ? `+${fmt(r.dwell[i]!)} at ${course[i].name} (IN to OUT)` : '',
			flags && r.waits?.[i] != null ? `Marshal wait ${fmt(r.waits[i]!)} (taken off the total)` : ''
		]
			.filter(Boolean)
			.join('\n');
	// Rank and Runner stay on screen while the stations scroll sideways
	const pinRank = $derived(`sticky left-0 z-10 w-20 min-w-20 ${big ? 'md:w-28 md:min-w-28' : ''}`);
	const pinRunner = $derived(`sticky left-20 z-10 min-w-48 shadow-[2px_0_0_var(--border)] ${big ? 'md:left-28 md:min-w-72' : ''}`);
</script>

<div class="overflow-x-auto print:overflow-visible">
	<table class="w-full border-collapse text-left">
		<thead>
			<tr class="bg-primary text-primary-foreground">
				<th class="{pinRank} bg-primary px-3 py-2 font-bold tracking-wide uppercase {head}">Rank</th>
				<th class="{pinRunner} bg-primary px-3 py-2 font-bold tracking-wide whitespace-nowrap uppercase {head}">{batchOf ? 'Bib-Batch' : 'Bib'}</th>
				{#if showDivision}<th class="px-3 py-2 font-bold tracking-wide uppercase {head}">Category</th>{/if}
				<th class="px-3 py-2 font-bold tracking-wide uppercase {head}">Status</th>
				{#each course as s, i (s.id)}
					<th class="px-3 py-2 font-bold tracking-wide whitespace-nowrap uppercase {head}">
						{s.name}
						<span class="block font-normal normal-case opacity-80">{arrived(i)} of {rows.length}</span>
					</th>
				{/each}
				<th class="px-3 py-2 font-bold tracking-wide whitespace-nowrap uppercase {head}">Total time</th>
				{#if flags}<th class="px-3 py-2 font-bold tracking-wide uppercase {head}">Check</th>{/if}
				{#if release}<th class="print:hidden px-3 py-2 font-bold tracking-wide uppercase {head}">Live board</th>{/if}
				{#if onPenalty || onWait || onOverride}<th class="print:hidden px-3 py-2 {head}"><span class="sr-only">Actions</span></th>{/if}
			</tr>
		</thead>
		<tbody>
			{#each shown as r (r.bib)}
				<tr animate:flip={slide} class="print:break-inside-avoid border-b-2 border-border/15 {r.state === 'not-started' ? 'text-muted-foreground' : ''}">
					<td class="{pinRank} bg-card font-display px-3 py-1 text-3xl leading-[0.9] font-black {big ? 'md:text-5xl' : ''}">{r.state === 'finished' && r.rank ? r.rank : '—'}</td>
					<td class="{pinRunner} bg-card px-3 py-1">
						<span class="block font-display text-3xl leading-[0.9] font-black whitespace-nowrap {big ? 'md:text-5xl' : ''}">{r.bib}{#if batchOf?.(r.bib)}<span class="text-muted-foreground">-{batchOf(r.bib)}</span>{/if}</span>
						<span class="block max-w-64 font-bold uppercase {big ? 'text-base md:text-xl md:max-w-96' : 'text-sm'}">{r.name || '—'}</span>
					</td>
					{#if showDivision}<td class="px-3 py-1 font-bold whitespace-nowrap uppercase {text}">{r.division ? categoryLabel(category, r.division) : '—'}</td>{/if}
					<td class="px-3 py-1 whitespace-nowrap {text}">
						{#if held(r)}<b>Verifying</b>{:else if r.state === 'finished'}<b>Finished</b>{:else if r.state === 'on-course'}{r.last ? `At ${r.last}` : 'Started'}{:else}{status[r.state]}{/if}
					</td>
					{#each course as s, i (s.id)}
						{@const v = cell(r, i)}
						<td class="px-3 py-1 font-display whitespace-nowrap {big ? 'text-3xl' : 'text-xl'} font-black" title={tip(r, i)}>
								<span class={compact && flags && r.src[i] && r.src[i] !== 'rfid' ? 'underline decoration-dotted' : ''}>{v ?? '—'}</span>
								{#if !compact}
								<!-- the read time as the station recorded it; the first line is the race time since the start -->
								{#if flags && (r.src[i] || r.by[i])}<span class="block font-sans text-xs normal-case" title="How this read got in, and who tagged it">{#if r.src[i]}<b class={r.src[i] === 'rfid' ? 'font-bold text-muted-foreground' : 'border-2 border-border bg-accent px-1 font-bold'}>{sourceLabel(r.src[i])}</b>{/if}{#if r.by[i] && !['MANUAL', 'MANUAL-CENTRAL', 'Override'].includes(r.by[i]!)}<span class="ml-1 text-muted-foreground">{r.by[i]}</span>{/if}</span>{/if}
								{#if v !== null && r.at[i] !== null && course[i].kind !== 'finish' && (!isStart(i) ? r.start !== null : r.at[i] !== r.start)}<span class="block font-sans {big ? 'text-base' : 'text-xs'} font-normal text-muted-foreground">{isStart(i) ? 'read ' : ''}{clock(r.at[i]!)}</span>{/if}
								{#if flags && r.dwell?.[i] != null}<span class="block font-sans text-xs font-bold normal-case" title="From the marshal's IN tap to the OUT tap">+{fmt(r.dwell[i]!)} at {course[i].name}</span>{/if}
								{#if flags && r.waits?.[i] != null}<span class="block font-sans text-xs font-bold normal-case" title="Marshal WAIT: taken off the total time">wait {fmt(r.waits[i]!)}</span>{/if}
								{/if}
							</td>
					{/each}
					<td class="px-3 py-1 font-display whitespace-nowrap {big ? 'text-3xl' : 'text-xl'} font-black">{r.time !== null ? fmt(r.time) : '—'}{#if r.penalty && r.time !== null}<span class="block font-sans text-xs font-bold text-destructive normal-case" title="Included in the total time">+{mins(r.penalty)} penalty</span>{/if}{#if r.wait && r.time !== null}<span class="block font-sans text-xs font-bold text-start normal-case" title="Already taken off the total time">−{mins(r.wait)} wait</span>{/if}</td>
					{#if flags}
						<td class="px-3 py-1">
							{#if r.missed.length}<span class="inline-block border-2 border-destructive px-1 font-bold text-destructive uppercase">Missed {r.missed.length}: {r.missed.join(', ')}</span>{/if}
						</td>
					{/if}
					{#if release}<td class="print:hidden px-3 py-1 whitespace-nowrap {text}">{@render release(r)}</td>{/if}
					{#if onPenalty || onWait || onOverride}
						<td class="print:hidden px-1 py-1">
							<DropdownMenu.Root>
								<DropdownMenu.Trigger class="grid size-10 place-items-center border-2 border-transparent hover:border-border" aria-label="Actions for {r.bib} {r.name}"><Ellipsis class="size-5" /></DropdownMenu.Trigger>
								<DropdownMenu.Portal>
									<DropdownMenu.Content align="end" sideOffset={4} class="z-50 min-w-52 border-2 border-border bg-popover p-1 text-popover-foreground shadow-lg">
										{#if onPenalty}<DropdownMenu.Item onSelect={() => onPenalty(r)} class="cursor-pointer px-3 py-2 font-bold uppercase data-highlighted:bg-accent">{r.penalty ? `Penalty (+${mins(r.penalty)})` : 'Add penalty'}</DropdownMenu.Item>{/if}
										{#if onWait}<DropdownMenu.Item onSelect={() => onWait(r)} class="cursor-pointer px-3 py-2 font-bold uppercase data-highlighted:bg-accent">{r.wait ? `Wait time (−${mins(r.wait)})` : 'Add wait time'}</DropdownMenu.Item>{/if}
										{#if onOverride}<DropdownMenu.Item onSelect={() => onOverride(r)} class="cursor-pointer px-3 py-2 font-bold uppercase data-highlighted:bg-accent">{overridden?.(r.bib) ? 'Override ✓' : 'Override time'}</DropdownMenu.Item>{/if}
									</DropdownMenu.Content>
								</DropdownMenu.Portal>
							</DropdownMenu.Root>
						</td>
					{/if}
				</tr>
			{:else}
				<tr><td colspan={course.length + 9} class="p-6 text-muted-foreground">No runners in this category yet.</td></tr>
			{/each}
		</tbody>
	</table>
</div>
<p class="px-3 py-1 {big ? 'text-base' : 'text-xs'} text-muted-foreground">{compact ? `Point at a time to see when the station read the tag (the station's own clock)${flags ? ', how it got in and any marshal notes. Dotted underline = not from the reader' : ''}.` : "Small times under each result are the time of day the station read the tag (the station's own clock, not the server's)."}</p>
{#if pages > 1}
	<div class="flex flex-wrap items-center justify-between gap-2 border-t-2 border-border/15 px-4 py-2 font-bold uppercase">
		<span>{at * pageSize + 1}–{Math.min(rows.length, (at + 1) * pageSize)} of {rows.length}</span>
		<div class="flex items-center gap-1">
			<button type="button" class="border-2 border-border px-3 py-1 disabled:opacity-30" disabled={at === 0} onclick={() => (page = at - 1)}>Prev</button>
			{#each Array.from({ length: pages }, (_, i) => i) as i}
				<button type="button" class="min-w-9 border-2 border-border px-2 py-1 {i === at ? 'bg-primary text-primary-foreground' : ''}" aria-current={i === at ? 'page' : undefined} onclick={() => (page = i)}>{i + 1}</button>
			{/each}
			<button type="button" class="border-2 border-border px-3 py-1 disabled:opacity-30" disabled={at === pages - 1} onclick={() => (page = at + 1)}>Next</button>
		</div>
	</div>
{/if}
