\set ON_ERROR_STOP on
set role authenticated; set request.jwt.claim.sub = '00000000-0000-4000-8000-000000000001';
create or replace function pg_temp.ok(what text, got anyelement, want anyelement) returns text language plpgsql as $$ begin if got is distinct from want then raise exception 'FAIL %: got %, want %', what, got, want; end if; return 'ok  '||what; end $$;
\set A '''10000000-0000-4000-8000-000000000001'''
\set B '''10000000-0000-4000-8000-000000000002'''
\set C '''10000000-0000-4000-8000-000000000003'''
select pg_temp.ok('add', sync_add_word(:A, now()-interval '9 days', '{"kanji":"食べる","tips":"old tip","english":"eat"}')->>'status','done');
select pg_temp.ok('add twice', (sync_add_word(:A, now(), '{"kanji":"食べる"}')->>'wordId'), :A);
-- website: meaning on Tuesday; then phone's Monday tip arrives
update vocab set english='to eat' where id=:A;
select pg_temp.ok('tip from before the meaning still lands', sync_edit_word(:A, now()-interval '1 day','{"tips":{"from":"old tip","to":"new tip"}}')->'replaced','[]'::jsonb);
select pg_temp.ok('both kept', (select tips||'/'||english from vocab where id=:A),'new tip/to eat');
select pg_temp.ok('older edit of same field is replaced', sync_edit_word(:A, now()-interval '2 days','{"english":{"from":"eat","to":"eating"}}')->'replaced','["english"]'::jsonb);
select pg_temp.ok('later edit of same field wins', sync_edit_word(:A, now()+interval '1 second','{"english":{"from":"eat","to":"eat (food)"}}')->'replaced','[]'::jsonb);
select pg_temp.ok('value', (select english from vocab where id=:A),'eat (food)');
select changed_at as before from vocab where id=:A \gset
select sync_edit_word(:A, now(),'{"english":{"from":"eat","to":"eat (food)"}}') \gset r_
select pg_temp.ok('resend is a no-op', (select changed_at from vocab where id=:A), :'before'::timestamptz);
-- same word added elsewhere
select pg_temp.ok('merge returns the account id', sync_add_word(:B, now(),'{"kanji":"食べる","romaji":"taberu","tips":"phone tip","study_as_kanji":true,"kanji_selection":["食"]}')->>'wordId', :A);
select pg_temp.ok('merge fills empties, keeps tip, turns kanji on', (select romaji||'/'||tips||'/'||study_as_kanji||'/'||kanji_selection::text from vocab where id=:A),'taberu/new tip/true/["食"]');
select pg_temp.ok('one word', (select count(*)::int from vocab),1);
select pg_temp.ok('merge names the text it dropped', sync_add_word(:B, now(),'{"kanji":"食べる","romaji":"taberu","tips":"phone tip"}')->'replaced','["tips"]'::jsonb);
select pg_temp.ok('nothing dropped when the text is the same', sync_add_word(:B, now(),'{"kanji":"食べる","tips":"new tip","english":" "}')->'replaced','[]'::jsonb);
select sync_add_word(:C, now(),'{"kanji":"犬"}') \gset x_
select pg_temp.ok('a full-width space is not another word', sync_add_word(:B, now(),'{"kanji":"犬　"}')->>'wordId', :C);
select pg_temp.ok('nor in a rename', sync_edit_word(:C, now(),'{"kanji":{"from":"犬","to":"食べる　"}}')->>'reason','duplicate');
select pg_temp.ok('rename into another word refused', sync_edit_word(:C, now(),'{"kanji":{"from":"犬","to":"食べる"}}')->>'reason','duplicate');
-- blank text is no text, so it never stands in the way of real text (SYNC-8)
\set E '''10000000-0000-4000-8000-000000000005'''
\set F '''10000000-0000-4000-8000-000000000006'''
select sync_add_word(:E, now(),'{"kanji":"猫","romaji":"","english":" ","tips":"","sentence":"　"}') \gset b_
select pg_temp.ok('blank text is saved as nothing', (select num_nulls(romaji,english,tips,sentence) from vocab where id=:E),4);
select pg_temp.ok('real text fills it and is not reported', sync_add_word(:F, now(),'{"kanji":"猫","romaji":" neko ","english":"cat","tips":"whiskers"}')->'replaced','[]'::jsonb);
select pg_temp.ok('and is trimmed', (select concat_ws('/',romaji,english,tips) from vocab where id=:E),'neko/cat/whiskers');
select pg_temp.ok('clearing a field is an edit', sync_edit_word(:E, now(),'{"tips":{"from":"whiskers","to":" "}}')->'replaced','[]'::jsonb);
select pg_temp.ok('and leaves nothing, not a blank', (select tips is null from vocab where id=:E),true);
-- the answer to an "add" was lost and the person typed on: their newer text wins over their older one, never over the website's
\set G '''10000000-0000-4000-8000-000000000007'''
\set H '''10000000-0000-4000-8000-000000000008'''
insert into vocab (id, kanji) values (:G,'本');
select sync_add_word(:H, '2026-12-20T10:00:00Z','{"kanji":"本","tips":"x","english":"book"}') \gset g_
select pg_temp.ok('resend with newer text', sync_add_word(:H, '2026-12-20T10:00:00Z','{"kanji":"本","tips":"y","english":null}')->'replaced','[]'::jsonb);
select pg_temp.ok('newer text and a cleared field both land', (select tips||'/'||coalesce(english,'none') from vocab where id=:G),'y/none');
update vocab set tips='web' where id=:G;
select pg_temp.ok('text typed on the website stays', sync_add_word(:H, '2026-12-20T10:00:00Z','{"kanji":"本","tips":"y"}')->'replaced','["tips"]'::jsonb);
delete from vocab where id in (:E,:G);
-- access: signed-in people may read the list of deleted words and nothing more; strangers may not call the functions
select pg_temp.ok('read only', has_table_privilege('authenticated','public.deleted_words','select')::text||has_table_privilege('authenticated','public.deleted_words','insert,update,delete')::text,'truefalse');
select pg_temp.ok('anon', has_function_privilege('anon','public.sync_add_word(uuid, timestamptz, jsonb)','execute') or has_function_privilege('anon','public.sync_edit_word(uuid, timestamptz, jsonb)','execute') or has_table_privilege('anon','public.deleted_words','select'),false);
-- Two copies of a word already in the account: editing a tip works, on either copy.
\set D1 '''10000000-0000-4000-8000-000000000009'''
\set D2 '''10000000-0000-4000-8000-00000000000a'''
insert into vocab (id, kanji) values (:D1,'水'), (:D2,'水');
select pg_temp.ok('tip on a duplicate', sync_edit_word(:D1, now(), '{"tips":{"from":null,"to":"x"}}')->>'status', 'done');
select pg_temp.ok('tip on the other copy', sync_edit_word(:D2, now(), '{"tips":{"from":null,"to":"x"}}')->>'status', 'done');
select pg_temp.ok('each copy has its tip', (select count(*)::int from vocab where id in (:D1,:D2) and tips='x'), 2);
-- A grade counts although kanji study was turned off meanwhile.
\set K '''20000000-0000-4000-8000-000000000001'''
insert into kanji_cards (id, character, word, vocab_id, active) values (:K,'水','水',:D1,false);
select pg_temp.ok('word card, study off', (select count(*)::int from commit_vocab_review(:D1, 'kanji', null, true, 2.5, 1, 1, 0, 'review', now()+interval '1 day', now(), 'right', 0, 1, 2.5, 0, now(), '30000000-0000-4000-8000-000000000001')), 1);
select pg_temp.ok('kanji card, inactive', (select count(*)::int from commit_kanji_card_review(:K, null, true, 2.5, 1, 1, 0, 'review', now()+interval '1 day', now(), 'right', 0, 1, 2.5, 0, now(), '30000000-0000-4000-8000-000000000002')), 1);
-- a review moves changed_at, not field_edits
select field_edits::text as fe, changed_at as ch from vocab where id=:C \gset
update vocab set reps=1, last_reviewed_at=now() where id=:C;
select pg_temp.ok('review: edits untouched', (select field_edits::text from vocab where id=:C), :'fe'); select pg_temp.ok('review: changed_at moved', (select changed_at > :'ch'::timestamptz from vocab where id=:C), true);
delete from vocab where id=:C; select pg_temp.ok('delete is listed', (select count(*)::int from deleted_words where word_id=:C),1);
select pg_temp.ok('re-sent add of a deleted word', sync_add_word(:C, now(),'{"kanji":"犬"}')->>'status','gone'); select pg_temp.ok('edit of a deleted word', sync_edit_word(:C, now(),'{}')->>'status','gone');
set request.jwt.claim.sub = '00000000-0000-4000-8000-000000000002'; select pg_temp.ok('other user sees nothing', (select count(*)::int from vocab)+(select count(*)::int from deleted_words),0); select pg_temp.ok('other user cannot edit', sync_edit_word(:A, now(),'{"tips":{"from":null,"to":"x"}}')->>'status','gone');
reset role; delete from auth.users where id='00000000-0000-4000-8000-000000000001'; select pg_temp.ok('account deletion works and leaves nothing', (select count(*)::int from public.vocab)+(select count(*)::int from public.deleted_words),0);
