-- ============================================================================
-- Stage 0: проверка после применения SQL-пакета S1 (read-only, 2026-11-30)
--
-- Запускать после применения supabase/migrations/20261130000000_stage0_sql_fixes.sql
-- через Supabase SQL Editor. Все запросы только читают; при нежелательном
-- результате — что-то в пакете не применилось (или применялось не тот блок).
-- ============================================================================

-- 1. Политики на affected-таблицах после правок.
select schemaname, tablename, policyname, cmd, roles::text, qual, with_check
from pg_policies
where (schemaname = 'public' and tablename in ('matches', 'profiles', 'reports', 'support_messages'))
   or (schemaname = 'storage' and tablename = 'objects')
order by schemaname, tablename, cmd, policyname;

-- 2. Триггеры на profiles/matches.
select tgrelid::regclass::text as tbl, tgname, tgenabled
from pg_trigger
where not tgisinternal
  and tgrelid in ('public.profiles'::regclass, 'public.matches'::regclass)
order by tgrelid::regclass::text, tgname;

-- 3. Функции: новые версии и ключевые части определений.
select p.proname, pg_get_functiondef(p.oid) as def
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('nearby_profiles', 'check_profile_age', 'enforce_match_transition',
                    'protect_profile_service_fields')
order by p.proname;

select p.proname, pg_get_functiondef(p.oid) as def
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'private'
  and p.proname in ('is_admin', 'is_admin_user')
order by p.proname;

-- 4. Гранты: anon должен иметь 0 табличных грантов в public; authenticated —
--    не должен DELETE/TRUNCATE на profiles и не должен UPDATE на is_admin/id.
select table_schema, table_name, privilege_type
from information_schema.role_table_grants
where grantee in ('anon', 'authenticated') and table_schema = 'public'
order by grantee, table_name, privilege_type;

select
  has_table_privilege('authenticated', 'public.profiles', 'DELETE') as auth_can_delete_profiles,
  has_table_privilege('authenticated', 'public.profiles', 'TRUNCATE') as auth_can_truncate_profiles,
  has_column_privilege('authenticated', 'public.profiles', 'is_admin', 'UPDATE') as auth_can_update_is_admin,
  has_column_privilege('authenticated', 'public.profiles', 'id', 'UPDATE') as auth_can_update_id,
  has_function_privilege('authenticated', 'private.is_admin_user(uuid)', 'EXECUTE') as auth_can_exec_is_admin_user,
  has_function_privilege('anon', 'private.is_admin_user(uuid)', 'EXECUTE') as anon_can_exec_is_admin_user;

-- 5. Наличие/отсутствие полиси и индексов.
select indexname, indexdef from pg_indexes
where schemaname = 'public' and tablename = 'matches' order by indexname;

select policyname, cmd, roles::text
from pg_policies
where schemaname = 'storage' and tablename = 'objects';

-- 6. Дубли пар и состояния анкет после исправлений (данные).
select
  count(*) as dup_pairs
from (
  select least(user_a, user_b) as a, greatest(user_a, user_b) as b
  from public.matches group by 1, 2 having count(*) > 1
) d;

select
  count(*) filter (where birth_date is not null and birth_date > current_date - interval '18 years') as under_18,
  count(*) filter (where birth_date is not null and birth_date < current_date - interval '120 years') as over_120
from public.profiles;
