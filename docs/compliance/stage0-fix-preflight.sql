-- ============================================================================
-- Stage 0: read-only preflight перед SQL-пакетом исправлений (S1)
--
-- Только SELECT'ы, ничего не меняет. Запускать в Supabase SQL Editor.
-- Если хоть один запрос ниже возвращает строки — сначала разберитесь с ними,
-- иначе соответствующий блок миграции упадёт (это специально: молча
-- пропускать нельзя).
-- ============================================================================

-- 1. Дубли пар в matches. Блок 2 создаёт UNIQUE INDEX и упадёт на дублях.
select
  least(user_a, user_b)   as user_low,
  greatest(user_a, user_b) as user_high,
  count(*)                 as rows,
  array_agg(status order by status) as statuses
from public.matches
group by 1, 2
having count(*) > 1;

-- 2. Анкеты вне возрастного диапазона 18..120 (блок 3 их не трогает,
--    триггер проверяет только новые/изменяемые строки, но знать надо).
select
  count(*) filter (where birth_date > current_date - interval '18 years')  as under_18,
  count(*) filter (where birth_date < current_date - interval '120 years') as over_120
from public.profiles
where birth_date is not null;

-- 3. Политики, которые будут удалены и пересозданы. Смотрим глазами:
--    не появилось ли на этих таблицах чего-то ещё, чего мы не ожидаем.
select schemaname, tablename, policyname, cmd, roles::text, qual, with_check
from pg_policies
where (schemaname = 'public' and tablename in ('matches', 'profiles', 'reports', 'support_messages'))
   or (schemaname = 'storage' and tablename = 'objects')
order by schemaname, tablename, cmd, policyname;

-- 4. Остатки прав у anon: после блока 5 должно быть пусто.
select table_schema, table_name, privilege_type
from information_schema.role_table_grants
where grantee = 'anon' and table_schema = 'public'
order by table_name, privilege_type;

-- 5. Есть ли уже уникальный индекс на пару.
select indexname, indexdef
from pg_indexes
where schemaname = 'public' and tablename = 'matches';

-- 6. Версия и текущее состояние ключевых объектов (для протокола).
select version() as postgres_version;
select tgname, tgenabled
from pg_trigger
where tgrelid in ('public.profiles'::regclass, 'public.matches'::regclass)
  and not tgisinternal
order by tgname;
