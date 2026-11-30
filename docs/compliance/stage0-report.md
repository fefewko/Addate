# Stage 0 — сверка production Supabase с миграциями

**Дата:** 2026-11-30
**Статус:** завершён. Снят уровень БД (23 секции, read-only) и внешний контур (роль `anon` через Funnel).
**Режим:** только чтение. Изменений в БД, коде, конфигурации и секретах не вносилось.
**Выгрузка:** `docs/compliance/stage0-inventory.csv` (4.2 МБ, в `.gitignore`), скрипт — `docs/compliance/stage0-inventory.sql`.

---

## 1. Среда

| Параметр | Факт |
|---|---|
| PostgreSQL | 17.6, контейнер `172.18.0.3:5432`, сессия `postgres` |
| Схемы | `public`, `private`, `auth`, `storage`, `realtime`, `extensions`, `net`, `vault`, `graphql*` |
| Таблиц в `public` | 15, RLS включён на всех, `FORCE RLS` — нет |
| Политик | 53 |
| Триггеров (public/auth) | 17 |
| View | 1 (`profile_cards`, owner `postgres`, **без** `security_invoker`) |
| Бакеты | `avatars` (**public**), `chat-images` (private), `report-images` (private) |

### Данные (только счётчики)

| Метрика | Значение |
|---|---|
| `auth.users` / `profiles` | 19 / 19 (сирот нет), админов 1, забаненных 0, без подтверждения e-mail 3 |
| `matches` | 55: `matched` 15, `pending` 36, `rejected` 4 |
| `messages` | 259; **97 не-envelope (plaintext)**, 7 с `content = null` (удалённые), 14 с картинкой, **211 с `client_message_id = null`** |
| `message_deletions` | 0 |
| `reports` | 12 (dismissed 11, action_taken 1) |
| `blocks` | 0 |
| `e2ee_key_backups` | 4 |
| `push_tokens` | 2 |
| Storage objects | `avatars` 15, `chat-images` 15, `report-images` 0 |

---

## 2. Расхождения

Легенда: **P0** — исправить до следующего релиза; **P1** — в ближайший SQL-пакет; **P2** — планово; **P3** — гигиена.
`SQL` — правится только миграцией; `SQL+APK` — нужен новый клиент.

### P0

| ID | Объект | Ожидаемо | Факт в production | Риск | Тип |
|---|---|---|---|---|---|
| **D01** | `matches` INSERT/UPDATE | Создать мэтч можно только взаимным лайком | `INSERT WITH CHECK = (auth.uid() = user_a)`; `UPDATE USING = (auth.uid() IN (user_a,user_b))` без `WITH CHECK` | Любой пользователь вставляет `{user_a: me, user_b: жертва, status:'matched'}` и получает чат с жертвой: политики `messages` проверяют только `status='matched'` и участие. Также можно перевести свою `pending`-строку в `matched` в одностороннем порядке. **H1 подтверждён** | SQL |
| **D02** | Возрастной гейт | Триггер `check_profile_age` (миграция `20260926000003`) | Триггера **нет** в списке 17; `birth_date` доступен на `UPDATE` | Регистрация/смена даты рождения на <18. Заодно доказывает, что миграция не применена | SQL |
| **D03** | `nearby_profiles(lat,lng)` | Учитывать `blocks`, `profile_visible`, не давать трилатерацию | `SECURITY DEFINER`, возвращает `profile_id + distance_km` для **всех** approved-профилей; фильтра `blocks` и `profile_visible` нет | Три запроса с разных координат → точная геолокация любого пользователя. **H3 подтверждён** | SQL (частично) + APK |
| **D04** | Бакет `avatars` | Приватный, доступ по подписанным URL | `storage.buckets.public = true`, 15 объектов, путь `{userId}/avatar.<ext>` | Фото любого пользователя скачиваются без авторизации; `id` перечисляемы (D06) → массовая выгрузка аватаров. **H4 подтверждён** | SQL+APK |

### P1

| ID | Объект | Ожидаемо | Факт | Риск | Тип |
|---|---|---|---|---|---|
| **D05** | `profiles` DELETE | Удаление только через `delete-account` | `authenticated` имеет `DELETE` + политика `USING (id = auth.uid())` | Прямой `DELETE` профиля каскадно сносит `matches`/`messages` (в т.ч. у второй стороны), `auth.users` остаётся → сирота, обход edge-функции | SQL |
| **D06** | `profiles` SELECT | Только своя строка; чужие данные — через `profile_cards` | Политика роли `PUBLIC`: `USING (moderation_status='approved' OR id=auth.uid())` + колоночные гранты (`id`, `is_admin`, `moderation_status`, `profile_hidden`, `profile_visible`, `show_*`, `public_key`, `created_at`, `updated_at`) | Любой авторизованный перечисляет **все** approved-профили: `id`, флаг админа, приватные настройки. Нужен для E2EE (`id, public_key`), но выдан шире. **Важно:** `moderation_status` и `is_admin` участвуют в выражениях политик — отзывать их можно только после переписывания политик (D09) | SQL (+APK для `show_*`) |
| **D07** | View `profile_cards` | Скрывать админа, учитывать блокировки | Отдаёт `is_admin`; **нет** фильтра `blocks`; definer-view | Раскрытие админа, заблокированные продолжают отображаться в карточках. **M1 подтверждён** | SQL (+APK, если убирать `is_admin`) |
| **D08** | Гранты `anon` | Ничего, кроме нужного | Полный CRUD (+`TRUNCATE`, `REFERENCES`, `TRIGGER`) на `blocks`, `push_tokens`, `report_attachments`, `reports`, `support_messages`, `support_tickets`, `telegram_identities`, `telegram_login_tokens`; `DELETE` на `profiles` | Сегодня RLS закрывает (нет anon-политик, политики на `auth.uid()`), но `telegram_*` вообще без политик — добавление любой политики сразу откроет таблицу анонимам. Заряженное ружьё | SQL |
| **D10** | Auth | OTP обязателен | `phone_autoconfirm=true`, `sms_provider=""`, `disable_signup=false` | Регистрация по любому номеру без подтверждения | Конфиг Auth |

### P2

| ID | Объект | Факт | Риск | Тип |
|---|---|---|---|---|
| **D11** | Legacy-сообщения | 97 из 259 `content` не envelope (plaintext), 7 — `null` (удалены) | В БД лежит открытый текст переписки — заявленный E2EE покрывает не всё | Данные |
| **D12** | Realtime publication | `profiles` публикуется целиком, включая `moderation_note`, `latitude`, `longitude`, `is_admin`, `birth_date` | Если RLS-проверка Realtime проходит по политике `PUBLIC` (approved), подписчик может получить **все колонки** чужой строки. Требует runtime-проверки двумя аккаунтами | SQL + проверка |
| **D13** | EXECUTE на триггерные функции | `anon` и `PUBLIC` имеют `EXECUTE` на `handle_new_user`, `notify_new_message`, `prevent_*`, `protect_profile_service_fields`, `set_support_flag`, `stamp_terms_accepted`, `touch_*` | PostgREST не публикует функции с `RETURNS trigger`, поэтому не эксплуатируется, но гранты лишние | SQL |
| **D14** | `support_tickets` UPDATE | Владелец тикета имеет `UPDATE` на все колонки (`status`, `admin_id`, `response`) | Пользователь может подделать ответ админа/закрыть тикет | SQL |
| **D15** | `delete-account` | `OPTIONS` → 500 | Удаление аккаунта может быть сломано (требование Google Play) | Edge Function |
| **D16** | Release APK | Подписан `signingConfigs.debug` (H5 отчёта) | Невозможна ротация/защита ключа, Play может отклонить | Сборка |

### P3

| ID | Объект | Факт | Тип |
|---|---|---|---|
| **D17** | `storage.objects` | Осталась шаблонная политика `bucket_id = 'your-bucket-id'` | SQL |
| **D18** | `matches` | Нет уникального индекса на пару `(user_a,user_b)` — дубли пар возможны | SQL |
| **D19** | `matches` DELETE | Грант есть, политики нет → «отмена скипа» в `Feed.tsx` молча не работает (0 строк) | SQL |

---

## 3. Что совпало с миграциями (не трогать)

- `delete_message`, `feed_profiles`, `my_profile`, `my_location`, `accept_documents` — определения идентичны репозиторию, `SECURITY DEFINER` + `search_path=''`.
- `feed_profiles` фильтрует `profile_visible`, `profile_hidden` и `blocks` — корректно.
- `protect_profile_service_fields` защищает `is_admin`, `moderation_status`, `moderation_note`, `terms_accepted_at`; `stamp_terms_accepted` есть, инцидент `terms_accept_at` закрыт (`terms_accepted_at` существует, `terms_accept_at` — нет).
- `messages` INSERT проверяет `blocks` и `status='matched'`; `read_at` — единственная UPDATE-колонка.
- Уникальный частичный индекс `messages_sender_client_id_key (sender_id, client_message_id) WHERE client_message_id IS NOT NULL` — на месте.
- `e2ee_key_backups`, `message_deletions`, `user_consents` — RLS и гранты соответствуют.
- `private.is_admin()` — `SECURITY DEFINER`, `search_path=''`; `admin_profiles`/`admin_user_emails`/`admin_profile_names` проверяют админа внутри.
- `chat-images` и `report-images` приватные, политики на `storage.objects` корректны.
- `matches_insert_qual = null`, `with_check = (auth.uid() = user_a)` — то есть H1 не «потерялся при пересоздании», а именно так и было спроектировано.

---

## 4. Предлагаемый план (не применён)

Порядок: сначала SQL (без APK), затем общий релиз SQL+APK, затем конфиг и функции.

### S1 — SQL-only, критично (одна транзакция на блок, идемпотентно)

1. **D01 `matches`**
   - `INSERT WITH CHECK`: `auth.uid() = user_a AND (status IN ('pending','rejected') OR (status='matched' AND private.is_admin_user(user_b)))` — сохраняет `support.ts` (мэтч с админом), закрывает чат с произвольным пользователем.
   - `UPDATE`: `USING` — участник; `WITH CHECK` — участник и `status='matched'` только если `auth.uid() = user_b` (взаимный лайк) или `user_b` — админ.
   - Триггер иммутабельности `user_a`/`user_b`.
   - Уникальный индекс на нормализованную пару (D18).
2. **D02** — пересоздать `check_profile_age` (BEFORE INSERT OR UPDATE OF birth_date) из миграции.
3. **D03 (частично)** — добавить в `nearby_profiles` фильтры `blocks` и `profile_visible` (трилатерация остаётся до S2).
4. **D05** — `REVOKE DELETE ON public.profiles FROM authenticated` (удаление — только через edge-функцию).
5. **D06 (частично)** — `REVOKE SELECT (is_admin, moderation_status) ON public.profiles FROM authenticated` (приложение берёт их из `profile_cards`/`my_profile`).
6. **D08** — `REVOKE ALL ON <8 таблиц> FROM anon`; `REVOKE DELETE ON profiles FROM anon`.
7. **D09** — заменить в политиках `EXISTS (SELECT 1 FROM profiles …)` на `private.is_admin()`; для `support_messages` — `private.is_admin()` вместо `LEFT JOIN profiles`.
8. **D13** — `REVOKE EXECUTE ON FUNCTION <триггерные> FROM PUBLIC, anon`.
9. **D14** — сузить `UPDATE` на `support_tickets` до безопасных колонок либо отозвать.
10. **D17** — `DROP POLICY` с `bucket_id='your-bucket-id'`.
11. **D19** — добавить `DELETE`-политику на `matches` для своей `rejected`-строки (чинит «отменить скип»).

### S2 — SQL + APK (один релиз)

1. **D04** — `avatars` → private; выдача через signed URL; обновить `Profile`/`Chat`/`ChatList`/`Feed`/`ProfileDetail`.
2. **D03 (полностью)** — новый RPC `distance_to(target_id)` вместо «все расстояния»; `nearby_profiles` отозвать.
3. **D06 (полностью)** — `get_public_key(uid)` RPC + `Privacy` на `my_profile()`; после этого отозвать `SELECT (show_*, profile_hidden, profile_visible)` у `authenticated`.
4. **D07** — убрать `is_admin` из `profile_cards` (админ определяется через отдельный RPC), добавить фильтр `blocks`.
5. **D16** — release-keystore.

### S3 — Auth-конфиг

- Отключить phone-провайдер (или настроить SMS + `phone_autoconfirm=false`).
- `minimum_password_length` ≥ 8, `secure_password_change=true`, `flowType: 'pkce'` в клиенте.

### S4 — Edge Functions

- Починить `delete-account` (500), зафиксировать `verify_jwt`, вернуть исходники `telegram-*` и `delete-account` в репозиторий.

### S5 — Данные

- Решить судьбу 97 plaintext-сообщений: оставить как исторические (пометить в политике конфиденциальности) или удалить по сроку хранения.
- 211 сообщений без `client_message_id` — не проблема (индекс частичный).

---

## 5. Что осталось непроверенным

- **D12**: поведение Realtime при подписке на чужую строку `profiles` (нужны два тестовых аккаунта).
- Edge Functions: список deployed, `verify_jwt`, имена секретов (без значений).
- Значения `storage.objects` (пути) — снимались только агрегаты.
- Содержимое сообщений и PII не выгружались сознательно.

---

## 6. Приложения

- `docs/compliance/stage0-inventory.sql` — read-only инвентарь (23 секции).
- `docs/compliance/stage0-inventory.csv` — выгрузка production (gitignored).
- `docs/compliance/security-audit-2026-11-29.md` — исходные 24 пункта.
