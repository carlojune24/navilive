// Lets a marshal page open again with no signal (a phone that killed the tab, a pull-to-refresh offline). Only the
// marshal page and the app's own files are cached; the admin, the public board and every /api call go to the server as
// before. Browsers run service workers on https and localhost only: on the venue LAN (plain http) nothing changes.
import { self as sw } from '$app/service-worker';
import { assets, immutable } from '$app/manifest';
import { version } from '$app/env';

// the root tsconfig has DOM types, not the worker ones: the few event shapes used here, spelled out
type WaitEvent = Event & { waitUntil(p: Promise<unknown>): void };
type FetchEvent = WaitEvent & { request: Request; respondWith(r: Response | Promise<Response>): void };

const CACHE = `nv-${version}`;
// manifest paths are relative to the base path, which this app leaves at the site root
const ASSETS = new Set([...immutable, ...assets].map((a) => '/' + a.path.replace(/^\/+/, '')));

sw.addEventListener('install', (event: WaitEvent) => {
	event.waitUntil(caches.open(CACHE).then((c) => c.addAll([...ASSETS])).then(() => sw.skipWaiting()));
});

sw.addEventListener('activate', (event: WaitEvent) => {
	// a new deploy: drop the previous build's files
	event.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
			.then(() => sw.clients.claim())
	);
});

sw.addEventListener('fetch', (event: FetchEvent) => {
	const req = event.request;
	if (req.method !== 'GET') return;
	const url = new URL(req.url);
	if (url.origin !== sw.location.origin || url.pathname.startsWith('/api/')) return;

	// the build's own files: right until the next deploy, which installs a new cache (see activate)
	if (ASSETS.has(url.pathname)) {
		event.respondWith(caches.match(url.pathname).then((hit) => hit ?? fetch(req)));
		return;
	}

	// the marshal page: always the live one when there is signal, the last copy when there is not
	if (req.mode === 'navigate' && url.pathname.startsWith('/m/')) {
		event.respondWith(
			(async () => {
				const cache = await caches.open(CACHE);
				try {
					const res = await fetch(req);
					if (res.ok) await cache.put(url.pathname, res.clone()); // without ?k=: the key never lands in the cache key
					return res;
				} catch {
					return (await cache.match(url.pathname)) ?? Response.error();
				}
			})()
		);
	}
});
