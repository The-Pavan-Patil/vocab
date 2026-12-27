-- Migration: what the sync call needs. Run AFTER 0013_rls_initplan.sql. Safe to re-run.
-- Also lets a grade count after kanji study was turned off for the word.
begin;
set local lock_timeout = '5s';

alter table public.vocab add column if not exists changed_at timestamptz not null default now(), add column if not exists field_edits jsonb not null default '{}'::jsonb;
alter table public.kanji_cards add column if not exists changed_at timestamptz not null default now();
create index if not exists vocab_changed_idx on public.vocab (user_id, changed_at, id);
create index if not exists kanji_cards_changed_idx on public.kanji_cards (user_id, changed_at, id);
create table if not exists public.deleted_words (user_id uuid not null references auth.users (id) on delete cascade, word_id uuid not null, deleted_at timestamptz not null default clock_timestamp(), primary key (user_id, word_id));
alter table public.deleted_words enable row level security;
drop policy if exists deleted_words_select_own on public.deleted_words;
create policy deleted_words_select_own on public.deleted_words for select using ((select auth.uid()) = user_id);
-- New tables in public get no access by themselves since 30 October 2026. Only the trigger below writes here.
revoke all on public.deleted_words from public, anon, authenticated;
grant select on public.deleted_words to authenticated;

-- The website trims a word; so do we, the Japanese full-width space included.
create or replace function public.trim_word(p text) returns text language sql immutable set search_path = public as $$ select btrim(p, E' \t\r\n\u3000') $$;
-- Text as the website saves it: trimmed, and a blank is nothing. Only the fields that are there.
create or replace function public.clean_fields(p jsonb) returns jsonb language sql immutable set search_path = public as $$
  select p || coalesce(jsonb_object_agg(key, nullif(trim_word(value), '')), '{}') from jsonb_each_text(p) where key in ('romaji','english','tips','sentence','category') $$;

create or replace function public.touch_vocab() returns trigger language plpgsql set search_path = public as $$
declare f text; n jsonb := to_jsonb(new); o jsonb; at timestamptz := coalesce(nullif(current_setting('app.edited_at', true), '')::timestamptz, clock_timestamp());
  -- For text an "add" took from a later edit: when each of those fields was typed, the last time last.
  typed jsonb := coalesce(nullif(current_setting('app.typed_at', true), '')::jsonb, '{}');
begin
  if tg_op = 'UPDATE' then o := to_jsonb(old);
    if n - 'changed_at' - 'field_edits' = o - 'changed_at' - 'field_edits' then new.changed_at := old.changed_at; new.field_edits := old.field_edits; return new; end if;
  end if;
  new.changed_at := clock_timestamp();
  -- A new word gets no time per field: the website downloads them with every word. sync_edit_word falls back to created_at.
  if tg_op = 'INSERT' then return new; end if;
  foreach f in array array['kanji','romaji','english','tips','sentence','category','study_as_kanji','kanji_selection'] loop
    if n->f is distinct from o->f then new.field_edits := new.field_edits || jsonb_build_object(f, coalesce((typed->f->>-1)::timestamptz, at)); end if;
  end loop; return new;
end $$;
drop trigger if exists vocab_touch on public.vocab;
create trigger vocab_touch before insert or update on public.vocab for each row execute function public.touch_vocab();
create or replace function public.touch_kanji_card() returns trigger language plpgsql set search_path = public as $$
begin new.changed_at := case when tg_op = 'UPDATE' and to_jsonb(new) - 'changed_at' = to_jsonb(old) - 'changed_at' then old.changed_at else clock_timestamp() end; return new; end $$;
drop trigger if exists kanji_cards_touch on public.kanji_cards;
create trigger kanji_cards_touch before insert or update on public.kanji_cards for each row execute function public.touch_kanji_card();
create or replace function public.note_deleted_word() returns trigger language plpgsql security definer set search_path = public as $$
begin if exists (select 1 from auth.users where id = old.user_id) then insert into deleted_words (user_id, word_id) values (old.user_id, old.id) on conflict do nothing; end if; return null; end $$;
drop trigger if exists vocab_note_deleted on public.vocab;
create trigger vocab_note_deleted after delete on public.vocab for each row execute function public.note_deleted_word();

create or replace function public.sync_add_word(p_id uuid, p_at timestamptz, p_fields jsonb) returns jsonb language plpgsql set search_path = public as $$
declare w public.vocab; v_kanji text := trim_word(p_fields->>'kanji'); f text; cur jsonb; fill jsonb := '{}'; v_replaced jsonb := '[]';
begin
  p_fields := clean_fields(p_fields);
  perform pg_advisory_xact_lock(hashtextextended('words:' || auth.uid()::text, 0));
  perform set_config('app.edited_at', p_at::text, true);
  perform set_config('app.typed_at', coalesce(p_fields->'edit_times', '{}')::text, true);
  if exists (select 1 from deleted_words where user_id = auth.uid() and word_id = p_id) then return jsonb_build_object('status','gone'); end if;
  if exists (select 1 from vocab where id = p_id and user_id = auth.uid()) then return jsonb_build_object('status','done','wordId',p_id,'replaced','[]'::jsonb); end if;
  select * into w from vocab where user_id = auth.uid() and kanji = v_kanji order by created_at, id limit 1 for update;
  if found then
    cur := to_jsonb(w);
    foreach f in array array['romaji','english','tips','sentence','category'] loop
      continue when not p_fields ? f or p_fields->>f is not distinct from cur->>f;
      -- Empty here, or filled by this same "add" before its answer was lost: the phone's text goes in.
      if nullif(cur->>f, '') is null or (w.field_edits->>f)::timestamptz = p_at
        or (w.field_edits->>f)::timestamptz in (select t::timestamptz from jsonb_array_elements_text(p_fields->'edit_times'->f) t) then fill := fill || jsonb_build_object(f, p_fields->f);
      -- Text typed on the phone that isn't kept, so the phone can say so (SYNC-14).
      elsif p_fields->>f is not null and f <> 'category' then v_replaced := v_replaced || to_jsonb(f); end if;
    end loop;
    update vocab t set romaji = r.romaji, english = r.english, tips = r.tips, sentence = r.sentence, category = r.category,
      study_as_kanji = t.study_as_kanji or coalesce((p_fields->>'study_as_kanji')::boolean, false), kanji_selection = coalesce(t.kanji_selection, (jsonb_populate_record(null::vocab, p_fields)).kanji_selection)
      from jsonb_populate_record(w, fill) r where t.id = w.id;
    return jsonb_build_object('status','done','wordId',w.id,'replaced',v_replaced);
  end if;
  insert into vocab (id, user_id, created_at, kanji, romaji, english, tips, sentence, category, study_as_kanji, kanji_selection)
  select p_id, auth.uid(), least(p_at, now()), v_kanji, r.romaji, r.english, r.tips, r.sentence, r.category, coalesce(r.study_as_kanji,false), r.kanji_selection from jsonb_populate_record(null::vocab, p_fields) r;
  return jsonb_build_object('status','done','wordId',p_id,'replaced','[]'::jsonb);
end $$;

create or replace function public.sync_edit_word(p_id uuid, p_at timestamptz, p_changes jsonb) returns jsonb language plpgsql set search_path = public as $$
declare w public.vocab; cur jsonb; f text; c jsonb; apply jsonb := '{}'; replaced text[] := '{}';
begin
  perform pg_advisory_xact_lock(hashtextextended('words:' || auth.uid()::text, 0));
  perform set_config('app.edited_at', p_at::text, true);
  perform set_config('app.typed_at', '', true);
  select * into w from vocab where id = p_id and user_id = auth.uid() for update;
  if not found then return jsonb_build_object('status','gone'); end if;
  cur := to_jsonb(w);
  for f, c in select key, value from jsonb_each(p_changes) order by (key <> 'kanji') loop
    if f = 'kanji' then c := jsonb_set(c, '{to}', to_jsonb(trim_word(c->>'to'))); end if;
    if f in ('romaji','english','tips','sentence','category') then c := jsonb_build_object('from', nullif(trim_word(c->>'from'), ''), 'to', nullif(trim_word(c->>'to'), '')); end if;
    continue when cur->f is not distinct from c->'to';
    if f = 'kanji_selection' and 'kanji' = any(replaced) then replaced := replaced || f;
    -- Choices that come with a rename are for the new name: nothing saved for the old one stands against them.
    elsif (f = 'kanji_selection' and apply ? 'kanji') or cur->f is not distinct from c->'from' or coalesce((w.field_edits->>f)::timestamptz, w.created_at) < p_at then apply := apply || jsonb_build_object(f, c->'to');
    else replaced := replaced || f; end if;
  end loop;
  if apply ? 'kanji' and exists (select 1 from vocab where user_id = auth.uid() and kanji = apply->>'kanji' and id <> p_id) then return jsonb_build_object('status','refused','reason','duplicate'); end if;
  -- Kanji choices belong to a name. Choices none of which are in the word were made for another name:
  -- they aren't taken, and the word keeps its own. Those a rename leaves behind go, as in the website's
  -- form, and a word left with none has all its kanji again. "None chosen" ([]) stays.
  if apply ? 'kanji' or apply ? 'kanji_selection' then
    if jsonb_typeof(apply->'kanji_selection') = 'array' and apply->'kanji_selection' <> '[]'
      and not exists (select 1 from jsonb_array_elements_text(apply->'kanji_selection') as chosen(ch) where strpos(coalesce(apply->>'kanji', w.kanji), chosen.ch) > 0) then
      apply := apply - 'kanji_selection'; replaced := replaced || 'kanji_selection'::text;
    end if;
    cur := cur || apply;
    if jsonb_typeof(cur->'kanji_selection') = 'array' and cur->'kanji_selection' <> '[]' then
      apply := apply || jsonb_build_object('kanji_selection', (select jsonb_agg(chosen.ch) from jsonb_array_elements_text(cur->'kanji_selection') as chosen(ch) where strpos(cur->>'kanji', chosen.ch) > 0));
    end if;
  end if;
  if apply <> '{}' then
    update vocab t set kanji=r.kanji, romaji=r.romaji, english=r.english, tips=r.tips, sentence=r.sentence, category=r.category, study_as_kanji=r.study_as_kanji, kanji_selection=r.kanji_selection from jsonb_populate_record(w, apply) r where t.id = p_id;
  end if;
  return jsonb_build_object('status','done','replaced',to_jsonb(replaced));
end $$;

revoke all on function public.sync_add_word(uuid, timestamptz, jsonb), public.sync_edit_word(uuid, timestamptz, jsonb) from public, anon;
grant execute on function public.sync_add_word(uuid, timestamptz, jsonb), public.sync_edit_word(uuid, timestamptz, jsonb), public.trim_word(text), public.clean_fields(jsonb) to authenticated;

-- A grade counts even if kanji study was turned off meanwhile (SYNC-9). The function is 0009's,
-- without its study_as_kanji check, and with PT409 for a card reviewed elsewhere.
create or replace function public.commit_vocab_review(
  p_vocab_id uuid,
  p_mode text,
  p_expected_last_reviewed_at timestamptz,
  p_apply_schedule boolean,
  p_ease real,
  p_interval_days real,
  p_reps integer,
  p_lapses integer,
  p_state text,
  p_due_at timestamptz,
  p_last_reviewed_at timestamptz,
  p_grade text,
  p_interval_before real,
  p_interval_after real,
  p_ease_after real,
  p_elapsed_days real,
  p_reviewed_at timestamptz,
  p_client_review_id uuid
)
returns setof public.vocab
language plpgsql
set search_path = public
as $$
declare
  card public.vocab%rowtype;
  prior_review public.reviews%rowtype;
  current_last_reviewed_at timestamptz;
begin
  if p_mode not in ('word', 'kanji') then
    raise exception 'Invalid review mode' using errcode = '22023';
  end if;
  if p_client_review_id is null then
    raise exception 'client review id is required' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(p_client_review_id::text, 0)
  );

  select * into prior_review
  from public.reviews
  where user_id = auth.uid() and client_review_id = p_client_review_id;

  if found then
    if prior_review.vocab_id is distinct from p_vocab_id
      or prior_review.mode is distinct from p_mode
      or prior_review.grade is distinct from p_grade then
      raise exception 'client review id was already used for another review'
        using errcode = '22023';
    end if;
    select * into card
    from public.vocab
    where id = p_vocab_id and user_id = auth.uid();
    if found then
      return next card;
    end if;
    return;
  end if;

  select * into card
  from public.vocab
  where id = p_vocab_id and user_id = auth.uid()
  for update;

  if not found then
    return;
  end if;
  current_last_reviewed_at := case
    when p_mode = 'kanji' then card.kanji_last_reviewed_at
    else card.last_reviewed_at
  end;
  if current_last_reviewed_at is distinct from p_expected_last_reviewed_at then
    -- PT409 (HTTP 409), not 40001: with 40001, two grades of one card at the same moment took too long.
    raise sqlstate 'PT409' using message = 'This card was reviewed elsewhere. Refresh and try again.';
  end if;

  if p_apply_schedule and p_mode = 'kanji' then
    update public.vocab
    set kanji_ease = p_ease,
        kanji_interval_days = p_interval_days,
        kanji_reps = p_reps,
        kanji_lapses = p_lapses,
        kanji_state = p_state,
        kanji_due_at = p_due_at,
        kanji_last_reviewed_at = p_last_reviewed_at
    where id = p_vocab_id
    returning * into card;
  elsif p_apply_schedule then
    update public.vocab
    set ease = p_ease,
        interval_days = p_interval_days,
        reps = p_reps,
        lapses = p_lapses,
        state = p_state,
        due_at = p_due_at,
        last_reviewed_at = p_last_reviewed_at
    where id = p_vocab_id
    returning * into card;
  end if;

  insert into public.reviews (
    vocab_id, user_id, grade, mode, reviewed_at,
    interval_before, interval_after, ease_after, elapsed_days,
    client_review_id
  ) values (
    p_vocab_id, auth.uid(), p_grade, p_mode, p_reviewed_at,
    p_interval_before, p_interval_after, p_ease_after, p_elapsed_days,
    p_client_review_id
  );

  return next card;
end;
$$;
revoke all on function public.commit_vocab_review(uuid, text, timestamptz, boolean, real, real, integer, integer, text, timestamptz, timestamptz, text, real, real, real, real, timestamptz, uuid) from public, anon;
grant execute on function public.commit_vocab_review(uuid, text, timestamptz, boolean, real, real, integer, integer, text, timestamptz, timestamptz, text, real, real, real, real, timestamptz, uuid) to authenticated;

-- The same for a kanji card that is no longer active. The function is 0012's, without "and active",
-- and with PT409 for a card reviewed elsewhere.
create or replace function public.commit_kanji_card_review(
  p_card_id uuid,
  p_expected_last_reviewed_at timestamptz,
  p_apply_schedule boolean,
  p_ease real,
  p_interval_days real,
  p_reps integer,
  p_lapses integer,
  p_state text,
  p_due_at timestamptz,
  p_last_reviewed_at timestamptz,
  p_grade text,
  p_interval_before real,
  p_interval_after real,
  p_ease_after real,
  p_elapsed_days real,
  p_reviewed_at timestamptz,
  p_client_review_id uuid,
  p_deck text default 'smart'
)
returns setof public.kanji_cards
language plpgsql
set search_path = public
as $$
declare
  card public.kanji_cards%rowtype;
  prior_review public.reviews%rowtype;
  review_mode text;
  current_last_reviewed_at timestamptz;
begin
  if p_deck not in ('smart', 'all') then
    raise exception 'Invalid kanji deck' using errcode = '22023';
  end if;
  if p_client_review_id is null then
    raise exception 'client review id is required' using errcode = '22023';
  end if;
  review_mode := case when p_deck = 'all' then 'kanji_all' else 'kanji_char' end;

  -- Serialize retries of the same command, including a retry that reaches the
  -- database while the first request is still finishing after a lost response.
  perform pg_advisory_xact_lock(
    hashtextextended(p_client_review_id::text, 0)
  );

  select * into prior_review
  from public.reviews
  where user_id = auth.uid() and client_review_id = p_client_review_id;

  if found then
    if prior_review.kanji_card_id is distinct from p_card_id
      or prior_review.mode is distinct from review_mode
      or prior_review.grade is distinct from p_grade then
      raise exception 'client review id was already used for another review'
        using errcode = '22023';
    end if;
    select * into card
    from public.kanji_cards
    where id = p_card_id and user_id = auth.uid();
    if found then
      return next card;
    end if;
    return;
  end if;

  select * into card
  from public.kanji_cards
  where id = p_card_id and user_id = auth.uid()
  for update;

  if not found then
    return;
  end if;
  current_last_reviewed_at := case
    when p_deck = 'all' then card.all_last_reviewed_at
    else card.last_reviewed_at
  end;
  if current_last_reviewed_at is distinct from p_expected_last_reviewed_at then
    -- PT409 (HTTP 409), not 40001: with 40001, two grades of one card at the same moment took too long.
    raise sqlstate 'PT409' using message = 'This card was reviewed elsewhere. Refresh and try again.';
  end if;

  if p_apply_schedule and p_deck = 'all' then
    update public.kanji_cards
    set all_ease = p_ease,
        all_interval_days = p_interval_days,
        all_reps = p_reps,
        all_lapses = p_lapses,
        all_state = p_state,
        all_due_at = p_due_at,
        all_last_reviewed_at = p_last_reviewed_at
    where id = p_card_id
    returning * into card;
  elsif p_apply_schedule then
    update public.kanji_cards
    set ease = p_ease,
        interval_days = p_interval_days,
        reps = p_reps,
        lapses = p_lapses,
        state = p_state,
        due_at = p_due_at,
        last_reviewed_at = p_last_reviewed_at
    where id = p_card_id
    returning * into card;
  end if;

  insert into public.reviews (
    kanji_card_id, user_id, grade, mode, reviewed_at,
    interval_before, interval_after, ease_after, elapsed_days,
    client_review_id
  ) values (
    p_card_id, auth.uid(), p_grade, review_mode, p_reviewed_at,
    p_interval_before, p_interval_after, p_ease_after, p_elapsed_days,
    p_client_review_id
  );

  return next card;
end;
$$;
revoke all on function public.commit_kanji_card_review(uuid, timestamptz, boolean, real, real, integer, integer, text, timestamptz, timestamptz, text, real, real, real, real, timestamptz, uuid, text) from public, anon;
grant execute on function public.commit_kanji_card_review(uuid, timestamptz, boolean, real, real, integer, integer, text, timestamptz, timestamptz, text, real, real, real, real, timestamptz, uuid, text) to authenticated;
commit;
