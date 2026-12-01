-- ============================================================================
-- TURN: выдача временных логина/пароля для coturn (use-auth-secret / REST API)
--
-- Зачем: coturn настроен с `use-auth-secret`, поэтому постоянного пользователя
-- у него нет. Приложение получает одноразовые креды на каждый звонок:
--   username   = "<unix-время истечения>:<user id>"
--   credential = base64(HMAC-SHA1(secret, username))
-- Секрет в APK не попадает: он хранится в private.turn_settings, а выдаёт креды
-- SECURITY DEFINER-функция public.turn_credentials(). Клиент вызывает её перед
-- установкой соединения и кэширует результат до истечения срока.
--
-- Применение: SQL Editor, блоками, идемпотентно. Секрет вставляется отдельным
-- запросом после получения значения из turnserver.conf (см. turn-secret.sql).
--
-- Безопасность:
--   - private.turn_settings: RLS включён, грантов у anon/authenticated нет;
--   - функция отдаёт только одноразовые креды текущего пользователя,
--     сам secret не возвращает;
--   - анонимам EXECUTE запрещён;
--   - если строка настроек отсутствует/выключена, функция возвращает null,
--     и приложение остаётся на STUN (звонок не ломается).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Блок 1. Хранилище настроек TURN (приватная схема)
-- ---------------------------------------------------------------------------

create schema if not exists private;

create table if not exists private.turn_settings (
  id boolean primary key default true,
  constraint turn_settings_single_row check (id),
  secret text not null,
  realm text not null default 'turn.addate.ru',
  ttl_seconds integer not null default 3600,
  constraint turn_settings_ttl_range check (ttl_seconds between 60 and 86400),
  urls text[] not null default array[
    'turn:turn.addate.ru:3478?transport=udp',
    'turn:turn.addate.ru:3478?transport=tcp'
  ]::text[],
  stun text[] not null default array['stun:turn.addate.ru:3478']::text[],
  enabled boolean not null default true,
  updated_at timestamptz not null default now()
);

alter table private.turn_settings enable row level security;

revoke all on table private.turn_settings from public;

do $revoke$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    execute 'revoke all on table private.turn_settings from anon';
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table private.turn_settings from authenticated';
  end if;
end;
$revoke$;

-- ---------------------------------------------------------------------------
-- Блок 2. Функция выдачи временных кред
-- ---------------------------------------------------------------------------

-- pgcrypto нужен для HMAC-SHA1. В Supabase расширение обычно уже стоит
-- (в схеме extensions); строка идемпотентна и ничего не меняет, если оно есть.
create extension if not exists pgcrypto;

drop function if exists public.turn_credentials();

create function public.turn_credentials()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  s private.turn_settings;
  v_crypto_schema text;
  v_expiry bigint;
  v_username text;
  v_credential text;
  v_sql text;
begin
  -- Только для вошедших пользователей. Анонимам EXECUTE всё равно отозван,
  -- но проверка защищает и от вызова под service_role без JWT.
  if auth.uid() is null then
    raise exception 'Требуется авторизация' using errcode = '42501';
  end if;

  select * into s from private.turn_settings where id = true;
  if not found or not coalesce(s.enabled, false) then
    return null;
  end if;

  -- pgcrypto в Supabase обычно лежит в схеме extensions, но на self-hosted
  -- может оказаться в public. Ищем фактическую схему, чтобы не зависеть от
  -- настроек search_path.
  select n.nspname
    into v_crypto_schema
  from pg_catalog.pg_extension e
  join pg_catalog.pg_namespace n on n.oid = e.extnamespace
  where e.extname = 'pgcrypto';

  if v_crypto_schema is null then
    raise exception 'Расширение pgcrypto не установлено';
  end if;

  v_expiry := floor(extract(epoch from now()))::bigint + s.ttl_seconds;
  v_username := v_expiry::text || ':' || auth.uid()::text;

  -- coturn ждёт base64(HMAC-SHA1(secret, username)); у pgcrypto hmac(message, key, type).
  v_sql := pg_catalog.format(
    'select encode(%I.hmac($1, $2, %L), %L)',
    v_crypto_schema, 'sha1', 'base64'
  );
  execute v_sql into v_credential using v_username, s.secret;

  return pg_catalog.jsonb_build_object(
    'username', v_username,
    'credential', v_credential,
    'urls', pg_catalog.to_jsonb(s.urls),
    'stun', pg_catalog.to_jsonb(s.stun),
    'realm', s.realm,
    'ttl', s.ttl_seconds
  );
end;
$fn$;

revoke all on function public.turn_credentials() from public;

do $revoke$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.turn_credentials() from anon';
  end if;
end;
$revoke$;

grant execute on function public.turn_credentials() to authenticated;

-- PostgREST кэширует схему; после создания функции сообщаем о перезагрузке.
notify pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- Блок 3. Проверка
-- ---------------------------------------------------------------------------

do $check$
declare
  v_fn boolean;
  v_anon_exec boolean;
  v_auth_exec boolean;
begin
  select exists (
    select 1 from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'turn_credentials'
  ) into v_fn;

  if not v_fn then
    raise exception 'turn_credentials() не создана';
  end if;

  v_auth_exec := has_function_privilege('authenticated', 'public.turn_credentials()', 'EXECUTE');
  if not v_auth_exec then
    raise exception 'authenticated не имеет EXECUTE на turn_credentials()';
  end if;

  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    v_anon_exec := has_function_privilege('anon', 'public.turn_credentials()', 'EXECUTE');
    if v_anon_exec then
      raise exception 'anon имеет EXECUTE на turn_credentials()';
    end if;
  end if;

  raise notice 'TURN credentials: OK (authenticated EXECUTE, anon запрещён)';
end;
$check$;
