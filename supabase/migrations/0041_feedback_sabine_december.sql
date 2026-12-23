-- Feedback Sabine, december (13 punten): only adds columns and widens lists; nothing is removed.

-- (2) A lead can become a student, like it can become a couple.
alter table public.pipeline_leads add column if not exists student_user_id uuid references public.users (id) on delete set null;
alter table public.pipeline_activity drop constraint if exists pipeline_activity_kind_check;
alter table public.pipeline_activity add constraint pipeline_activity_kind_check
  check (kind in ('created', 'stage', 'note', 'couple', 'student'));

create or replace function public.pipeline_leads_log()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    insert into public.pipeline_activity (lead_id, kind, to_stage, body) values (new.id, 'created', new.stage, 'Lead aangemaakt');
  elsif new.stage is distinct from old.stage then
    insert into public.pipeline_activity (lead_id, kind, from_stage, to_stage) values (new.id, 'stage', old.stage, new.stage);
  end if;
  if tg_op = 'UPDATE' and new.couple_id is not null and old.couple_id is distinct from new.couple_id then
    insert into public.pipeline_activity (lead_id, kind, body) values (new.id, 'couple', 'Bruidspaar aangemaakt in Your Wedding Space');
  end if;
  if tg_op = 'UPDATE' and new.student_user_id is not null and old.student_user_id is distinct from new.student_user_id then
    insert into public.pipeline_activity (lead_id, kind, body) values (new.id, 'student', 'Cursistenomgeving gekoppeld in de Academy');
  end if;
  return null;
end;
$$;

-- (5) Source Breedenborg.
alter table public.pipeline_leads drop constraint if exists pipeline_leads_source_check;
alter table public.pipeline_leads add constraint pipeline_leads_source_check
  check (source in ('website', 'instagram', 'meta_ads', 'aanbeveling', 'beurs', 'breedenborg', 'mail', 'handmatig', 'overig'));

-- (6) Day and evening guests apart. The one number there was goes to the day guests; the old column stays as it was.
do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'pipeline_leads' and column_name = 'guests_day') then
    alter table public.pipeline_leads add column guests_day integer check (guests_day between 0 and 5000);
    alter table public.pipeline_leads add column guests_evening integer check (guests_evening between 0 and 5000);
    update public.pipeline_leads set guests_day = guests where guests is not null;
  end if;
end $$;

-- (8) People a guest signed off besides themselves (they are rows in the guest list too).
alter table wedding_space.rsvp_responses add column if not exists absent_count integer not null default 0;
-- Which guests were signed off by someone else: they never decide which invitation a response belongs to.
alter table wedding_space.guests add column if not exists signed_off boolean not null default false;

-- (9) A time after midnight that belongs to the wedding day.
alter table wedding_space.runsheet_rows add column if not exists next_day boolean not null default false;

-- (10) The couple itself in "Wie eet er mee": partner 1 and 2.
alter table wedding_space.meal_rows add column if not exists partner smallint check (partner in (1, 2));
create unique index if not exists meal_rows_partner_idx on wedding_space.meal_rows (couple_id, partner) where partner is not null;

-- (11) The heads of a long table: both, only left or only right (head_seats says whether there are any).
alter table wedding_space.seating_tables add column if not exists head_side text not null default 'both';
alter table wedding_space.seating_tables drop constraint if exists seating_tables_head_side_check;
alter table wedding_space.seating_tables add constraint seating_tables_head_side_check check (head_side in ('both', 'left', 'right'));

-- (12) A loose chair: a "table" of one seat without a table top.
alter table wedding_space.seating_tables drop constraint if exists seating_tables_shape_check;
alter table wedding_space.seating_tables add constraint seating_tables_shape_check check (shape in ('round', 'square', 'long', 'chair'));
