-- Delete an account (DEL-4). Words, kanji cards, reviews and the list of deleted
-- words all reference auth.users with "on delete cascade", so they go with it.
-- Safe to re-run.

-- The delete runs on from words to kanji cards to reviews, and Postgres finds each
-- one's rows by the foreign key. Without these two it reads everybody's cards or
-- reviews for each row, until the database cancels the delete.
create index if not exists kanji_cards_vocab_idx on public.kanji_cards (vocab_id);
create index if not exists reviews_kanji_card_idx on public.reviews (kanji_card_id);

-- security definer: a signed-in person has no access to auth.users. It can only
-- ever delete the caller's own row.
create or replace function public.delete_own_account() returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  delete from auth.users where id = auth.uid();
end $$;

-- Only signed-in people may run it. "public" and "anon" both have to be named.
revoke all on function public.delete_own_account() from public, anon;
grant execute on function public.delete_own_account() to authenticated;
