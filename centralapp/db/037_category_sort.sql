-- display order of categories on every board and admin list; ties fall back to the name
alter table categories add column if not exists sort int not null default 0;
