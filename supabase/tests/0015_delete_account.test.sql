\set ON_ERROR_STOP on
create or replace function pg_temp.ok(what text, got anyelement, want anyelement) returns text language plpgsql as $$ begin if got is distinct from want then raise exception 'FAIL %: got %, want %', what, got, want; end if; return 'ok  '||what; end $$;
create or replace function pg_temp.error_of(q text) returns text language plpgsql as $$ begin execute q; return 'none'; exception when others then return sqlstate; end $$;
\set A 00000000-0000-4000-8000-00000000000a
\set B 00000000-0000-4000-8000-00000000000b
insert into auth.users values (:'A', 'leaving@example.com'), (:'B', 'staying@example.com');
-- B has one word. A has a word with a kanji card and a review, and a deleted word.
set role authenticated; set request.jwt.claim.sub = :'B';
insert into vocab (id, kanji) values ('50000000-0000-4000-8000-00000000000b', '山');
set request.jwt.claim.sub = :'A';
insert into vocab (id, kanji) values ('50000000-0000-4000-8000-000000000001', '川'), ('50000000-0000-4000-8000-000000000002', '海');
delete from vocab where id = '50000000-0000-4000-8000-000000000002';
insert into kanji_cards (id, character, word, vocab_id) values ('60000000-0000-4000-8000-000000000001', '川', '川', '50000000-0000-4000-8000-000000000001');
insert into reviews (kanji_card_id, grade, mode) values ('60000000-0000-4000-8000-000000000001', 'right', 'kanji_char');
reset role;
select pg_temp.ok('before: A has a sign-in, a word, a card, a review and a deleted word',
  concat_ws(' ', (select count(*) from auth.users where id = :'A'), (select count(*) from public.vocab where user_id = :'A'), (select count(*) from public.kanji_cards where user_id = :'A'), (select count(*) from public.reviews where user_id = :'A'), (select count(*) from public.deleted_words where user_id = :'A')),
  '1 1 1 1 1');

set role authenticated; set request.jwt.claim.sub = :'A';
select delete_own_account();
reset role;
select pg_temp.ok('caller is gone, with words, cards, reviews and deleted list',
  (select count(*) from auth.users where id = :'A') + (select count(*) from public.vocab where user_id = :'A') + (select count(*) from public.kanji_cards where user_id = :'A') + (select count(*) from public.reviews where user_id = :'A') + (select count(*) from public.deleted_words where user_id = :'A'),
  0::bigint);
select pg_temp.ok('the other account is untouched', (select count(*)::int from public.vocab where user_id = :'B'), 1);

set role authenticated; set request.jwt.claim.sub = '';
select pg_temp.ok('no caller is an error', pg_temp.error_of('select public.delete_own_account()'), '28000');
reset role;
select pg_temp.ok('and nothing is deleted', (select count(*)::int from auth.users where id = :'B'), 1);
select pg_temp.ok('only signed-in people may run it', has_function_privilege('authenticated', 'public.delete_own_account()', 'execute') and not has_function_privilege('anon', 'public.delete_own_account()', 'execute'), true);

-- Deleting an account must read only that account's rows, or it slows down as other accounts grow until it
-- is cancelled. So every foreign key the delete runs through needs a full index that starts with its column.
create temp view account_keys as
with recursive chain(t) as (
  select 'auth.users'::regclass::oid
  union
  select c.conrelid from pg_constraint c join chain on c.confrelid = chain.t where c.contype = 'f'
)
select c.conrelid::regclass || '.' || a.attname as name,
  exists (select 1 from pg_index i where i.indrelid = c.conrelid and i.indkey[0] = c.conkey[1] and i.indpred is null and i.indisvalid) as indexed
from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
where c.contype = 'f' and c.confrelid in (select t from chain);
select pg_temp.ok('the delete runs through at least the seven keys known here', count(*) >= 7, true) from account_keys;
select pg_temp.ok('each of them has an index', coalesce(string_agg(name, ', ' order by name) filter (where not indexed), ''), '') from account_keys;
