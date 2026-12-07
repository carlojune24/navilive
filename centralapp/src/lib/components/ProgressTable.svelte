<script lang="ts">
	import { categoryLabel, fmt, type CourseStation, type ProgressRow } from '$lib/results';
	import { sourceLabel } from '$lib/readtrail';
	import { waitCredit, type WaitCfg } from '$lib/marshal';
	import { onMount, type Snippet } from 'svelte';
	import { flip } from 'svelte/animate';
	import { DropdownMenu } from 'bits-ui';
	import Ellipsis from '@lucide/svelte/icons/ellipsis';
	import * as Dialog from '$lib/components/ui/dialog/index.js';

	// Who has reached which station. `flags` (admin) also shows runners who skipped a station, so a missed read can be fixed.
	type Props = { course: CourseStation[]; rows: ProgressRow[]; flags?: boolean; big?: boolean; pageSize?: number; onOverride?: (r: ProgressRow) => void; overridden?: (bib: string) => boolean; release?: Snippet<[ProgressRow]>; batchOf?: (bib: string) => string | null; category?: string; onPenalty?: (r: ProgressRow) => void; onWait?: (r: ProgressRow) => void; onRemoveWait?: (r: ProgressRow) => void; still?: boolean; changes?: (bib: string) => Changes };
	let { course, rows, flags = false, big = false, pageSize = 0, onOverride, overridden, release, batchOf, category = '', onPenalty, onWait, onRemoveWait, still = false, changes }: Props = $props();
	// admin edits behind the times, for the Runner report: reads an admin voided (removed WAIT, replaced IN/OUT), the finish override, hand-set notes
	type Changes = { voided: { station_id: number; read_at_ms: number; is_wait: boolean; is_out: boolean; device_id?: string | null; voided_ms?: number | null }[]; override?: { finish_ms: number; reason: string; by: string; created_ms: number }; penaltyNote?: string | null; waitNote?: string | null; waitCfg?: WaitCfg };
	// r.wait also holds the marshal WAITs (removed per station below); the Wait time dialog edits only the minutes set by hand
	const handWait = (r: ProgressRow) => Math.max(0, Math.round((r.wait ?? 0) - (r.waits ?? []).reduce<number>((a, w) => a + (w ?? 0), 0)));
	// admin shows the Category column; the live board shows Gun time there instead (pageSize 0 = show every row)
	const showDivision = $derived(flags && rows.some((r) => r.division));
	// gun time: the runner's Start IN (time of day), else the start their time runs from
	const si = $derived(course.findIndex((s) => s.kind === 'start'));
	const gunAt = (r: ProgressRow) => (si >= 0 ? r.at[si] : null) ?? r.start;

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
	// split: check in here minus check in at the last station before it with a time (the start = r.start, what the race time runs from)
	const split = (r: ProgressRow, i: number) => {
		// the start run: race start to the start's check out (the start's dwell already runs from r.start)
		if (isStart(i)) return r.dwell?.[i] ?? null;
		const t = r.at[i];
		if (t === null) return null;
		for (let j = i - 1; j >= 0; j--) {
			const from = isStart(j) ? (r.start ?? r.at[j]) : r.at[j];
			if (from !== null) return Math.max(0, t - from);
		}
		return r.start === null ? null : Math.max(0, t - r.start);
	};
	// check out = check in + time there; the start's time there runs from r.start (a gun start has no start read)
	const outAt = (r: ProgressRow, i: number) => {
		const from = isStart(i) ? (r.start ?? r.at[i]) : r.at[i];
		return from !== null && r.dwell?.[i] != null ? from + r.dwell[i]! : null;
	};
	const arrived =(i: number) => rows.filter((r) => (isStart(i) ? r.start !== null : course[i].kind === 'finish' ? r.state === 'finished' : r.at[i] !== null)).length;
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
	const pinRunner = $derived(`sticky left-20 z-10 min-w-48 ${big ? 'md:left-28 md:min-w-72' : ''}`);
	// Category and Status pin after them at the measured widths, so only the station columns scroll
	let wRank = $state(0), wRunner = $state(0), wCat = $state(0);
	const pinL = (left: number) => `position:sticky;left:${left}px`;
	const edgeL = 'z-10 shadow-[2px_0_0_var(--border)]';
	// the line at the right edge of the pinned columns: Status on admin, Gun time on the live board
	// admin: the time's colour says how it got in (legend on the Progress page)
	const srcColor = (s: string | null) => (s === 'override' || s === 'admin_manual' ? 'text-red-600 dark:text-red-400' : s === 'marshal' ? 'text-blue-600 dark:text-blue-400' : s === 'rfid' ? 'text-green-700 dark:text-green-400' : '');
	// Total time (and on admin the Live board and ⋯ menu) stay pinned on the right, so only the stations scroll (rem offsets match the w-* widths)
	const menu = $derived(!!(onPenalty || onWait || onOverride));
	const pinR = (right: number) => `position:sticky;right:${right}rem`;
	const rLive = $derived(menu ? 3 : 0);
	const rTotal = $derived(rLive + (release ? 12 : 0)); // Live board (w-48) sits between Total time and the menu
	// the sideways scrollbar is hidden while still and shows thin only while scrolling
	let scrolling = $state(false);
	let quiet: ReturnType<typeof setTimeout>;
	// admin: the per-runner report (every station's times, then how the total adds up); `rp` on <html> limits printing to it
	let report = $state<ProgressRow | null>(null);
	const printReport = () => {
		document.documentElement.classList.add('rp');
		addEventListener('afterprint', () => document.documentElement.classList.remove('rp'), { once: true });
		print();
	};
	const onScroll = () => {
		scrolling = true;
		clearTimeout(quiet);
		quiet = setTimeout(() => (scrolling = false), 800);
	};
</script>

<div class="bar overflow-x-auto print:overflow-visible" class:scrolling onscroll={onScroll}>
	<table class="w-full border-collapse text-left">
		<thead>
			<tr class="bg-primary text-primary-foreground">
				<th bind:offsetWidth={wRank} class="{pinRank} bg-primary px-3 py-2 font-bold tracking-wide uppercase {head}">Rank</th>
				<th bind:offsetWidth={wRunner} class="{pinRunner} bg-primary px-3 py-2 font-bold tracking-wide whitespace-nowrap uppercase {head}">Race number</th>
				{#if showDivision}<th bind:offsetWidth={wCat} class="z-10 bg-primary px-3 py-2 font-bold tracking-wide uppercase {head}" style={pinL(wRank + wRunner)}>Category</th>{/if}
				{#if !flags}<th class="{edgeL} bg-primary px-3 py-2 font-bold tracking-wide whitespace-nowrap uppercase {head}" style={pinL(wRank + wRunner)}>Gun time</th>{/if}
				<!-- the live board has no Status column: the station cells already say where each runner is -->
				{#if flags}<th class="{edgeL} bg-primary px-3 py-2 font-bold tracking-wide uppercase {head}" style={pinL(wRank + wRunner + (showDivision ? wCat : 0))}>Status</th>{/if}
				{#each course as s, i (s.id)}
					<th class="px-3 py-2 font-bold tracking-wide whitespace-nowrap uppercase {head}">
						{s.name}
						<span class="block font-normal normal-case opacity-80">{arrived(i)} of {rows.length}</span>
					</th>
				{/each}
				<th class="z-10 w-40 min-w-40 bg-primary px-3 py-2 font-bold tracking-wide whitespace-nowrap uppercase shadow-[-2px_0_0_var(--border)] {head}" style={pinR(rTotal)}>Total time</th>
				{#if release}<th class="print:hidden z-10 w-48 min-w-48 bg-primary px-3 py-2 font-bold tracking-wide whitespace-nowrap uppercase {head}" style={pinR(rLive)}>Live board</th>{/if}
				{#if menu}<th class="print:hidden z-10 w-12 min-w-12 bg-primary px-1 py-2 {head}" style={pinR(0)}><span class="sr-only">Actions</span></th>{/if}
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
					{#if showDivision}<td class="z-10 bg-card px-3 py-1 font-bold whitespace-nowrap uppercase {text}" style={pinL(wRank + wRunner)}>{r.division ? categoryLabel(category, r.division) : '—'}</td>{/if}
					{#if !flags}<td class="{edgeL} bg-card px-3 py-1 font-display whitespace-nowrap {big ? 'text-3xl' : 'text-xl'} font-black" style={pinL(wRank + wRunner)}>{gunAt(r) !== null ? clock(gunAt(r)!) : '—'}</td>{/if}
					{#if flags}<td class="{edgeL} bg-card px-3 py-1 whitespace-nowrap {text}" style={pinL(wRank + wRunner + (showDivision ? wCat : 0))}>
						{#if held(r)}<b>Verifying</b>{:else if r.state === 'finished'}<b>Finished</b>{:else if r.state === 'on-course'}{r.last ? `At ${r.last}` : 'Started'}{:else}{status[r.state]}{/if}
						{#if flags && r.missed.length}<span class="block w-fit border-2 border-destructive px-1 text-xs font-bold text-destructive uppercase">Missed {r.missed.length}: {r.missed.join(', ')}</span>{/if}
					</td>{/if}
					{#each course as s, i (s.id)}
						{@const v = cell(r, i)}
						<td class="px-3 py-1 font-display whitespace-nowrap {big ? 'text-3xl' : 'text-xl'} font-black" title={tip(r, i)}>
								{#if flags}
								<span class={srcColor(r.src[i])}>{v ?? '—'}</span>
								<!-- admin: checkpoints and the finish always list await (marshal wait), check in (time of day read) and check out (marshal OUT tap); start/finish keep IN/OUT/Wait -->
{#if !isStart(i)}
<span class="grid grid-cols-[auto_auto] justify-start gap-x-2 font-sans text-xs font-normal">
	<span>Split</span><b>{split(r, i) !== null ? fmt(split(r, i)!) : '—'}</b>
	<span>{compact ? 'Wait' : 'Await'}</span><b>{r.waits?.[i] != null ? fmt(r.waits[i]!) : '—'}</b>
	<span>{compact ? 'In' : 'Check in'}</span><span>{r.at[i] !== null ? clock(r.at[i]!) : '—'}</span>
	<span>{compact ? 'Out' : 'Check out'}</span><span>{r.at[i] !== null && r.dwell?.[i] != null ? clock(r.at[i]! + r.dwell[i]!) : '—'}</span>
</span>
{:else}
								{#if split(r, i) !== null}<span class="block font-sans text-xs font-normal">Split <b>{fmt(split(r, i)!)}</b></span>{/if}
								{#if r.at[i] !== null}<span class="block font-sans text-xs font-normal">IN {clock(r.at[i]!)}</span>{/if}
								{#if outAt(r, i) !== null}<span class="block font-sans text-xs font-normal">OUT {clock(outAt(r, i)!)}</span>{/if}
								{#if r.waits?.[i] != null}<span class="block font-sans text-xs font-bold">Wait {fmt(r.waits[i]!)}</span>{/if}
{/if}
								{:else}
								<!-- live board: every station (start, checkpoints, finish) shows IN once the runner is in, then the time spent there
								     (check in to the marshal's OUT tap). Without an OUT there (start or finish not set to IN/OUT) the start shows its
								     time of day once the runner is past it, and a finisher the finish time; a held finish still says FINISHED -->
								{@const past = isStart(i) ? r.at.some((t, j) => j > i && t !== null) : course[i].kind === 'finish' && r.state === 'finished'}
								<span>{r.dwell?.[i] != null ? fmt(r.dwell[i]!) : !past && (isStart(i) ? gunAt(r) : r.at[i]) !== null ? 'IN' : (v ?? '—')}</span>
								{/if}
								{#if !compact && !flags}
								<!-- the read time as the station recorded it; the first line is the race time since the start -->
								{#if flags && (r.src[i] || r.by[i])}<span class="block font-sans text-xs normal-case" title="How this read got in, and who tagged it">{#if r.src[i]}<b class={r.src[i] === 'rfid' ? 'font-bold text-muted-foreground' : 'border-2 border-border bg-accent px-1 font-bold'}>{sourceLabel(r.src[i])}</b>{/if}{#if r.by[i] && !['MANUAL', 'MANUAL-CENTRAL', 'Override'].includes(r.by[i]!)}<span class="ml-1 text-muted-foreground">{r.by[i]}</span>{/if}</span>{/if}
								{#if v !== null && r.at[i] !== null && isStart(i) && r.at[i] !== r.start}<span class="block font-sans {big ? 'text-base' : 'text-xs'} font-normal text-muted-foreground">{isStart(i) ? 'read ' : ''}{clock(r.at[i]!)}</span>{/if}
								{#if flags && r.dwell?.[i] != null}<span class="block font-sans text-xs font-bold normal-case" title="From the marshal's IN tap to the OUT tap">+{fmt(r.dwell[i]!)} at {course[i].name}</span>{/if}
								{#if flags && r.waits?.[i] != null}<span class="block font-sans text-xs font-bold normal-case" title="Marshal WAIT: taken off the total time">wait {fmt(r.waits[i]!)}</span>{/if}
								{/if}
							</td>
					{/each}
					{#if flags}
						<td class="z-10 bg-card px-3 py-1 font-display text-xl font-black whitespace-nowrap shadow-[-2px_0_0_var(--border)]" style={pinR(rTotal)}>{r.time !== null ? fmt(r.time) : '—'}
								<!-- total = elapse − await + penalty -->
								<span class="grid grid-cols-[auto_auto] justify-start gap-x-2 font-sans text-xs font-normal">
									<span>Elapse time</span><span>{r.time !== null ? fmt(r.time - (r.penalty ?? 0) + (r.wait ?? 0)) : '—'}</span>
									<span title="Taken off the total time">Await</span><b>{r.wait ? `−${fmt(r.wait)}` : '—'}</b>
									<span title="Included in the total time">Penalty</span><b class={r.penalty ? 'text-destructive' : ''}>{r.penalty ? `+${fmt(r.penalty)}` : '—'}</b>
								</span>
							</td>
					{:else}
						<td class="z-10 bg-card px-3 py-1 font-display whitespace-nowrap {big ? 'text-3xl' : 'text-xl'} font-black shadow-[-2px_0_0_var(--border)]" style={pinR(0)}>{r.time !== null ? fmt(r.time) : '—'}{#if r.penalty && r.time !== null}<span class="block font-sans text-xs font-bold text-destructive normal-case" title="Included in the total time">+{fmt(r.penalty)} penalty</span>{/if}{#if r.wait && r.time !== null}<span class="block font-sans text-xs font-bold text-start normal-case" title="Already taken off the total time">−{fmt(r.wait)} wait</span>{/if}</td>
					{/if}
					{#if release}<td class="print:hidden z-10 bg-card px-3 py-1 whitespace-nowrap {text}" style={pinR(rLive)}>{@render release(r)}</td>{/if}
					{#if menu}
						<td class="print:hidden z-10 bg-card px-1 py-1" style={pinR(0)}>
							<DropdownMenu.Root>
								<DropdownMenu.Trigger class="grid size-10 place-items-center border-2 border-transparent hover:border-border" aria-label="Actions for {r.bib} {r.name}"><Ellipsis class="size-5" /></DropdownMenu.Trigger>
								<DropdownMenu.Portal>
									<DropdownMenu.Content align="end" sideOffset={4} class="z-50 min-w-52 border-2 border-border bg-popover p-1 text-popover-foreground shadow-lg">
										<DropdownMenu.Item onSelect={() => (report = r)} class="cursor-pointer px-3 py-2 font-bold uppercase data-highlighted:bg-accent">Runner report</DropdownMenu.Item>
											{#if onPenalty}<DropdownMenu.Item onSelect={() => onPenalty(r)} class="cursor-pointer px-3 py-2 font-bold uppercase data-highlighted:bg-accent">{r.penalty ? `Penalty (+${fmt(r.penalty)})` : 'Add penalty'}</DropdownMenu.Item>{/if}
										{#if onWait}<DropdownMenu.Item onSelect={() => onWait(r)} class="cursor-pointer px-3 py-2 font-bold uppercase data-highlighted:bg-accent">{handWait(r) ? `Wait time (−${fmt(handWait(r))})` : 'Add wait time'}</DropdownMenu.Item>{/if}
										{#if onRemoveWait && r.waits?.some((w) => w != null)}<DropdownMenu.Item onSelect={() => onRemoveWait(r)} class="cursor-pointer px-3 py-2 font-bold text-destructive uppercase data-highlighted:bg-accent">Remove wait…</DropdownMenu.Item>{/if}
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
<p class="px-3 py-1 {big ? 'text-base' : 'text-xs'} text-muted-foreground">{flags ? "Big time = race time from the start. Split = time from the station before (check in to check in); on the start, race start to the start's check out. Await = marshal wait taken off the total, Check in = time of day the station read the tag (the station's own clock), Check out = the marshal's OUT tap. Point at a time for how it got in and who tagged it." : 'Station times are the time spent at each station, from check in to check out.'}</p>
{#if flags}
	<Dialog.Root open={!!report} onOpenChange={(o) => !o && (report = null)}>
		<Dialog.Content class="runner-report max-h-[90vh] overflow-y-auto border-2 border-border sm:max-w-4xl">
			{#if report}
				{@const r = rows.find((x) => x.bib === report!.bib) ?? report}
				{@const fi = course.findIndex((s) => s.kind === 'finish')}
				<div>
					<p class="text-xs font-bold text-muted-foreground uppercase">Runner report{category ? ` · ${category}` : ''}</p>
					<Dialog.Title class="font-display text-3xl font-black">{r.bib}{#if batchOf?.(r.bib)}<span class="text-muted-foreground">-{batchOf(r.bib)}</span>{/if} · {r.name || '—'}</Dialog.Title>
					<p class="text-sm font-bold uppercase">
						{r.division ? `${categoryLabel(category, r.division)} · ` : ''}{held(r) ? 'Verifying' : r.state === 'on-course' && r.last ? `At ${r.last}` : status[r.state]}{r.state === 'finished' && r.rank ? ` · Rank ${r.rank}` : ''}
					</p>
					{#if r.missed.length}<p class="mt-1 w-fit border-2 border-destructive px-1 text-xs font-bold text-destructive uppercase">Missed {r.missed.length}: {r.missed.join(', ')}</p>{/if}
				</div>
				<div class="overflow-x-auto">
					<table class="w-full border-collapse text-left text-sm">
						<thead>
							<tr class="border-b-2 border-border text-xs uppercase">
								<th class="py-1 pr-3">Station</th><th class="pr-3">Check in</th><th class="pr-3">Race time</th><th class="pr-3">Split</th><th class="pr-3">Check out</th><th class="pr-3">Time there</th><th class="pr-3">Await</th><th>Source</th>
							</tr>
						</thead>
						<tbody>
							{#each course as s, i (s.id)}
								{@const t = isStart(i) ? (r.at[i] ?? r.start) : r.at[i]}
								<tr class="border-b border-border/30 whitespace-nowrap">
									<td class="py-1 pr-3 font-bold uppercase">{s.name}</td>
									<td class="pr-3 {srcColor(r.src[i])}">{t !== null ? clock(t) : '—'}</td>
									<td class="pr-3 font-bold">{isStart(i) ? (r.start !== null ? `Gun ${clock(r.start)}` : '—') : r.at[i] !== null && r.start !== null ? fmt(Math.max(0, r.at[i]! - r.start)) : '—'}</td>
									<td class="pr-3">{split(r, i) !== null ? fmt(split(r, i)!) : '—'}</td>
									<td class="pr-3">{outAt(r, i) !== null ? clock(outAt(r, i)!) : '—'}</td>
									<td class="pr-3">{r.dwell?.[i] != null ? fmt(r.dwell[i]!) : '—'}</td>
									<td class="pr-3">{r.waits?.[i] != null ? `−${fmt(r.waits[i]!)}` : '—'}</td>
									<td class="text-xs">{r.src[i] ? sourceLabel(r.src[i]) : '—'}{#if r.by[i] && !['MANUAL', 'MANUAL-CENTRAL', 'Override'].includes(r.by[i]!)}<span class="text-muted-foreground"> · {r.by[i]}</span>{/if}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				<!-- total = elapse − await + penalty, same as the Total time column -->
				<dl class="grid w-fit grid-cols-[auto_auto] gap-x-6 gap-y-1 border-2 border-border p-3">
					<dt>Start (race time from)</dt><dd class="font-bold">{r.start !== null ? clock(r.start) : '—'}</dd>
					<dt>Finish</dt><dd class="font-bold">{fi >= 0 && r.at[fi] !== null ? clock(r.at[fi]!) : r.state === 'finished' ? 'Finished (held)' : '—'}</dd>
					<dt>Elapse time</dt><dd class="font-bold">{r.time !== null ? fmt(r.time - (r.penalty ?? 0) + (r.wait ?? 0)) : '—'}</dd>
					<dt>Await (taken off)</dt><dd class="font-bold">{r.wait ? `−${fmt(r.wait)}` : '—'}</dd>
					<dt>Penalty (added)</dt><dd class="font-bold {r.penalty ? 'text-destructive' : ''}">{r.penalty ? `+${fmt(r.penalty)}` : '—'}</dd>
					<dt class="font-display text-xl font-black uppercase">Total time</dt><dd class="font-display text-xl font-black">{r.time !== null ? fmt(r.time) : '—'}</dd>
				</dl>
				{@const ch = changes?.(r.bib)}
				{@const hw = handWait(r)}
				{#if ch && (ch.voided.length || ch.override || hw || r.penalty)}
					{@const free = ch.waitCfg ? (ch.waitCfg.lockS + ch.waitCfg.graceS) * 1000 : null}
					<div>
						<p class="text-xs font-bold text-muted-foreground uppercase">Changes made by the organizer</p>
						<p class="mb-1 text-xs text-muted-foreground">Each row is one correction behind the times above. "Effect" is what it did to the total time: + made it longer, − made it shorter.</p>
						<div class="overflow-x-auto">
							<table class="w-full border-collapse text-left text-sm">
								<thead>
									<tr class="border-b-2 border-border text-xs uppercase">
										<th class="py-1 pr-3">Change</th><th class="pr-3">Station</th><th class="pr-3">Before</th><th class="pr-3">After</th><th class="pr-3">Wait time added back</th><th class="pr-3">Effect</th><th class="pr-3">Marshal</th><th class="pr-3">Changed at</th><th>Details</th>
									</tr>
								</thead>
								<tbody class="align-top">
									{#if ch.override}
										<tr class="border-b border-border/30">
											<td class="py-1 pr-3 font-bold whitespace-nowrap">Finish time set</td><td class="pr-3">Finish</td><td class="pr-3">—</td><td class="pr-3 whitespace-nowrap">{clock(ch.override.finish_ms)}</td><td class="pr-3">—</td><td class="pr-3">—</td><td class="pr-3">—</td><td class="pr-3 whitespace-nowrap">{new Date(ch.override.created_ms).toLocaleString()}</td>
											<td>{ch.override.reason}{ch.override.by ? ` · by ${ch.override.by}` : ''}</td>
										</tr>
									{/if}
									{#each ch.voided as v (`${v.station_id}-${v.read_at_ms}-${v.is_wait}-${v.is_out}`)}
										{@const i = course.findIndex((s) => s.id === v.station_id)}
										{@const name = course[i]?.name ?? `Station ${v.station_id}`}
										{@const inAt = i >= 0 ? (r.at[i] ?? null) : null}
										<tr class="border-b border-border/30">
											{#if v.is_wait}
												{@const waited = inAt !== null && inAt >= v.read_at_ms ? inAt - v.read_at_ms : null}
												{@const back = waited !== null && ch.waitCfg ? waitCredit(v.read_at_ms, inAt!, ch.waitCfg) : null}
												<td class="py-1 pr-3 font-bold whitespace-nowrap">Wait removed</td><td class="pr-3">{name}</td>
												<td class="pr-3">{back !== null ? `−${fmt(back)} taken off` : 'Taken off'}</td><td class="pr-3">Not taken off</td>
												<td class="pr-3 font-bold whitespace-nowrap">{back !== null ? fmt(back) : '—'}</td>
												<td class="pr-3 font-bold whitespace-nowrap">{back !== null ? `+${fmt(back)}` : '—'}</td>
												<td class="pr-3">{v.device_id || '—'}</td><td class="pr-3 whitespace-nowrap">{v.voided_ms ? new Date(v.voided_ms).toLocaleString() : 'Not recorded'}</td>
												<td>Waited {waited !== null ? fmt(waited) : '?'}: WAIT tap {clock(v.read_at_ms)}{inAt !== null ? `, check in ${clock(inAt)}` : ''}.{#if free !== null && waited !== null}{' '}{ch.waitCfg?.count === 'all' ? `A wait over ${fmt(free)} counts in full` : `The first ${fmt(free)} of a wait is not taken off`}.{/if}</td>
											{:else}
												{@const now = v.is_out ? (inAt !== null && r.dwell?.[i] != null ? inAt + r.dwell[i]! : null) : inAt}
												<td class="py-1 pr-3 font-bold whitespace-nowrap">{v.is_out ? 'Check out' : 'Check in'} changed</td><td class="pr-3">{name}</td>
												<td class="pr-3 whitespace-nowrap">{clock(v.read_at_ms)}</td><td class="pr-3 whitespace-nowrap">{now !== null ? clock(now) : '—'}</td>
												<td class="pr-3">—</td><td class="pr-3">—</td><td class="pr-3">{v.device_id || '—'}</td><td class="pr-3 whitespace-nowrap">{v.voided_ms ? new Date(v.voided_ms).toLocaleString() : 'Not recorded'}</td><td>The station's time was replaced by an admin.</td>
											{/if}
										</tr>
									{/each}
									{#if hw}
										<tr class="border-b border-border/30">
											<td class="py-1 pr-3 font-bold whitespace-nowrap">Wait time added</td><td class="pr-3">—</td><td class="pr-3">—</td><td class="pr-3">−{fmt(hw)} taken off</td><td class="pr-3">—</td><td class="pr-3 font-bold">−{fmt(hw)}</td><td class="pr-3">—</td><td class="pr-3">—</td><td>{ch.waitNote || 'Set by hand'}</td>
										</tr>
									{/if}
									{#if r.penalty}
										<tr class="border-b border-border/30">
											<td class="py-1 pr-3 font-bold whitespace-nowrap">Penalty</td><td class="pr-3">—</td><td class="pr-3">—</td><td class="pr-3">+{fmt(r.penalty)} added</td><td class="pr-3">—</td><td class="pr-3 font-bold text-destructive">+{fmt(r.penalty)}</td><td class="pr-3">—</td><td class="pr-3">—</td><td>{ch.penaltyNote || 'Set by hand'}</td>
										</tr>
									{/if}
								</tbody>
							</table>
						</div>
						{#if r.time !== null}
							<!-- before = final minus what each change did; only when every change's effect is known (a replaced time or a set finish is not) -->
							{@const known = !ch.override && ch.voided.every((v) => v.is_wait)}
							{@const effect = ch.voided.reduce((a, v) => { const i = course.findIndex((s) => s.id === v.station_id); const t = i >= 0 ? r.at[i] : null; return a + (t != null && t >= v.read_at_ms && ch.waitCfg ? waitCredit(v.read_at_ms, t, ch.waitCfg) : 0); }, 0) - hw + (r.penalty ?? 0)}
							<p class="mt-2 font-display text-xl font-black uppercase">{#if known && ch.waitCfg}Time before changes {fmt(r.time - effect)} → {/if}Final time {fmt(r.time)}</p>
						{/if}
					</div>
				{/if}
				<div class="flex justify-end print:hidden">
					<button type="button" class="border-2 border-border px-4 py-2 font-bold uppercase hover:bg-accent" onclick={printReport}>Print</button>
				</div>
			{/if}
		</Dialog.Content>
	</Dialog.Root>
{/if}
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

<style>
	.bar {
		scrollbar-width: thin;
		scrollbar-color: transparent transparent;
		transition: scrollbar-color 0.3s;
	}
	.bar.scrolling {
		scrollbar-color: color-mix(in oklab, currentColor 35%, transparent) transparent;
	}
	/* Print from the Runner report: only the report goes on paper */
	@media print {
		/* only the dialog's portal stays on paper, and the report flows as plain page content: a fixed, scrolled dialog printed
		   only the part in view */
		:global(html.rp),
		:global(html.rp body) {
			height: auto !important;
			overflow: visible !important;
		}
		:global(html.rp body > *:not(:has(.runner-report))),
		:global(html.rp [data-slot='dialog-overlay']) {
			display: none !important;
		}
		:global(html.rp .runner-report) {
			position: static !important;
			transform: none !important;
			width: auto !important;
			max-width: none !important;
			max-height: none !important;
			overflow: visible !important;
			border: 0 !important;
			box-shadow: none !important;
			translate: none !important;
		}
		:global(html.rp .runner-report .overflow-x-auto) {
			overflow: visible !important;
		}
		:global(html.rp [data-slot='dialog-close']) {
			display: none;
		}
	}
	/* paper does not scroll: unpin every column and shrink so all stations and Total time fit the page width */
	@media print {
		th,
		td {
			position: static !important;
			min-width: 0 !important;
			width: auto !important;
			max-width: none !important;
			padding: 2px 4px !important;
			box-shadow: none !important;
			font-size: 9pt !important;
			line-height: 1.15 !important;
		}
		td :global(span) {
			max-width: none !important;
		}
		th :global(span),
		td :global(.text-xs) {
			font-size: 6.5pt !important;
		}
		td :global(.text-3xl),
		td :global(.text-xl) {
			font-size: 10pt !important;
		}
	}
</style>
