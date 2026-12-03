-- "Finish has IN and OUT": the runner is finished at the Finish OUT, so the time at the finish counts. Off = finished at the Finish IN.
alter table events add column if not exists finish_in_out boolean not null default false;
