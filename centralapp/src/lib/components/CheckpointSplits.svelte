<script lang="ts">
	import { fmt } from '$lib/results';
	import { phTime } from '$lib/time';
	import type { CourseStation, ProgressRow } from '$lib/progress';

	// One runner on the checkpoints screen: the checkpoints they went through (time of day and race time at each), then
	// their start, finish and total. It can be published while they are still on course: it shows the start and the
	// checkpoints so far, and the finish and total fill in by themselves once their finish time is released.
	// `fill` = the checkpoints display screen (second TV); otherwise a small preview on the finish wall page.
	type Props = { course: CourseStation[]; row: ProgressRow | undefined; name: string; bib: string; category: string; total: number | null; fill?: boolean };
	let { course, row, name, bib, category, total, fill = false }: Props = $props();

	const start = $derived(row?.start ?? null);
	const finishAt = $derived.by(() => {
		const i = course.findIndex((s) => s.kind === 'finish');
		return i >= 0 ? (row?.at[i] ?? null) : null;
	});
	const cps = $derived(
		course.flatMap((s, i) => {
			if (s.kind !== 'checkpoint') return [];
			const at = row?.at[i] ?? null;
			return [{ id: s.id, name: s.name, at, split: at !== null && start !== null ? Math.max(0, at - start) : null, missed: !!row?.missed.includes(s.name) }];
		})
	);
	const done = $derived(cps.filter((s) => s.at !== null).length);
	const finished = $derived(total !== null);
	// the TV splits a long course into two columns (1-5 left, 6-10 right) so each row can be bigger
	const groups = $derived(fill && cps.length > 5 ? [cps.slice(0, Math.ceil(cps.length / 2)), cps.slice(Math.ceil(cps.length / 2))] : [cps]);
</script>

<div class="splits chakra flex flex-col {fill ? 'fill h-full w-full p-[3vw] text-foreground' : 'gap-1 border-2 border-border bg-card p-3'}" style="--n:{Math.max(groups[0].length, 1)}; --w:{groups.length > 1 ? '2.6vw' : '4.2vw'}">
	<header class="flex items-end justify-between gap-4 {fill ? 'border-b-4 border-primary pb-[1.5vh]' : 'border-b-2 border-border/15 pb-1'}">
		<div class="min-w-0">
			<p class="head font-display truncate leading-none font-black uppercase">{name}</p>
			<p class="sub font-bold uppercase opacity-70">#{bib} · {category} · {finished ? 'Finished' : start !== null ? 'On course' : 'Not started'}{cps.length ? ` · ${done}/${cps.length} checkpoints` : ''}</p>
		</div>
	</header>

	{#if cps.length}
		<!-- two columns: the time of day goes on a small line under the checkpoint name, so the name has room -->
		<div class="grid min-h-0 flex-1 {groups.length > 1 ? 'two grid-cols-2 gap-x-[4vw]' : ''}">
			{#each groups as g, gi (gi)}
				<div class="flex min-h-0 flex-col">
					{#if fill}
						<p class="cols font-bold text-muted-foreground uppercase" aria-hidden="true"><span></span><span>{groups.length > 1 ? 'Checkpoint · time of day' : ''}</span><span class="text-right">{groups.length > 1 ? '' : 'Time of day'}</span><span class="text-right">Race time</span></p>
					{/if}
					<ol class="list flex min-h-0 flex-1 flex-col {fill ? (groups.length > 1 ? 'justify-start pt-[1vh]' : 'justify-center pt-[1vh]') : 'gap-0.5 pt-1'}">
						{#each g as s (s.id)}
							<li class="row font-display {s.at !== null ? '' : 'opacity-40'}">
								<span class="mark {s.at !== null ? 'text-primary' : ''}" aria-hidden="true">{s.at !== null ? '✓' : '–'}</span>
								<span class="name truncate">{s.name}</span>
								<span class="clock">{s.at !== null ? phTime(s.at) : ''}</span>
								<span>{s.split !== null ? fmt(s.split) : s.missed ? 'missed' : ''}</span>
							</li>
						{/each}
					</ol>
				</div>
			{/each}
		</div>
	{/if}

	<!-- start, finish and total: the finish and total wait for the finish time (and its release) -->
	<dl class="summary grid grid-cols-3 {fill ? 'mt-[2vh] gap-[2vw] rounded-[1.5rem] border border-foreground/20 bg-card px-[2vw] py-[2vh]' : 'mt-1 gap-2 border-t-2 border-border/15 pt-1'}">
		<div class={start !== null ? '' : 'opacity-40'}>
			<dt class="label font-bold uppercase opacity-70">Start</dt>
			<dd class="value font-display font-black tabular-nums">{start !== null ? phTime(start) : '—'}</dd>
		</div>
		<div class={finished ? '' : 'opacity-40'}>
			<dt class="label font-bold uppercase opacity-70">Finish</dt>
			<dd class="value font-display font-black tabular-nums">{finished && finishAt !== null ? phTime(finishAt) : '—'}</dd>
		</div>
		<div class="text-right {finished ? '' : 'opacity-40'}">
			<dt class="label font-bold uppercase opacity-70">Total</dt>
			<dd class="value total font-display font-black tabular-nums {fill && finished ? 'text-primary' : ''}">{finished ? fmt(total!) : '—'}</dd>
		</div>
	</dl>
</div>

<style>
	.head {
		font-size: 1.5rem;
	}
	.sub,
	.label {
		font-size: 0.8rem;
	}
	.value {
		font-size: 1.1rem;
		line-height: 1;
	}
	.value.total {
		font-size: 1.5rem;
	}
	/* mark · checkpoint · time of day · race time */
	.row,
	.cols {
		display: grid;
		grid-template-columns: 0.9em 1fr 3.9em 4.4em;
		align-items: baseline;
		gap: 0.5em;
	}
	.row {
		font-size: 1.1rem;
		line-height: 1;
		font-weight: 900;
		text-transform: uppercase;
	}
	.row > :last-child {
		text-align: right;
		font-variant-numeric: tabular-nums;
	}
	.clock {
		font-size: 0.6em;
		opacity: 0.7;
		text-align: right;
		font-variant-numeric: tabular-nums;
	}
	.mark {
		text-align: center;
	}
	/* the TV: rows shrink when the course has many checkpoints so the start/finish/total strip always fits */
	.fill .head {
		font-size: min(6vw, 10vh);
	}
	.fill .list {
		gap: 0.2em;
		font-size: min(var(--w), calc(36vh / var(--n)));
	}
	.fill .sub {
		font-size: 2vw;
	}
	.fill .row,
	.fill .cols {
		font-size: min(var(--w), calc(36vh / var(--n)));
	}
	.cols {
		padding-top: 1.5vh;
	}
	/* two columns: mark | name over time of day | race time */
	.two .row,
	.two .cols {
		grid-template-columns: 0.9em 1fr auto;
		grid-template-rows: auto auto;
		row-gap: 0.15em;
	}
	.two .row .mark {
		grid-row: 1 / span 2;
		align-self: center;
	}
	.two .row .name {
		grid-column: 2;
		grid-row: 1;
	}
	.two .row .clock {
		grid-column: 2;
		grid-row: 2;
		text-align: left;
		min-height: 1em;
	}
	.two .row > :last-child {
		grid-column: 3;
		grid-row: 1 / span 2;
		align-self: center;
	}
	.two .cols > :nth-child(3) {
		display: none;
	}
	.fill .two .list {
		gap: 0.35em;
		font-size: min(3.2vw, calc(20vh / var(--n)));
	}
	.fill .two .row,
	.fill .two .cols {
		font-size: min(3.2vw, calc(20vh / var(--n)));
	}
	.cols span {
		font-size: 0.4em;
	}
	.fill .label {
		font-size: 1.8vw;
	}
	.fill .value {
		font-size: min(5vw, 8vh);
	}
	.fill .value.total {
		font-size: min(7vw, 11vh);
	}
	.fill .summary {
		align-items: end;
	}
</style>
