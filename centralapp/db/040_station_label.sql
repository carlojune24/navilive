-- a name shown on the boards beside the station's own name, e.g. Finish (Wall ball); the name itself must stay what the station app sends
alter table stations add column if not exists label text not null default '';
