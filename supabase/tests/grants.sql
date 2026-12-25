-- Access to the tables made before 0014, as the live project has had from the start.
-- Run after 0013 and before 0014: in the local test, and on a new Supabase project.
grant select, insert, update, delete on public.vocab, public.kanji_cards, public.kanji, public.reviews to authenticated;
