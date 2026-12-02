<script lang="ts">
	import { fmt } from '$lib/results';
	import { phTime } from '$lib/time';
	import type { CourseStation, ProgressRow } from '$lib/progress';

	// One runner on the checkpoints screen: the checkpoints they went through (check in and check out at each), then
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
			const at = row?.at[i] ?? null; // check in; check out = check in + the time to the marshal's OUT tap
			return [{ id: s.id, name: s.name, at, out: at !== null && row?.dwell?.[i] != null ? at + row.dwell[i]! : null, missed: !!row?.missed.includes(s.name) }];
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
		<!-- two columns: check in and check out stay on the checkpoint's line, joined (the AM/PM only after the check out) -->
		<div class="grid min-h-0 flex-1 {groups.length > 1 ? 'two grid-cols-2 gap-x-[4vw]' : ''}">
			{#each groups as g, gi (gi)}
				<div class="grp flex min-h-0 flex-col">
					{#if fill}
						<p class="cols font-bold text-muted-foreground uppercase" aria-hidden="true"><span></span><span></span><span class="text-right">Check in</span><span class="text-right">{groups.length > 1 ? 'Check in – out' : 'Check out'}</span></p>
					{/if}
					<ol class="list flex min-h-0 flex-1 flex-col {fill ? 'justify-center pt-[1vh]' : 'gap-0.5 pt-1'}">
						{#each g as s (s.id)}
							<li class="row font-display {s.at !== null ? '' : 'opacity-40'}">
								<span class="mark {s.at !== null ? 'text-primary' : ''}" aria-hidden="true">{s.at !== null ? '✓' : '–'}</span>
								<span class="name truncate">{s.name}</span>
								{#if s.at !== null}<span class="clock">{groups.length > 1 ? phTime(s.at).replace(/\s?[AP]M$/i, '') : phTime(s.at)}</span>{:else}<span></span>{/if}
								<span class="out">{s.out !== null ? phTime(s.out) : s.at !== null ? '—' : s.missed ? 'missed' : ''}</span>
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
	/* mark · checkpoint · check in · check out */
	.row,
	.cols {
		display: grid;
		grid-template-columns: 0.9em 1fr 4.9em 4.9em; /* fixed, so every row lines up; fits "12:59:59 PM" at the 0.8em times */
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
	/* check in and check out: the same size, side by side */
	.clock,
	.out {
		font-size: 0.8em;
		white-space: nowrap;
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
		/* two columns: mark | name | check in – check out, all on one line */
	.two .row,
	.two .cols {
		grid-template-columns: 0.9em 1fr 3.9em 4.9em; /* fixed, so the rows line up */
		gap: 0.3em;
	}
	.two .row .clock::after {
		content: ' –';
	}
	.two .row .out {
		text-align: left;
	}
	.two .cols > :nth-child(3) {
		display: none;
	}
	.two .cols > :nth-child(4) {
		grid-column: 3 / span 2;
	}
	.fill .two .list {
		gap: 0.35em;
		font-size: min(2.2vw, calc(34vh / var(--n)));
	}
	.fill .two .row,
	.fill .two .cols {
		font-size: min(2.2vw, calc(34vh / var(--n)));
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
	/* the TV: one grid per column of checkpoints, shared by the heading and every row (subgrid), so each column is as
	   wide as its widest time, the rows line up, and there is clear space between check in and check out */
	.fill .grp {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto auto;
		grid-template-rows: auto 1fr;
	}
	.fill .grp > .cols,
	.fill .grp > .list,
	.fill .grp .row {
		grid-column: 1 / -1;
		display: grid;
		grid-template-columns: subgrid;
	}
	/* rows spread evenly from the heading to the start/finish strip: no empty bands above and below, room between rows */
	.fill .grp > .list {
		align-content: space-evenly;
	}
	.fill .grp,
	.fill .grp .list,
	.fill .grp .cols,
	.fill .grp .row {
		column-gap: 5vw;
	}
	/* the wide gap is for the times: keep the ✓ next to its checkpoint name */
	.fill .grp .row .mark {
		margin-right: calc(0.4em - 5vw);
	}
	.fill .two .grp .row .mark {
		margin-right: calc(0.4em - 2.5vw);
	}
	.fill .two .grp,
	.fill .two .grp .list,
	.fill .two .grp .cols,
	.fill .two .grp .row {
		column-gap: 2.5vw;
	}
</style>
