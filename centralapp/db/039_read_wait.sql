-- A marshal WAIT tap: the runner arrived but had to queue at the station. It is the arrival (the split); the IN tap
-- that follows ends the wait, and the time past the lock + grace (Settings → Marshal wait time) is taken off the total.
alter table reads add column if not exists is_wait boolean not null default false;
