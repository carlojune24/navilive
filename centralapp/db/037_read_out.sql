-- A marshal OUT tap: the runner checked out of a station. IN is the ordinary read; timing ignores OUT reads.
alter table reads add column if not exists is_out boolean not null default false;
