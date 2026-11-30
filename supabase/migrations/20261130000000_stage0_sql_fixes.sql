-- ============================================================================
-- Stage 0 → S1: SQL-исправления расхождений production с миграциями
--
-- Дата: 2026-11-30
-- Применять вручную в Supabase SQL Editor, блоками. Каждый блок — отдельная
-- транзакция и идемпотентен: повторный прогон безопасен.
--
-- Что исправляется:
--   1. private.is_admin_user(uuid) — хелпер для политик (без чтения profiles
--      из выражения RLS).
--   2. matches: нельзя вставить/подтвердить совпадение с произвольным
--      человеком (H1/D01); возвращена «Отмена своего скипа» (D19); добавлен
--      уникальный индекс на пару (D18).
--   3. profiles: возрастной гейт 18+ (D02); имя и дата рождения меняются
--      только один раз (требование «обычный пользователь не меняет имя и
--      дату рождения»); удаление анкеты — только через delete-account (D05);
--      id/created_at и служебные колонки защищены триггером.
--   4. nearby_profiles(): учитывает blocks и profile_visible (D03, частично).
--   5. Права anon отозваны; TRUNCATE/REFERENCES/TRIGGER убраны у
--      authenticated (D08).
--   6. Политики reports/support_messages/storage переписаны с
--      EXISTS(SELECT FROM profiles) на private.is_admin() (D09).
--   7. Удалена шаблонная storage-политика 'your-bucket-id' (D17).
--
-- Не входит в этот пакет (нужен новый APK или отдельное решение):
--   D03 полностью (трилатерация), D04 (приватный avatars), D06/D07
--   (is_admin/show_* в profile_cards), D10 (auth-конфиг), D16 (keystore).
--
-- Перед запуском выполните docs/compliance/stage0-fix-preflight.sql.
-- ============================================================================


-- ============================================================================
-- БЛОК 1. private.is_admin_user(uuid)
-- ============================================================================
-- Нужен политикам matches и storage: проверка «второй участник — админ»
-- должна читать profiles от имени владельца функции, а не от вызывающего,
-- иначе политика зависит от колоночных грантов на profiles.

BEGIN;

CREATE OR REPLACE FUNCTION private.is_admin_user(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = p_user_id
      AND p.is_admin = true
  );
$$;

COMMENT ON FUNCTION private.is_admin_user(uuid) IS
  'Является ли указанный пользователь администратором. Для политик RLS: '
  'SECURITY DEFINER, чтобы выражение политики не зависело от SELECT-грантов '
  'вызывающего на public.profiles.';

REVOKE ALL ON FUNCTION private.is_admin_user(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_admin_user(uuid) TO authenticated;

DO $$
BEGIN
  IF NOT has_function_privilege('authenticated', 'private.is_admin_user(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Блок 1: authenticated не может выполнить private.is_admin_user(uuid)';
  END IF;
  IF has_function_privilege('anon', 'private.is_admin_user(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Блок 1: у anon остался EXECUTE на private.is_admin_user(uuid)';
  END IF;
END;
$$;

COMMIT;


-- ============================================================================
-- БЛОК 2. matches: подделка совпадения, отмена скипа, уникальность пары
-- ============================================================================
-- Было: INSERT WITH CHECK (auth.uid() = user_a) — любой пользователь вставлял
-- {user_a: я, user_b: любой, status: 'matched'} и получал чат: политики
-- messages проверяют только status='matched' и участие.
--
-- Стало:
--   * INSERT: user_a = я; status только pending/rejected, либо matched, если
--     user_b — администратор (это штатный чат поддержки из support.ts);
--     is_support=true разрешён только с админом.
--   * UPDATE: только участник; переходы статуса проверяет триггер:
--       pending  -> matched  — вторая сторона (user_b) или админ;
--       pending  -> rejected — вторая сторона (user_b);
--       rejected -> pending  — любая из сторон (ответный лайк после скипа);
--       matched  -> *        — запрещено.
--   * DELETE: своя rejected-запись (кнопка «Вернуть» в ленте).
--   * UNIQUE (least(user_a,user_b), greatest(user_a,user_b)) — одна пара =
--     одна строка; без него maybeSingle() в клиенте ломается на дублях.

BEGIN;

DO $$
DECLARE
  v_dupes integer;
BEGIN
  SELECT count(*) INTO v_dupes
  FROM (
    SELECT least(user_a, user_b) AS a, greatest(user_a, user_b) AS b
    FROM public.matches
    GROUP BY 1, 2
    HAVING count(*) > 1
  ) d;

  IF v_dupes > 0 THEN
    RAISE EXCEPTION
      'Блок 2: в matches % дублирующихся пар(ы). Сначала устраните дубли (preflight, запрос 1), затем повторите.',
      v_dupes;
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS matches_unique_pair
  ON public.matches (least(user_a, user_b), greatest(user_a, user_b));

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT policyname, cmd
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'matches'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE')
  LOOP
    RAISE NOTICE 'Блок 2: удаляю политику matches.% (%)', r.policyname, r.cmd;
    EXECUTE format('DROP POLICY %I ON public.matches', r.policyname);
  END LOOP;
END;
$$;

DROP POLICY IF EXISTS "Создание лайка от своего имени" ON public.matches;

CREATE POLICY "Создание лайка от своего имени"
  ON public.matches
  FOR INSERT
  TO authenticated
  WITH CHECK (
    private.is_admin()
    OR (
      auth.uid() = user_a
      AND (
        status IN ('pending', 'rejected')
        OR (status = 'matched' AND private.is_admin_user(user_b))
      )
      AND (coalesce(is_support, false) = false OR private.is_admin_user(user_b))
    )
  );

DROP POLICY IF EXISTS "Обновление статуса своего совпаде" ON public.matches;

CREATE POLICY "Обновление статуса своего совпаде"
  ON public.matches
  FOR UPDATE
  TO authenticated
  USING (private.is_admin() OR auth.uid() IN (user_a, user_b))
  WITH CHECK (private.is_admin() OR auth.uid() IN (user_a, user_b));

DROP POLICY IF EXISTS "Отмена своего скипа" ON public.matches;

CREATE POLICY "Отмена своего скипа"
  ON public.matches
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_a AND status = 'rejected');

CREATE OR REPLACE FUNCTION public.enforce_match_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_uid   uuid := auth.uid();
  v_other uuid;
BEGIN
  -- Участники пары неизменяемы (на случай, если колоночные гранты расширят).
  IF NEW.user_a IS DISTINCT FROM OLD.user_a
     OR NEW.user_b IS DISTINCT FROM OLD.user_b THEN
    RAISE EXCEPTION 'Участников совпадения менять нельзя'
      USING errcode = '42501';
  END IF;

  -- Админ (веб-оболочка модерации) и прямой доступ из Studio (auth.uid() = null)
  -- не ограничиваются: у них свои сценарии.
  IF v_uid IS NULL OR private.is_admin() THEN
    RETURN NEW;
  END IF;

  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  v_other := CASE WHEN OLD.user_a = v_uid THEN OLD.user_b ELSE OLD.user_a END;

  IF NEW.status = 'matched' THEN
    -- Взаимный лайк: входящий pending подтверждает именно вторая сторона.
    IF OLD.status = 'pending' AND v_uid = OLD.user_b THEN
      RETURN NEW;
    END IF;
    -- Чат поддержки: вторая сторона — администратор.
    IF OLD.status <> 'matched' AND private.is_admin_user(v_other) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Совпадение может подтвердить только вторая сторона'
      USING errcode = '42501';
  ELSIF NEW.status = 'rejected' THEN
    IF OLD.status = 'pending' AND v_uid = OLD.user_b THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Отклонить можно только входящий лайк'
      USING errcode = '42501';
  ELSIF NEW.status = 'pending' THEN
    IF OLD.status = 'rejected' THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Вернуть в ожидание можно только отклонённую пару'
      USING errcode = '42501';
  END IF;

  RAISE EXCEPTION 'Недопустимый статус совпадения: %', NEW.status
    USING errcode = '22023';
END;
$$;

DROP TRIGGER IF EXISTS enforce_match_transition ON public.matches;

CREATE TRIGGER enforce_match_transition
  BEFORE UPDATE ON public.matches
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_match_transition();

DO $$
DECLARE
  v_ins integer;
  v_upd integer;
  v_del integer;
BEGIN
  SELECT count(*) INTO v_ins FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'matches' AND cmd = 'INSERT';
  SELECT count(*) INTO v_upd FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'matches' AND cmd = 'UPDATE';
  SELECT count(*) INTO v_del FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'matches' AND cmd = 'DELETE';

  IF v_ins <> 1 OR v_upd <> 1 OR v_del <> 1 THEN
    RAISE EXCEPTION 'Блок 2: ожидалось по одной политике INSERT/UPDATE/DELETE, получено %, %, %',
      v_ins, v_upd, v_del;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'matches' AND cmd = 'INSERT'
      AND with_check LIKE '%is_admin_user%'
  ) THEN
    RAISE EXCEPTION 'Блок 2: INSERT-политика matches не содержит проверку админа';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'matches'
      AND indexname = 'matches_unique_pair'
      AND indexdef LIKE 'CREATE UNIQUE INDEX%'
  ) THEN
    RAISE EXCEPTION 'Блок 2: уникальный индекс matches_unique_pair не создан';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'enforce_match_transition' AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Блок 2: триггер enforce_match_transition не создан';
  END IF;
END;
$$;

COMMIT;


-- ============================================================================
-- БЛОК 3. profiles: возраст 18+, неизменяемые имя и дата рождения,
--         удаление только через delete-account, служебные колонки read-only
-- ============================================================================
-- ВАЖНО: имя и дата рождения задаются один раз (old IS NULL -> можно,
-- old NOT NULL -> менять нельзя, повторная запись того же значения разрешена).
-- ProfileSetup при редактировании существующей анкеты эти поля не отправляет,
-- поэтому штатный сценарий не ломается.

BEGIN;

-- 3.1. Возрастной гейт (перенос 20260926000003_age_gate.sql, в production
--      триггера не было).
DO $$
DECLARE
  v_bad integer;
BEGIN
  SELECT count(*) INTO v_bad
  FROM public.profiles
  WHERE birth_date IS NOT NULL
    AND (
      birth_date > (current_date - interval '18 years')
      OR birth_date < (current_date - interval '120 years')
    );

  IF v_bad > 0 THEN
    RAISE NOTICE
      'Блок 3: % анкет(ы) с датой рождения вне 18-120 лет. Триггер применится только к новым правкам, эти строки нужно исправить вручную.',
      v_bad;
  ELSE
    RAISE NOTICE 'Блок 3: анкет с некорректной датой рождения нет.';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_profile_age()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
begin
  if new.birth_date is null then
    return new;
  end if;

  if new.birth_date > (current_date - interval '18 years') then
    raise exception 'Регистрация доступна только с 18 лет'
      using errcode = 'check_violation';
  end if;

  if new.birth_date < (current_date - interval '120 years') then
    raise exception 'Проверьте дату рождения'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

COMMENT ON FUNCTION public.check_profile_age() IS
  'Серверная проверка совершеннолетия. Раньше возраст проверялся только на '
  'клиенте и обходился прямым запросом к API.';

DROP TRIGGER IF EXISTS check_profile_age ON public.profiles;

CREATE TRIGGER check_profile_age
  BEFORE INSERT OR UPDATE OF birth_date ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.check_profile_age();

-- 3.2. Служебные поля + неизменяемые имя/дата рождения.
CREATE OR REPLACE FUNCTION public.protect_profile_service_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT private.is_admin() THEN
    IF tg_op = 'INSERT' THEN
      new.is_admin := false;
      new.moderation_status := 'pending';
      new.moderation_note := null;
      new.terms_accepted_at := null;
    ELSE
      IF new.is_admin IS DISTINCT FROM old.is_admin
         OR new.moderation_status IS DISTINCT FROM old.moderation_status
         OR new.moderation_note IS DISTINCT FROM old.moderation_note
         OR new.terms_accepted_at IS DISTINCT FROM old.terms_accepted_at THEN
        RAISE EXCEPTION 'Служебные поля анкеты (модерация, права и согласие с правилами) изменяются только модератором'
          USING errcode = '42501';
      END IF;

      -- id и created_at: клиенту не нужны, но табличный грант UPDATE их
      -- покрывает. created_at влияет на порядок ленты (order by created_at desc),
      -- поэтому «переставить себя вперёд» тоже запрещаем.
      IF new.id IS DISTINCT FROM old.id THEN
        RAISE EXCEPTION 'Идентификатор анкеты менять нельзя'
          USING errcode = '42501';
      END IF;

      IF new.created_at IS DISTINCT FROM old.created_at THEN
        RAISE EXCEPTION 'Дата создания анкеты неизменяема'
          USING errcode = '42501';
      END IF;

      -- Имя и дата рождения задаются один раз: при регистрации/первичном
      -- заполнении анкеты (old = null) или повторной записью того же значения.
      IF old.display_name IS NOT NULL
         AND new.display_name IS DISTINCT FROM old.display_name THEN
        RAISE EXCEPTION 'Имя задаётся при регистрации и не может быть изменено'
          USING errcode = '42501';
      END IF;

      IF old.birth_date IS NOT NULL
         AND new.birth_date IS DISTINCT FROM old.birth_date THEN
        RAISE EXCEPTION 'Дата рождения задаётся при регистрации и не может быть изменена'
          USING errcode = '42501';
      END IF;
    END IF;
  END IF;
  new.updated_at := now();
  RETURN new;
END;
$$;

-- 3.3. Удаление анкеты — только через edge-функцию delete-account
--      (service_role), а не прямым DELETE из клиента.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'profiles' AND cmd = 'DELETE'
  LOOP
    RAISE NOTICE 'Блок 3: удаляю политику profiles.%', r.policyname;
    EXECUTE format('DROP POLICY %I ON public.profiles', r.policyname);
  END LOOP;
END;
$$;

REVOKE DELETE ON public.profiles FROM authenticated, anon;

-- 3.4. UPDATE-политики пересоздаём с WITH CHECK, чтобы нельзя было сменить id
--      строки (id был в колоночном гранте UPDATE).
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'profiles' AND cmd = 'UPDATE'
  LOOP
    RAISE NOTICE 'Блок 3: удаляю политику profiles.%', r.policyname;
    EXECUTE format('DROP POLICY %I ON public.profiles', r.policyname);
  END LOOP;
END;
$$;

CREATE POLICY "Редактирование своей анкеты"
  ON public.profiles
  FOR UPDATE
  TO authenticated
  USING (id = auth.uid())
  WITH CHECK (id = auth.uid());

CREATE POLICY "Админ редактирует любую анкету"
  ON public.profiles
  FOR UPDATE
  TO authenticated
  USING (private.is_admin())
  WITH CHECK (private.is_admin());

-- 3.5. Гранты на profiles сознательно не трогаем.
--      У authenticated есть ТАБЛИЧНЫЙ UPDATE на profiles (он выдан в
--      20261116000000, потому что без него сохранение анкеты падало), а
--      табличная привилегия перекрывает колоночную: REVOKE UPDATE (is_admin)
--      ничего бы не изменил. Поэтому id/created_at/служебные поля закрыты
--      триггером выше, а не грантами. Отзыв табличного UPDATE и переход на
--      колоночный белый список — отдельный шаг с проверкой на устройстве.

DO $$
BEGIN
  IF has_table_privilege('authenticated', 'public.profiles', 'DELETE') THEN
    RAISE EXCEPTION 'Блок 3: authenticated всё ещё может удалять profiles';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'profiles' AND cmd = 'UPDATE'
      AND with_check LIKE '%auth.uid()%'
  ) THEN
    RAISE EXCEPTION 'Блок 3: UPDATE-политика profiles без WITH CHECK';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'check_profile_age' AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Блок 3: триггер check_profile_age не создан';
  END IF;
  IF (SELECT count(*) FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'profiles' AND cmd = 'DELETE') <> 0 THEN
    RAISE EXCEPTION 'Блок 3: DELETE-политика profiles осталась';
  END IF;
END;
$$;

COMMIT;


-- ============================================================================
-- БЛОК 4. nearby_profiles(): блокировки и profile_visible
-- ============================================================================
-- Было: расстояние до всех approved-анкет без учёта blocks и profile_visible.
-- Стало: те же фильтры, что у feed_profiles. Трилатерация (запрос из трёх
-- точек) остаётся до S2: нужен новый RPC и новый APK.

BEGIN;

CREATE OR REPLACE FUNCTION public.nearby_profiles(
  viewer_lat double precision,
  viewer_lng double precision
)
RETURNS TABLE (profile_id uuid, distance_km double precision)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  select p.id as profile_id,
         6371.0088 * 2 * asin(least(1.0::double precision, sqrt(
           power(sin(radians(p.latitude - viewer_lat) / 2), 2)
           + cos(radians(viewer_lat)) * cos(radians(p.latitude))
             * power(sin(radians(p.longitude - viewer_lng) / 2), 2)
         ))) as distance_km
  from public.profiles p
  where p.moderation_status = 'approved'
    and p.profile_visible
    and not p.profile_hidden
    and p.latitude is not null
    and p.longitude is not null
    and (auth.uid() is null or p.id <> auth.uid())
    and not exists (
      select 1
      from public.blocks b
      where (b.blocker_id = auth.uid() and b.blocked_id = p.id)
         or (b.blocked_id = auth.uid() and b.blocker_id = p.id)
    );
$$;

COMMENT ON FUNCTION public.nearby_profiles(double precision, double precision) IS
  'Расстояние в километрах от точки просмотра до одобренных и видимых анкет. '
  'Учитывает profile_visible, profile_hidden и блокировки в обе стороны. '
  'Возвращает только расстояние — точные координаты чужих анкет недоступны.';

REVOKE ALL ON FUNCTION public.nearby_profiles(double precision, double precision)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.nearby_profiles(double precision, double precision)
  TO authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'nearby_profiles'
      AND pg_get_functiondef(p.oid) LIKE '%profile_visible%'
      AND pg_get_functiondef(p.oid) LIKE '%blocks%'
  ) THEN
    RAISE EXCEPTION 'Блок 4: nearby_profiles не содержит фильтры profile_visible/blocks';
  END IF;
END;
$$;

COMMIT;


-- ============================================================================
-- БЛОК 5. Права anon и гигиена грантов authenticated
-- ============================================================================
-- anon не должен уметь ничего, кроме того, что реально нужно до входа.
-- Сегодня RLS закрывает эти таблицы, но полный CRUD у anon — заряженное
-- ружьё: достаточно одной новой политики, чтобы таблица открылась анонимам.
-- TRUNCATE/REFERENCES/TRIGGER через PostgREST недоступны и приложению не нужны.

BEGIN;

REVOKE ALL PRIVILEGES ON
  public.blocks,
  public.push_tokens,
  public.report_attachments,
  public.reports,
  public.support_messages,
  public.support_tickets,
  public.telegram_identities,
  public.telegram_login_tokens,
  public.profiles,
  public.matches,
  public.messages,
  public.e2ee_key_backups,
  public.message_deletions,
  public.user_consents
FROM anon;

REVOKE ALL PRIVILEGES ON public.profile_cards FROM anon;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
  LOOP
    EXECUTE format(
      'REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.%I FROM authenticated',
      r.relname
    );
  END LOOP;
END;
$$;

-- Удаление жалоб клиентом не используется и политики на него нет.
REVOKE DELETE ON public.reports FROM authenticated;

DO $$
DECLARE
  v_anon integer;
BEGIN
  SELECT count(*) INTO v_anon
  FROM information_schema.role_table_grants
  WHERE grantee = 'anon' AND table_schema = 'public';

  IF v_anon > 0 THEN
    RAISE EXCEPTION 'Блок 5: у anon осталось % табличных грантов в public', v_anon;
  END IF;

  IF has_table_privilege('authenticated', 'public.blocks', 'TRUNCATE')
     OR has_table_privilege('authenticated', 'public.reports', 'TRUNCATE') THEN
    RAISE EXCEPTION 'Блок 5: у authenticated остался TRUNCATE';
  END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;


-- ============================================================================
-- БЛОК 6. Политики без чтения profiles из выражения RLS
-- ============================================================================
-- Политики reports/support_messages/storage использовали
-- EXISTS (SELECT 1 FROM public.profiles ...). Это работает только пока у
-- вызывающего есть колоночный SELECT на profiles.id/is_admin: любая правка
-- колоночных грантов ломает чтение reports и support_messages целиком.
-- Переводим на private.is_admin().

BEGIN;

-- 6.1. reports: админские SELECT/UPDATE.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'reports'
      AND coalesce(qual, '') LIKE '%profiles%'
  LOOP
    RAISE NOTICE 'Блок 6: удаляю политику reports.%', r.policyname;
    EXECUTE format('DROP POLICY %I ON public.reports', r.policyname);
  END LOOP;
END;
$$;

DROP POLICY IF EXISTS "Админ видит все жалобы" ON public.reports;

CREATE POLICY "Админ видит все жалобы"
  ON public.reports
  FOR SELECT
  TO authenticated
  USING (private.is_admin());

DROP POLICY IF EXISTS "Админ обновляет жалобы" ON public.reports;

CREATE POLICY "Админ обновляет жалобы"
  ON public.reports
  FOR UPDATE
  TO authenticated
  USING (private.is_admin())
  WITH CHECK (private.is_admin());

-- 6.2. support_messages: доступ владельцу тикета или админу.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'support_messages'
      AND (coalesce(qual, '') LIKE '%profiles%'
           OR coalesce(with_check, '') LIKE '%profiles%')
  LOOP
    RAISE NOTICE 'Блок 6: удаляю политику support_messages.%', r.policyname;
    EXECUTE format('DROP POLICY %I ON public.support_messages', r.policyname);
  END LOOP;
END;
$$;

DROP POLICY IF EXISTS "Allow read access to ticket owner or admin" ON public.support_messages;

CREATE POLICY "Allow read access to ticket owner or admin"
  ON public.support_messages
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.support_tickets st
      WHERE st.id = support_messages.ticket_id
        AND (st.user_id = auth.uid() OR private.is_admin())
    )
  );

DROP POLICY IF EXISTS "Allow insert access to ticket owner or admin" ON public.support_messages;

CREATE POLICY "Allow insert access to ticket owner or admin"
  ON public.support_messages
  FOR INSERT
  TO authenticated
  WITH CHECK (
    sender_id = auth.uid()
    AND EXISTS (
      SELECT 1
      FROM public.support_tickets st
      WHERE st.id = support_messages.ticket_id
        AND (st.user_id = auth.uid() OR private.is_admin())
    )
  );

-- 6.3. storage: админские политики бакета avatars.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND (coalesce(qual, '') LIKE '%profiles%'
           OR coalesce(with_check, '') LIKE '%profiles%')
  LOOP
    RAISE NOTICE 'Блок 6: удаляю политику storage.objects.%', r.policyname;
    EXECUTE format('DROP POLICY %I ON storage.objects', r.policyname);
  END LOOP;
END;
$$;

DROP POLICY IF EXISTS "Админ загружает фото в avatars" ON storage.objects;

CREATE POLICY "Админ загружает фото в avatars"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (bucket_id = 'avatars' AND private.is_admin());

DROP POLICY IF EXISTS "Админ обновляет фото в avatars" ON storage.objects;

CREATE POLICY "Админ обновляет фото в avatars"
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (bucket_id = 'avatars' AND private.is_admin())
  WITH CHECK (bucket_id = 'avatars' AND private.is_admin());

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE ((schemaname = 'public' AND tablename IN ('reports', 'support_messages'))
        OR (schemaname = 'storage' AND tablename = 'objects'))
      AND (coalesce(qual, '') LIKE '%profiles%'
           OR coalesce(with_check, '') LIKE '%profiles%')
  ) THEN
    RAISE EXCEPTION 'Блок 6: остались политики, читающие profiles напрямую';
  END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;


-- ============================================================================
-- БЛОК 7. Шаблонная storage-политика 'your-bucket-id'
-- ============================================================================
-- Осталась от шаблона Supabase. Бессмысленна (такого бакета нет) и мешает
-- аудиту: выглядит как забытая политика.

BEGIN;

DROP POLICY IF EXISTS "Policy name" ON storage.objects;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND (coalesce(qual, '') LIKE '%your-bucket-id%'
           OR coalesce(with_check, '') LIKE '%your-bucket-id%')
  ) THEN
    RAISE EXCEPTION 'Блок 7: шаблонная политика your-bucket-id осталась';
  END IF;
END;
$$;

COMMIT;
