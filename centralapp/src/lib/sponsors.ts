// Sponsor links are shown on the public board, so only plain web addresses are allowed.
/** '' for empty, the normalised address for http(s), null for anything else (javascript:, mailto:, garbage). */
export function cleanUrl(raw: string): string | null {
	const s = raw.trim();
	if (!s) return '';
	try {
		const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
		return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
	} catch {
		return null;
	}
}

// Sponsors & organizers page: what a logo is. Sponsors go in the live board's footer; organizers and partners on the Champions podium.
export type LogoKind = 'board' | 'organizer' | 'partner' | 'timing' | 'sponsor';
export const KINDS: { kind: LogoKind; title: string; one: string; where: string }[] = [
	{ kind: 'board', title: 'Board logo', one: 'Board logo', where: 'Shown next to the event name at the top of the live board, instead of the app logo (Settings).' },
	{ kind: 'organizer', title: 'Organizers', one: 'Organizer', where: 'Shown large at the top center of the full-screen Champions podium.' },
	{ kind: 'partner', title: 'Partners', one: 'Partner', where: 'Shown top left of the Champions podium, under "In partnership with".' },
	{ kind: 'timing', title: 'Timing', one: 'Timing', where: 'Shown top right of the Champions podium, under "Timing by".' },
	{ kind: 'sponsor', title: 'Sponsors', one: 'Sponsor', where: 'Shown in the strip at the bottom of the live board (also on the big screen).' }
];
export const kindOf = (v: unknown): LogoKind | null => (v === 'board' || v === 'organizer' || v === 'partner' || v === 'timing' || v === 'sponsor' ? v : null);
