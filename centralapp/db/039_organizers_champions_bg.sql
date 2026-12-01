-- Sponsors & organizers: each logo is an organizer, a partner, the timing provider or a sponsor. Sponsors stay in the live
-- board's footer; organizers, partners and timing are shown on the full-screen Champions podium.
alter table event_sponsors add column if not exists kind text not null default 'sponsor';
alter table event_sponsors drop constraint if exists event_sponsors_kind;
alter table event_sponsors add constraint event_sponsors_kind check (kind in ('board', 'organizer', 'partner', 'timing', 'sponsor')); -- 'board': see 042 (every db/*.sql re-runs on each deploy, so this must allow it too)

-- the background picture of the full-screen Champions podium (one per event; none = the moving dark red backdrop)
create table if not exists event_champions_bg(
  event_id int primary key references events on delete cascade,
  mime text not null,
  data bytea not null,
  updated_at timestamptz not null default now());
