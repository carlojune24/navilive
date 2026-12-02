-- waves made by a schedule import: the same wave number in every category is one wave, started together
alter table batches add column if not exists shared boolean not null default false;
