-- "Start has IN and OUT": START is the IN (the gun), OUT releases the wave to station 1. Off = START goes straight to station 1.
alter table events add column if not exists start_in_out boolean not null default false;
alter table batches add column if not exists out_ms bigint;
alter table categories add column if not exists out_ms bigint;
