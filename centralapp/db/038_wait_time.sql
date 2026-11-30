-- a wait time per runner or team (held at a station, e.g. a closed crossing), set on the Progress page; taken off the total time
alter table participants add column if not exists wait_ms bigint not null default 0;
alter table participants add column if not exists wait_note text not null default '';
