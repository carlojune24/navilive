-- when an admin voided a read (Remove wait, a time replaced, a read voided on the Reads page), for the Runner report
alter table reads add column if not exists voided_at timestamptz;
