-- ===========================================================================
-- ADDate / Stage 0: READ-ONLY inventory of production DB
-- ===========================================================================
--
-- Назначение: снять фактическое состояние production-БД (RLS, политики,
-- гранты, функции, триггеры, view, storage, realtime, auth-счётчики) и
-- сравнить с миграциями репозитория.
--
-- ВАЖНО:
--   * Скрипт только читает. Никаких INSERT/UPDATE/DELETE/DDL.
--   * Это ОДИН SELECT: безопасен и в Supabase Studio, и в CLI.
--   * Не вызывайте функции приложения: только pg_catalog/information_schema.
--   * Запускать лучше в Supabase SQL Editor под postgres/service_role,
--     иначе pg_get_functiondef может быть недоступен для чужих функций.
--
-- Как запустить:
--   A) Supabase Studio -> SQL Editor -> вставить файл -> Run -> Export JSON.
--   B) npx supabase db query --remote="$STAGE0_DB_URL" --read-only \
--        -f docs/compliance/stage0-inventory.sql
--      где STAGE0_DB_URL — postgres://readonly:<password>@<host>:5432/postgres
--      (read-only роль; URL не публиковать в чат/репозиторий).
--
-- Результат: одна таблица (section, payload). Каждая строка — отдельный
-- срез инвентаря. Сохраните результат как stage0-inventory.json.
-- ===========================================================================

select section, payload
from (
  -- 00. Окружение ---------------------------------------------------------
  select '00_environment' as section, to_jsonb(e) as payload
  from (
    select
      current_database()                as database,
      current_user                      as db_user,
      session_user                      as db_session_user,
      current_setting('server_version') as server_version,
      current_setting('search_path')    as search_path,
      inet_server_addr()::text          as server_addr,
      inet_server_port()                as server_port,
      version()                         as version
  ) e

  union all
  -- 01. Роли --------------------------------------------------------------
  select '01_roles', coalesce(jsonb_agg(to_jsonb(r) order by r.rolname), '[]'::jsonb)
  from (
    select rolname, rolsuper, rolbypassrls, rolcanlogin, rolvaliduntil
    from pg_roles
    where rolname in ('anon', 'authenticated', 'service_role', 'authenticator', 'postgres', 'supabase_admin')
  ) r

  union all
  -- 02. Расширения --------------------------------------------------------
  select '02_extensions', coalesce(jsonb_agg(to_jsonb(x) order by x.extname), '[]'::jsonb)
  from (
    select extname, extversion, n.nspname as schema
    from pg_extension e
    join pg_namespace n on n.oid = e.extnamespace
  ) x

  union all
  -- 03. Таблицы/views и RLS ----------------------------------------------
  select '03_tables', coalesce(jsonb_agg(to_jsonb(t) order by t.schema, t.name), '[]'::jsonb)
  from (
    select
      n.nspname                       as schema,
      c.relname                       as name,
      c.relkind                       as kind,
      c.relrowsecurity                as rls_enabled,
      c.relforcerowsecurity           as rls_forced,
      pg_get_userbyid(c.relowner)     as owner,
      c.reltuples::bigint             as estimated_rows,
      pg_size_pretty(pg_total_relation_size(c.oid)) as total_size
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('public', 'storage', 'realtime')
      and c.relkind in ('r', 'v', 'm', 'p')
  ) t

  union all
  -- 04. Все политики ------------------------------------------------------
  select '04_policies', coalesce(jsonb_agg(to_jsonb(p) order by p.schemaname, p.tablename, p.policyname), '[]'::jsonb)
  from pg_policies p
  where p.schemaname in ('public', 'storage', 'realtime')

  union all
  -- 05. Гранты на таблицы/views ------------------------------------------
  select '05_table_grants', coalesce(jsonb_agg(to_jsonb(g) order by g.table_schema, g.table_name, g.grantee, g.privilege_type), '[]'::jsonb)
  from information_schema.role_table_grants g
  where g.table_schema in ('public', 'storage', 'realtime')
    and g.grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')

  union all
  -- 06. Колоночные гранты -------------------------------------------------
  select '06_column_grants', coalesce(jsonb_agg(to_jsonb(g) order by g.table_schema, g.table_name, g.column_name, g.grantee, g.privilege_type), '[]'::jsonb)
  from information_schema.column_privileges g
  where g.table_schema in ('public', 'storage', 'realtime')
    and g.grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')

  union all
  -- 07. Гранты на функции -------------------------------------------------
  select '07_function_grants', coalesce(jsonb_agg(to_jsonb(g) order by g.routine_schema, g.routine_name, g.grantee, g.privilege_type), '[]'::jsonb)
  from information_schema.routine_privileges g
  where g.routine_schema in ('public', 'private')
    and g.grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')

  union all
  -- 08. Метаданные функций ------------------------------------------------
  select '08_functions_meta', coalesce(jsonb_agg(to_jsonb(f) order by f.schema, f.name, f.args), '[]'::jsonb)
  from (
    select
      n.nspname                         as schema,
      p.proname                         as name,
      pg_get_function_identity_arguments(p.oid) as args,
      p.prokind                         as kind,
      p.prosecdef                       as security_definer,
      p.proconfig                       as proconfig,
      pg_get_userbyid(p.proowner)       as owner,
      p.provolatile                     as volatility,
      p.proleakproof                    as leakproof,
      p.prorettype::regtype::text       as return_type
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private')
      and p.prokind in ('f', 'p')
  ) f

  union all
  -- 09. Определения ключевых функций -------------------------------------
  select '09_key_function_defs', coalesce(jsonb_object_agg(k.key, k.def), '{}'::jsonb)
  from (
    select
      n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as key,
      pg_get_functiondef(p.oid) as def
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private')
      and p.proname in (
        'nearby_profiles',
        'feed_profiles',
        'my_profile',
        'my_location',
        'delete_message',
        'handle_new_user',
        'protect_profile_service_fields',
        'stamp_terms_accepted',
        'accept_documents',
        'prevent_self_match',
        'prevent_admin_block',
        'set_support_flag',
        'guard_support_flag',
        'notify_new_message',
        'is_admin'
      )
  ) k

  union all
  -- 10. Триггеры ----------------------------------------------------------
  select '10_triggers', coalesce(jsonb_agg(to_jsonb(t) order by t.schema, t.table_name, t.name), '[]'::jsonb)
  from (
    select
      n.nspname                    as schema,
      c.relname                    as table_name,
      tg.tgname                    as name,
      tg.tgenabled                 as enabled,
      pg_get_triggerdef(tg.oid, true) as definition
    from pg_trigger tg
    join pg_class c on c.oid = tg.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where not tg.tgisinternal
      and n.nspname in ('public', 'auth')
  ) t

  union all
  -- 11. Views -------------------------------------------------------------
  select '11_views', coalesce(jsonb_agg(to_jsonb(v) order by v.schemaname, v.viewname), '[]'::jsonb)
  from pg_views v
  where v.schemaname in ('public', 'storage', 'realtime')

  union all
  -- 12. Индексы ключевых таблиц ------------------------------------------
  select '12_indexes', coalesce(jsonb_agg(to_jsonb(i) order by i.schema, i.table_name, i.index_name), '[]'::jsonb)
  from (
    select
      n.nspname              as schema,
      c.relname              as table_name,
      ic.relname             as index_name,
      i.indisunique          as is_unique,
      i.indisprimary         as is_primary,
      pg_get_indexdef(i.indexrelid) as definition
    from pg_index i
    join pg_class c on c.oid = i.indrelid
    join pg_class ic on ic.oid = i.indexrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in ('profiles', 'matches', 'messages', 'blocks', 'reports', 'report_attachments', 'e2ee_key_backups', 'push_tokens', 'message_deletions')
  ) i

  union all
  -- 13. Ограничения ключевых таблиц --------------------------------------
  select '13_constraints', coalesce(jsonb_agg(to_jsonb(cn) order by cn.schema, cn.table_name, cn.name), '[]'::jsonb)
  from (
    select
      n.nspname              as schema,
      c.relname              as table_name,
      con.conname            as name,
      con.contype            as type,
      pg_get_constraintdef(con.oid) as definition
    from pg_constraint con
    join pg_class c on c.oid = con.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in ('profiles', 'matches', 'messages', 'blocks', 'reports', 'report_attachments', 'e2ee_key_backups', 'push_tokens', 'message_deletions')
  ) cn

  union all
  -- 14. Колонки ключевых таблиц ------------------------------------------
  select '14_columns', coalesce(jsonb_agg(to_jsonb(col) order by col.table_schema, col.table_name, col.ordinal_position), '[]'::jsonb)
  from (
    select
      table_schema,
      table_name,
      ordinal_position,
      column_name,
      data_type,
      udt_name,
      is_nullable,
      column_default,
      is_identity,
      is_generated
    from information_schema.columns
    where table_schema in ('public', 'storage', 'realtime')
      and table_name in (
        'profiles', 'matches', 'messages', 'blocks', 'reports', 'report_attachments',
        'e2ee_key_backups', 'push_tokens', 'message_deletions', 'profile_cards',
        'objects', 'buckets', 'messages'
      )
  ) col

  union all
  -- 15. Storage buckets ---------------------------------------------------
  select '15_storage_buckets', coalesce(jsonb_agg(to_jsonb(b) order by b.id), '[]'::jsonb)
  from (
    select id, name, public, file_size_limit, allowed_mime_types, created_at, updated_at
    from storage.buckets
  ) b

  union all
  -- 16. Storage objects: только агрегаты, без имён файлов -----------------
  select '16_storage_objects_summary', coalesce(jsonb_object_agg(s.bucket_id, s.objects), '{}'::jsonb)
  from (
    select bucket_id, count(*) as objects
    from storage.objects
    group by bucket_id
  ) s

  union all
  -- 17. Realtime publication ---------------------------------------------
  select '17_realtime_publication', coalesce(jsonb_agg(to_jsonb(pt) order by pt.schemaname, pt.tablename), '[]'::jsonb)
  from pg_publication_tables pt
  where pt.pubname = 'supabase_realtime'

  union all
  -- 18. Auth: только счётчики, без email/PII ------------------------------
  select '18_auth_summary', to_jsonb(a)
  from (
    select
      count(*)                                                          as users_total,
      count(*) filter (where email_confirmed_at is null)                as users_email_unconfirmed,
      count(*) filter (where banned_until is not null and banned_until > now()) as users_banned,
      count(*) filter (where created_at > now() - interval '30 days')   as users_created_30d,
      count(*) filter (where last_sign_in_at > now() - interval '30 days') as users_signed_in_30d
    from auth.users
  ) a

  union all
  -- 19. Проверки данных (read-only) --------------------------------------
  select '19_data_checks', to_jsonb(d)
  from (
    select
      (select count(*) from public.messages) as messages_total,
      (select count(*) from public.messages where content is not null and left(content, 1) <> '{') as messages_non_envelope,
      (select count(*) from public.messages where content is null) as messages_null_content,
      (select count(*) from public.messages where image_path is not null) as messages_with_image,
      (select count(*) from public.messages where client_message_id is null) as messages_null_client_id,
      (select count(*) from public.matches) as matches_total,
      (select coalesce(jsonb_object_agg(status, cnt), '{}'::jsonb) from (select status, count(*) cnt from public.matches group by status) s) as matches_by_status,
      (select count(*) from public.profiles) as profiles_total,
      (select count(*) from public.profiles where is_admin) as profiles_admin,
      (select count(*) from public.profiles where profile_hidden) as profiles_hidden,
      (select count(*) from public.profiles where not profile_visible) as profiles_not_visible,
      (select count(*) from public.blocks) as blocks_total,
      (select count(*) from public.reports) as reports_total,
      (select coalesce(jsonb_object_agg(status, cnt), '{}'::jsonb) from (select status, count(*) cnt from public.reports group by status) s) as reports_by_status,
      (select count(*) from public.e2ee_key_backups) as key_backups_total,
      (select count(*) from public.push_tokens) as push_tokens_total,
      (select count(*) from public.message_deletions) as message_deletions_total,
      (select count(*) from auth.users u left join public.profiles p on p.id = u.id where p.id is null) as auth_users_without_profile
  ) d

  union all
  -- 20. Быстрые проверки ожидаемых прав/определений ----------------------
  select '20_checks', to_jsonb(c)
  from (
    select
      (select qual from pg_policies where schemaname = 'public' and tablename = 'matches' and cmd = 'INSERT' limit 1) as matches_insert_qual,
      (select with_check from pg_policies where schemaname = 'public' and tablename = 'matches' and cmd = 'INSERT' limit 1) as matches_insert_with_check,
      (select definition from pg_views where schemaname = 'public' and viewname = 'profile_cards') as profile_cards_definition,
      (select pg_get_functiondef(p.oid) from pg_proc p where p.oid = to_regprocedure('public.nearby_profiles(double precision,double precision)')) as nearby_profiles_definition,
      (select pg_get_functiondef(p.oid) from pg_proc p where p.oid = to_regprocedure('public.feed_profiles(uuid[],double precision,double precision,integer,integer)')) as feed_profiles_definition,
      (select pg_get_functiondef(p.oid) from pg_proc p where p.oid = to_regprocedure('public.delete_message(uuid,boolean)')) as delete_message_definition,
      (select pg_get_functiondef(p.oid) from pg_proc p where p.oid = to_regprocedure('public.handle_new_user()')) as handle_new_user_definition,
      (select pg_get_functiondef(p.oid) from pg_proc p where p.oid = to_regprocedure('public.protect_profile_service_fields()')) as protect_profile_service_fields_definition,
      (select pg_get_functiondef(p.oid) from pg_proc p where p.oid = to_regprocedure('public.stamp_terms_accepted()')) as stamp_terms_accepted_definition,
      (select pg_get_functiondef(p.oid) from pg_proc p where p.oid = to_regprocedure('public.set_support_flag()')) as set_support_flag_definition,
      (select pg_get_functiondef(p.oid) from pg_proc p where p.oid = to_regprocedure('public.notify_new_message()')) as notify_new_message_definition,
      has_table_privilege('authenticated', 'public.messages', 'UPDATE') as messages_table_update,
      has_column_privilege('authenticated', 'public.messages', 'read_at', 'UPDATE') as messages_read_at_update,
      has_table_privilege('authenticated', 'public.matches', 'UPDATE') as matches_table_update,
      has_column_privilege('authenticated', 'public.matches', 'status', 'UPDATE') as matches_status_update,
      has_table_privilege('authenticated', 'public.profiles', 'UPDATE') as profiles_table_update,
      has_column_privilege('authenticated', 'public.profiles', 'moderation_note', 'SELECT') as moderation_note_select,
      has_column_privilege('authenticated', 'public.profiles', 'display_name', 'UPDATE') as display_name_update,
      has_column_privilege('authenticated', 'public.profiles', 'birth_date', 'UPDATE') as birth_date_update,
      exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'profiles' and column_name = 'terms_accepted_at') as terms_accepted_at_exists,
      exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'profiles' and column_name = 'terms_accept_at') as terms_accept_at_exists,
      (select public from storage.buckets where id = 'avatars') as avatars_public,
      (select public from storage.buckets where id = 'chat-images') as chat_images_public,
      (select public from storage.buckets where id = 'report-images') as report_images_public,
      has_function_privilege('authenticated', to_regprocedure('public.delete_message(uuid,boolean)'), 'EXECUTE') as delete_message_authenticated_exec,
      has_function_privilege('anon', to_regprocedure('public.delete_message(uuid,boolean)'), 'EXECUTE') as delete_message_anon_exec,
      (select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.delete_message(uuid,boolean)')) as delete_message_security_definer,
      (select p.proconfig from pg_proc p where p.oid = to_regprocedure('public.delete_message(uuid,boolean)')) as delete_message_proconfig,
      (select p.proconfig from pg_proc p where p.oid = to_regprocedure('public.handle_new_user()')) as handle_new_user_proconfig,
      (select p.proconfig from pg_proc p where p.oid = to_regprocedure('public.nearby_profiles(double precision,double precision)')) as nearby_profiles_proconfig,
      (select p.proconfig from pg_proc p where p.oid = to_regprocedure('public.feed_profiles(uuid[],double precision,double precision,integer,integer)')) as feed_profiles_proconfig
  ) c
) s
order by section;

-- ===========================================================================
-- Конец. Это единственный SELECT; при желании в CLI добавьте --read-only.
-- ===========================================================================
