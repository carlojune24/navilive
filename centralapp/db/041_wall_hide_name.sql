-- finish wall display: show only the time, no team or runner name
alter table events add column if not exists wall_hide_name boolean not null default false;
