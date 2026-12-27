#!/bin/bash
# Tries 0014 and 0015 on a throwaway Postgres: its own folder, a socket only, stopped and removed at the end.
# It never connects to Supabase or to any other Postgres on this machine.
#   bash supabase/tests/run.sh
set -euo pipefail
here=$(CDPATH= cd "$(dirname "$0")" && pwd); db=$(dirname "$here")   # with CDPATH set, cd prints the folder too
dir=$(mktemp -d); unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGPASSWORD PGSERVICE DATABASE_URL
trap 'pg_ctl -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
initdb -D "$dir/data" -U postgres -A trust -E UTF8 --locale=C >/dev/null
pg_ctl -D "$dir/data" -w -l "$dir/log" -o "-c listen_addresses='' -k '$dir'" start >/dev/null || { cat "$dir/log" >&2; exit 1; }
sql() { psql -h "$dir" -U postgres -d postgres -X -q -At -v ON_ERROR_STOP=1 "$@"; }
export PGOPTIONS='-c client_min_messages=warning'
sql -f "$here/stub.sql"
sql -f "$db/schema.sql"
for f in "$db"/00{02,03,04,05,06,07,08,09,10,11,12,13}_*.sql; do sql -f "$f"; done
sql -f "$here/grants.sql"
sql -f "$db/0014_sync.sql"
sql -f "$db/0014_sync.sql"   # twice: it must be safe to re-run
sql -f "$here/0014_sync.test.sql" | grep '^ok'
# Supabase lets strangers run a new function until told otherwise; 0015 has to say no.
sql -c "alter default privileges in schema public grant execute on functions to anon"
sql -f "$db/0015_delete_account.sql"
sql -f "$db/0015_delete_account.sql"   # twice: it must be safe to re-run
sql -f "$here/0015_delete_account.test.sql" | grep '^ok'
