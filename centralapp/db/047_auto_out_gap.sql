-- Auto OUT gap (Admin > Starts): a checkpoint with an IN and no OUT is closed this many seconds before the runner's next arrival.
alter table events add column if not exists auto_out_gap_s integer not null default 1;
