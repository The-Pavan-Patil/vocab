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
-- a new word gets no time per field, which the website would download with every word; its change time is still set
\set N '''10000000-0000-4000-8000-00000000000b'''
insert into vocab (id, kanji, tips, created_at, changed_at) values (:N,'空','a','2026-12-01T00:00:00Z','2000-01-01T00:00:00Z');
select pg_temp.ok('new word: no field times', (select field_edits from vocab where id=:N), '{}'::jsonb);
select pg_temp.ok('new word: change time set', (select changed_at > now() - interval '1 minute' from vocab where id=:N), true);
-- so a field nobody has changed counts from when the word was made
select pg_temp.ok('an edit older than the word is replaced', sync_edit_word(:N, '2026-11-30T00:00:00Z', '{"tips":{"from":"b","to":"older"}}')->'replaced', '["tips"]'::jsonb);
select pg_temp.ok('a newer one is applied', sync_edit_word(:N, '2026-12-02T00:00:00Z', '{"tips":{"from":"b","to":"newer"}}')->'replaced', '[]'::jsonb);
select pg_temp.ok('and saved', (select tips from vocab where id=:N), 'newer');
-- a card's change time moves with the card: the sync call finds changed cards by it
select changed_at as card_before from kanji_cards where id=:K \gset
update kanji_cards set reading='みず' where id=:K;
select pg_temp.ok('card: changed_at moved', (select changed_at > :'card_before'::timestamptz from kanji_cards where id=:K), true);
-- a write that changes nothing moves no time
select changed_at as word_before from vocab where id=:D1 \gset
update vocab set tips=tips where id=:D1;
select pg_temp.ok('nothing changed: changed_at kept', (select changed_at from vocab where id=:D1), :'word_before'::timestamptz);
-- both cards above have a review now, so a grade that expected none is refused
create or replace function pg_temp.error_of(q text) returns text language plpgsql as $$ begin execute q; return 'none'; exception when others then return sqlstate; end $$;
select pg_temp.ok('word card reviewed elsewhere', pg_temp.error_of($q$select * from commit_vocab_review('10000000-0000-4000-8000-000000000009', 'kanji', null, true, 2.5, 1, 1, 0, 'review', now(), now(), 'right', 0, 1, 2.5, 0, now(), '30000000-0000-4000-8000-000000000003')$q$), 'PT409');
select pg_temp.ok('kanji card reviewed elsewhere', pg_temp.error_of($q$select * from commit_kanji_card_review('20000000-0000-4000-8000-000000000001', null, true, 2.5, 1, 1, 0, 'review', now(), now(), 'right', 0, 1, 2.5, 0, now(), '30000000-0000-4000-8000-000000000004')$q$), 'PT409');
-- kanji choices were made for the new text, so they are replaced when the rename is
\set M '''10000000-0000-4000-8000-00000000000c'''
insert into vocab (id, kanji) values (:M,'月');
update vocab set kanji='日' where id=:M;
select pg_temp.ok('kanji choices follow a replaced rename', sync_edit_word(:M, now()-interval '1 day', '{"kanji":{"from":"月","to":"星"},"kanji_selection":{"from":null,"to":["星"]}}')->'replaced', '["kanji","kanji_selection"]'::jsonb);
-- a review moves changed_at, not field_edits
select field_edits::text as fe, changed_at as ch from vocab where id=:C \gset
update vocab set reps=1, last_reviewed_at=now() where id=:C;
select pg_temp.ok('review: edits untouched', (select field_edits::text from vocab where id=:C), :'fe'); select pg_temp.ok('review: changed_at moved', (select changed_at > :'ch'::timestamptz from vocab where id=:C), true);
delete from vocab where id=:C; select pg_temp.ok('delete is listed', (select count(*)::int from deleted_words where word_id=:C),1);
select pg_temp.ok('re-sent add of a deleted word', sync_add_word(:C, now(),'{"kanji":"犬"}')->>'status','gone'); select pg_temp.ok('edit of a deleted word', sync_edit_word(:C, now(),'{}')->>'status','gone');
-- text typed after an add keeps the time it was typed, also when the add merges into a word already there
\set P '''10000000-0000-4000-8000-00000000000d'''
\set Q '''10000000-0000-4000-8000-00000000000e'''
insert into vocab (id, kanji) values (:P,'紙');
select sync_add_word(:Q, '2026-12-20T10:00:00Z','{"kanji":"紙","romaji":"kami","tips":"typed later","edit_times":{"tips":["2026-12-20T12:00:00Z"]}}') \gset p_
select pg_temp.ok('the typed field has the time it was typed', (select (field_edits->>'tips')::timestamptz from vocab where id=:P), '2026-12-20T12:00:00Z'::timestamptz);
select pg_temp.ok('a field of the add itself has the add''s time', (select (field_edits->>'romaji')::timestamptz from vocab where id=:P), '2026-12-20T10:00:00Z'::timestamptz);
select pg_temp.ok('so an edit made in between is replaced', sync_edit_word(:P, '2026-12-20T11:00:00Z','{"tips":{"from":null,"to":"in between"}}')->'replaced','["tips"]'::jsonb);
select pg_temp.ok('sent again with more typed since, it is still this add''s own text', sync_add_word(:Q, '2026-12-20T10:00:00Z','{"kanji":"紙","tips":"typed last","edit_times":{"tips":["2026-12-20T12:00:00Z","2026-12-20T13:00:00Z"]}}')->'replaced','[]'::jsonb);
select pg_temp.ok('and the newest text lands, with its time', (select tips||' '||((field_edits->>'tips')::timestamptz = '2026-12-20T13:00:00Z') from vocab where id=:P), 'typed last true');
-- a new word gets no time per field, also when the phone says when its text was typed
\set R '''10000000-0000-4000-8000-00000000000f'''
select sync_add_word(:R, '2026-12-20T10:00:00Z','{"kanji":"石","tips":"typed later","edit_times":{"tips":["2026-12-20T12:00:00Z"]}}') \gset r_
select pg_temp.ok('a new word with typed text: saved, without field times', (select tips||' '||field_edits::text from vocab where id=:R), 'typed later {}');
-- those times stay with their add: another write in the same transaction keeps its own
\set T '''10000000-0000-4000-8000-000000000010'''
insert into vocab (id, kanji) values (:T,'花');
begin;
select sync_add_word(:Q, '2026-12-20T10:00:00Z','{"kanji":"紙","tips":"typed last","edit_times":{"tips":["2026-12-20T12:00:00Z"]}}') \gset s_
select sync_edit_word(:T, '2026-12-24T10:00:00Z','{"tips":{"from":null,"to":"x"}}') \gset t_
commit;
select pg_temp.ok('another word''s edit after that add has its own time', (select (field_edits->>'tips')::timestamptz from vocab where id=:T), '2026-12-24T10:00:00Z'::timestamptz);
-- kanji choices belong to a name. The phone renames offline; the website has since saved another field, and with its form the choices for the old name
\set U '''10000000-0000-4000-8000-000000000011'''
insert into vocab (id, kanji) values (:U,'食べ物');
update vocab set english='food', kanji_selection='["食"]' where id=:U;
select pg_temp.ok('rename after the website saved choices', sync_edit_word(:U, now()-interval '1 day', '{"kanji":{"from":"食べ物","to":"飲み物"}}')->'replaced', '[]'::jsonb);
select pg_temp.ok('none fits the new name: all its kanji again', (select kanji||' '||coalesce(kanji_selection::text,'all')||' '||english from vocab where id=:U), '飲み物 all food');
-- the other way round: the website renames, then the phone's choices for the old name arrive
\set V '''10000000-0000-4000-8000-000000000012'''
insert into vocab (id, kanji) values (:V,'夕食');
update vocab set kanji='夕飯', kanji_selection='["飯"]' where id=:V;
select pg_temp.ok('choices for another name are replaced', sync_edit_word(:V, now()+interval '1 second', '{"kanji_selection":{"from":null,"to":["食"]}}')->'replaced', '["kanji_selection"]'::jsonb);
select pg_temp.ok('the word keeps its own choices', (select kanji_selection::text from vocab where id=:V), '["飯"]');
select pg_temp.ok('choices that partly fit', sync_edit_word(:V, now()+interval '2 seconds', '{"kanji_selection":{"from":["飯"],"to":["夕","食"]}}')->'replaced', '[]'::jsonb);
select pg_temp.ok('are cut to the name', (select kanji_selection::text from vocab where id=:V), '["夕"]');
-- choices that come with a rename are for the new name: later ones saved for the old name don't stand against them
\set Y '''10000000-0000-4000-8000-000000000015'''
insert into vocab (id, kanji) values (:Y,'食品');
update vocab set kanji_selection='["食"]' where id=:Y;
select pg_temp.ok('a rename with its own choices', sync_edit_word(:Y, now()-interval '1 day', '{"kanji":{"from":"食品","to":"飲料"},"kanji_selection":{"from":null,"to":["料"]}}')->'replaced', '[]'::jsonb);
select pg_temp.ok('has them', (select kanji||' '||kanji_selection::text from vocab where id=:Y), '飲料 ["料"]');
-- a rename keeps the chosen kanji it still has, and "none chosen" stays none
\set W '''10000000-0000-4000-8000-000000000013'''
\set X '''10000000-0000-4000-8000-000000000014'''
insert into vocab (id, kanji, kanji_selection) values (:W,'食事','["食","事"]'), (:X,'読書','[]');
select sync_edit_word(:W, now(), '{"kanji":{"from":"食事","to":"食堂"}}') \gset w_
select sync_edit_word(:X, now(), '{"kanji":{"from":"読書","to":"読本"}}') \gset x2_
select pg_temp.ok('a rename keeps what still fits', (select kanji_selection::text from vocab where id=:W), '["食"]');
select pg_temp.ok('none chosen stays none', (select kanji_selection::text from vocab where id=:X), '[]');
set request.jwt.claim.sub = '00000000-0000-4000-8000-000000000002'; select pg_temp.ok('other user sees nothing', (select count(*)::int from vocab)+(select count(*)::int from deleted_words),0); select pg_temp.ok('other user cannot edit', sync_edit_word(:A, now(),'{"tips":{"from":null,"to":"x"}}')->>'status','gone');
reset role; delete from auth.users where id='00000000-0000-4000-8000-000000000001'; select pg_temp.ok('account deletion works and leaves nothing', (select count(*)::int from public.vocab)+(select count(*)::int from public.deleted_words),0);
