do $$ begin if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if; if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if; end $$;
create schema auth; create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
grant usage on schema auth, public to authenticated; insert into auth.users values ('00000000-0000-4000-8000-000000000001','a@example.com'),('00000000-0000-4000-8000-000000000002','b@example.com');
-- No default access to new tables here: since 30 October 2026 Supabase gives none either. grants.sql covers the older tables.
