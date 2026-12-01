-- a "board" logo replaces the app logo next to the event name at the top of the live board (Admin > Sponsors & organizers)
alter table event_sponsors drop constraint if exists event_sponsors_kind;
alter table event_sponsors add constraint event_sponsors_kind check (kind in ('board', 'organizer', 'partner', 'timing', 'sponsor'));
