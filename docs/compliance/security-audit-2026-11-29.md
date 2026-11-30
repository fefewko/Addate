# Аудит безопасности ADDate — 29.11.2026

**Режим:** только чтение. Код, БД, конфигурация, миграции и storage на момент аудита не изменялись.
**Версия:** `app.json` — `0.0.40`, коммит `db01042c`.
**Метод:** статический анализ клиента (React Native/Expo), SQL-миграций, RLS/грантов, Android-манифеста, конфигов, истории git и проверка секретов. Динамические тесты на устройстве не выполнялись.

> Документ предназначен для составления плана работ. Все пункты ниже имеют ID, приоритет, тип изменения и критерий готовности. Ни один пункт не применён.

---

## 1. Сводка

| Уровень | Кол-во | Темы |
|---|---:|---|
| **Высокий** | 5 | Обход взаимности в `matches`; публичный сигналинг звонков; трилатерация геолокации; публичные аватары; debug-подпись APK |
| **Средний** | 13 | `profile_cards` без блокировок; backup/AsyncStorage; PBKDF2 50k; auth/PKCE; утечка жалоб; произвольный `photo_url`; смена имени/даты рождения; Firebase-ключ; отсутствие forward secrecy; rate limiting; остаточный plaintext; удаление доказательств |
| **Низкий** | 6 | `report_attachments.storage_path`; push с именем отправителя; `SYSTEM_ALERT_WINDOW`/dev-client; `is_support`; `created_at`; legacy-разрешения |

Критических уязвимостей уровня «RCE / полный слив БД» не выявлено. Основные проблемы — **не в самом шифровании**, а в авторизации вокруг него: кто может создать «совпадение», позвонить, получить анкету/фото и определить местоположение.

---

## 2. Высокие риски

### H1. Любой пользователь может создать «совпадение» с кем угодно и писать без взаимности

**Где:**
- `supabase/migrations/20260919164719_local_baseline.sql:961-964` — INSERT-политика `matches`: только `auth.uid() = user_a`.
- `supabase/migrations/20260919164719_local_baseline.sql:820-823` — UPDATE-политика.
- `src/lib/matches.ts:20-66` — клиентский сценарий лайка.

**Что не так:** политика не проверяет:
- что `user_b` лайкнул в ответ;
- что между пользователями нет `blocks`;
- что `status` при INSERT равен `pending`;
- что `user_b` не `profile_hidden`/`profile_visible = false`.

`prevent_self_match` блокирует только лайк самому себе. `set_support_flag` не запрещает клиенту выставить `is_support = true`. INSERT-право таблицы позволяет задать любые колонки, включая `matched_at`, `is_support`, `last_message_preview`.

**Последствия:** обход согласия на мэтч. У жертвы в списке чатов появляется диалог с незнакомцем; можно писать (пока жертва не заблокировала), спамить, использовать как канал для фишинга/харассмента. Это ломает саму модель «взаимный лайк».

**Проверка:** authenticated-запрос `POST /rest/v1/matches` с телом `{ "user_a": "<me>", "user_b": "<victim>", "status": "matched" }`.

**Направление исправления:** перенести создание пары в `SECURITY DEFINER` RPC; на прямой INSERT разрешить только `status = 'pending'` (исключение — support-чат с админом); проверять `blocks` и взаимный лайк; запретить клиенту `is_support`, `last_message_preview`, `matched_at`.

---

### H2. Звонки: публичный сигналинг без авторизации, подписи и проверки блокировок

**Где:**
- `src/lib/callInvites.ts:40-58` — подписка на `rtc-invite-<userId>`, приём любого `invite` без проверки отправителя, мэтча и блокировки.
- `src/lib/rtcCall.ts:268-269`, `:548-549` — каналы `rtc-call-<callId>` и `rtc-invite-<peerId>` создаются как обычные broadcast-каналы, без `private: true`.
- `App.tsx:287-294` — автоматический `navigate('Call', ...)` по любому входящему invite.
- `src/lib/rtcCall.ts:294-324` — проверяется только `to === myId` и `from !== myId`; **нет** проверки `from === peerId`.
- `src/lib/rtcCall.ts:101-102` — `newCallId()` использует `Math.random()`.
- `src/lib/rtcCall.ts:94` — только `stun:stun.l.google.com:19302`, без TURN.

**Последствия:**
- **Спам-вызовы и DoS:** любой, кто знает `userId` (а он есть в ленте/чатах), может открыть жертве экран звонка.
- **Подмена личности:** `from` и `fromName` не подписаны; можно представиться «Поддержкой» или другим пользователем.
- **Перехват/срыв звонка:** зная `callId` (он раскрывается в публичном invite-канале), третья сторона может подписаться на `rtc-call-<callId>`, увидеть SDP/ICE (включая IP-адреса) и отправить `bye`, `answer` или `ice`.
- **Игнорирование блокировок:** заблокированный пользователь всё равно может звонить.

**Проверка:** с anon-ключом подписаться на `rtc-invite-<victimId>`; отправить `invite` с произвольными `from`/`fromName`; затем подписаться на `rtc-call-<callId>` и отправить `bye`.

**Направление исправления:**
1. Приватные Realtime-каналы (`private: true`) + RLS/authorization на `realtime.messages`, чтобы подписаться мог только владелец топика.
2. Либо подписанный invite-токен (HMAC/Ed25519) с коротким TTL, привязанный к `matchId`, `from`, `to`, `callId`.
3. Проверять, что `from` — участник `matchId`, что `matchId` принадлежит обоим и что блокировки нет.
4. Не открывать экран звонка автоматически: показывать входящий баннер с «Принять/Отклонить».
5. Отправлять `ready` только после явного принятия, а не при монтировании экрана.
6. `Crypto.randomUUID()` вместо `Math.random()`.
7. Rate limit на invites/звонки.
8. TURN — отдельно; он также скрывает IP от собеседника, но **не заменяет** авторизацию сигналинга.

---

### H3. Трилатерация местоположения через `nearby_profiles` и `feed_profiles`

**Где:**
- `supabase/migrations/20261116000000_privacy_settings.sql:181-203` — `nearby_profiles(viewer_lat, viewer_lng)` принимает координаты от клиента и возвращает расстояние до **всех** одобренных не скрытых анкет.
- `supabase/migrations/20261117000000_security_hardening.sql:676-698` — та же функция пересоздана без фильтра блокировок.
- `supabase/migrations/20260926000004_housekeeping.sql:39-65` — более ранняя версия **с** фильтром блокировок; при пересоздании фильтр потерян (регрессия).
- `supabase/migrations/20261116000000_privacy_settings.sql:215-290` — `feed_profiles` также принимает координаты и возвращает `distance_km`; `row_limit` не ограничен сверху.

**Что не так:** `profiles.latitude/longitude` отозваны из SELECT, но расстояние считается от **произвольной** точки, переданной клиентом. Любой authenticated-пользователь может вызвать функцию с тремя разными точками и вычислить координаты цели трилатерацией. `nearby_profiles` отдаёт всех за один вызов; `feed_profiles` можно вызвать с огромным `row_limit`.

Дополнительно `nearby_profiles`:
- не фильтрует `blocks` (регрессия);
- не фильтрует `profile_visible`;
- не ограничивает количество строк.

**Последствия:** раскрытие домашнего/рабочего адреса пользователя — критично для приложения знакомств и тем более для тематики восстановления.

**Проверка:** вызвать `rpc('nearby_profiles', { viewer_lat: ..., viewer_lng: ... })` из трёх точек и сравнить расстояния до одного `profile_id`.

**Направление исправления:**
- считать расстояние от `my_location()` на сервере, а не от координат клиента;
- округлять расстояние до 1–5 км или отдавать только «в радиусе N км»;
- вернуть фильтры `blocks` и `profile_visible`;
- ограничить `row_limit` (например, 50) и добавить rate limit;
- если `nearby_profiles` не используется клиентом — удалить.

---

### H4. Публичный bucket `avatars` обходит `show_photos` и `profile_hidden`

**Где:**
- `supabase/migrations/20261112000000_storage_avatars_policies.sql:20-21` — `avatars` создан с `public = true`.
- `src/lib/avatarUpload.ts:18-26` — путь `{userId}/avatar.<ext>`, затем `getPublicUrl`.
- `src/screens/Profile.tsx:185` — основное фото загружается как `avatar`.
- `src/screens/Feed.tsx:285-286`, `src/screens/AllUsers.tsx:1146-1147` — `photo_url` рендерится напрямую.

**Что не так:** `profile_cards` скрывает `photo_url` при `show_photos = false` или `profile_hidden = true`, но сам объект в публичном бакете остаётся доступен по предсказуемому пути:

```
https://<project>.supabase.co/storage/v1/object/public/avatars/<userId>/avatar.jpg
```

`userId` виден в ленте, чатах, `matches`, `messages`.

**Последствия:** «скрытые» фото фактически публичны; anyone может скачать аватар по id, даже если пользователь скрыл анкету. Для 18+ приложения это существенная утечка.

**Направление исправления:** сделать `avatars` приватным; хранить путь, а не публичный URL; выдавать short-lived signed URL после проверки `show_photos`, блокировки и/или наличия мэтча; рандомизировать имена файлов; не использовать `avatar` как фиксированное имя.

---

### H5. Release APK подписан debug-ключом

**Где:**
- `android/app/build.gradle:100-115` — `release { signingConfig signingConfigs.debug }`.
- `scripts/build-apk.js:217` — прямо пишет: «Подпись — отладочным ключом android/app/debug.keystore».

**Что не так:** debug-keystore стандартный (`storePassword 'android'`, alias `androiddebugkey`), его копия есть в шаблоне React Native/Expo. Это не секрет.

**Последствия:**
- любой может подписать APK тем же сертификатом; при прямой раздаче APK возможна подмена «обновления»;
- Google Play не примет debug-signed сборку;
- нет контроля владения ключом подписи и ротации.

**Направление исправления:** сгенерировать release-keystore, хранить в EAS/CI secrets, настроить `signingConfigs.release`; не распространять debug-signed APK. Если debug-signed сборка уже раздавалась — считать идентичность подписи скомпрометированной.

---

## 3. Средние риски

### M1. `profile_cards`: перечисление анкет, обход блокировок, раскрытие `is_admin`

**Где:** `supabase/migrations/20261116000000_privacy_settings.sql:66-134`.

View отдаёт **все** одобренные строки, без фильтра `blocks` и без `profile_visible`. При этом `is_admin` виден всем. `profile_hidden` маскирует поля, но сама строка и `id` остаются.

**Последствия:** любой authenticated-пользователь может выгрузить список всех одобренных анкет (включая `profile_visible = false`), узнать, кто админ, а заблокированный — прочитать карточку заблокировавшего по id. Вместе с H4 это даёт полный харвест профилей.

**Исправление:** добавить `NOT EXISTS (blocks ...)` и фильтр `profile_visible` (или ограничить выборку мэтчами); вынести `is_admin` в отдельный RPC `support_admin()` для `support.ts`; сохранить маскирование `profile_hidden`.

---

### M2. `allowBackup="true"` + сессия и ключи в AsyncStorage

**Где:**
- `android/app/src/main/AndroidManifest.xml:17` — `android:allowBackup="true"`.
- `src/lib/supabase.ts:18` — Supabase session storage = AsyncStorage.
- `src/lib/secureStorage.ts:84-99` — fallback в AsyncStorage при ошибке SecureStore.
- Нет `dataExtractionRules`/`fullBackupContent`.

**Последствия:** Android Auto Backup может выгрузить данные приложения в Google Drive. В AsyncStorage лежит refresh token Supabase, а при сбое SecureStore — приватный ключ E2EE/KEK в открытом виде. Восстановление на другом устройстве/аккаунте может привести к захвату сессии/ключей.

**Исправление:** `allowBackup="false"` либо `dataExtractionRules`, исключающие AsyncStorage/БД; ключи никогда не хранить в AsyncStorage; при восстановлении инвалидировать сессии.

---

### M3. `secureStorage`: plaintext-fallback, нет очистки при выходе, web = localStorage

**Где:**
- `src/lib/secureStorage.ts:84-99` — при ошибке SecureStore пишет в AsyncStorage.
- `src/lib/secureStorage.ts:51` — на web всегда AsyncStorage.
- `src/screens/Settings.tsx:79-83` — `signOut()` не удаляет приватный ключ/KEK.
- `src/lib/keyTrust.ts:96` — `forgetPeerKeys()` есть, но при выходе не вызывается.

**Последствия:** на устройствах без рабочего SecureStore приватный ключ лежит открыто; на общем устройстве после смены аккаунта остаются ключи предыдущего; на web ключи в `localStorage` доступны XSS и расширениям.

**Исправление:** fail closed — если SecureStore недоступен, не отправлять/не принимать E2EE-сообщения; очищать приватный ключ, KEK и peer-keys при выходе; для web использовать non-extractable `CryptoKey`/IndexedDB и строгий CSP, либо явно задокументировать риск.

---

### M4. PBKDF2 50 000 итераций для резервной копии ключа

**Где:** `src/lib/keyBackup.ts:39`, `:312`.

**Последствия:** при утечке `e2ee_key_backups` offline-подбор пароля/KEK дешевле. 50k ниже актуальных рекомендаций OWASP (≈210k для PBKDF2-HMAC-SHA512). Если пользователь переиспользует пароль аккаунта, это ослабляет и его.

**Исправление:** повысить до 210k+ (поле `iterations` уже хранится в payload, миграция не нужна); в перспективе — Argon2id через нативный модуль; rate limit на чтение бэкапа.

---

### M5. Аутентификация: implicit flow, только custom scheme, confirmation off, слабый пароль

**Где:**
- `src/lib/supabase.ts:16-22` — `flowType` не задан; auth-js по умолчанию использует `implicit` (проверено в `node_modules/@supabase/auth-js/dist/main/GoTrueClient.js:24`).
- `src/lib/webLinks.ts:51-52` — `addate://auth/callback`.
- `android/app/src/main/AndroidManifest.xml:29-35` — только custom scheme, без HTTPS App Links.
- `src/screens/AuthCallback.tsx:36` — `exchangeCodeForSession(code)`, то есть код рассчитан на PKCE.
- `supabase/config.toml:181` — `minimum_password_length = 6`.
- `supabase/config.toml:225` — `enable_confirmations = false`.
- `supabase/config.toml:227` — `secure_password_change = false`.

**Последствия:**
- токены/код идут через `addate://`, который может зарегистрировать другое приложение;
- возможен login CSRF через подсунутый `?code=`;
- email не подтверждается — можно регистрироваться на чужой адрес;
- украденная сессия может сменить пароль без повторной аутентификации;
- 6-символьный пароль слаб для аккаунта с E2EE-ключами.

**Исправление:** `flowType: 'pkce'`; HTTPS App Links + `assetlinks.json`; включить email confirmations; включить `secure_password_change`; минимум 10–12 символов + проверка strength; проверить allowlist redirect URL в production; прогнать подтверждение email end-to-end.

---

### M6. `reports` отдаёт жалобу обвиняемому

**Где:** `supabase/migrations/20260919164719_local_baseline.sql:929` — SELECT `auth.uid() = reporter_id OR auth.uid() = reported_id`.

**Последствия:** пользователь, на которого пожаловались, читает жалобу о себе, включая `reporter_id` и описание. Это риск мести и разрушает конфиденциальность модерации.

**Исправление:** SELECT только автору жалобы и админу; если обвиняемому нужен ответ — отдельное санитизированное view/RPC без личности заявителя.

---

### M7. `photo_url` — произвольный внешний URL

**Где:** `src/screens/Feed.tsx:285-286`, `src/screens/AllUsers.tsx:1146-1147` — `<Image source={{ uri: photo_url }} />`; `profiles` UPDATE разрешает менять `photo_url`.

**Последствия:** можно поставить внешний tracking-URL и получать IP/время просмотра; обходить модерацию изображений; подсовывать внешний контент.

**Исправление:** принимать только путь/URL своего `avatars`-бакета; хранить `photo_path` и подписывать; отклонять внешние схемы/хосты; модерировать загруженные изображения.

---

### M8. БД разрешает менять имя и дату рождения

**Где:**
- `supabase/migrations/20261117000000_security_hardening.sql:71-99` — триггер защищает только `is_admin`, `moderation_*`, `terms_accepted_at`.
- `supabase/migrations/20261116000000_privacy_settings.sql:317` — `GRANT UPDATE ON public.profiles`.
- `src/screens/ProfileSetup.tsx:219-224` — поля скрываются только на клиенте.

**Последствия:** правило «обычный пользователь не меняет имя/дату рождения» обходится прямым PostgREST-запросом. Дату можно менять в пределах 18–120 лет — не на несовершеннолетнего, но можно исказить возраст/имя (катфишинг).

**Исправление:** защитить `display_name`/`birth_date` в триггере (разрешить только первичную установку или смену через модерацию); либо отозвать колоночный UPDATE и сделать RPC для разрешённых полей.

---

### M9. Firebase Admin SDK private key в корне проекта

**Где:** `addate-firebase-adminsdk-fbsvc-b65d664302.json` — `type=service_account`, `project=addate`, `private_key` присутствует; `.gitignore:19`; в git **не** отслеживается (проверено `git ls-files`). Также есть `google-services.json`.

**Последствия:** ключ не в git, но лежит в рабочей папке. Копирование проекта, zip, бэкап, malware — и ключ утёк, что даёт Firebase Admin доступ. API-ключ в `google-services.json` может быть не ограничен.

**Исправление:** ротировать service-account ключ; хранить только в Supabase Edge Function secrets/secret manager; удалить локальные копии; добавить secret scanning/pre-commit; ограничить Firebase API key по package/SHA-1.

---

### M10. E2EE: нет forward secrecy и привязки конверта к отправителю/чату

**Где:** `src/lib/e2ee.ts:325-329` — `nacl.box` со статическими ключами, конверт `{v, nonce, ct}`; внутри зашифрованного текста нет `match_id`, `sender_id`, `created_at`. `src/lib/keyTrust.ts` — TOFU.

**Последствия:**
- компрометация долговременного приватного ключа расшифровывает **всю** историю (нет ratchet);
- вредоносный/скомпрометированный сервер может «отразить» шифртекст, поменяв `sender_id`, или переупорядочить сообщения;
- TOFU не защищает первый контакт.

**Исправление:** включать `match_id`, `sender_id`, `created_at` (или transcript hash) в аутентифицируемую часть payload и проверять при расшифровке; в перспективе — Double Ratchet/Signal; явно описать threat model (доверяем ли серверу метаданные/порядок).

---

### M11. Нет rate limiting на звонки, сообщения и жалобы

**Где:** `src/lib/callInvites.ts` — без throttle; `matches`/`messages`/`reports` INSERT защищены только RLS; rate limits Supabase Auth не покрывают PostgREST/Realtime.

**Последствия:** спам-звонки, флуд сообщениями, флуд жалобами, раздувание БД/storage, DoS.

**Исправление:** лимиты на пользователя/IP в Edge Functions или триггерах; private Realtime + лимиты; captcha на signup/reports при необходимости; мониторинг аномалий.

---

### M12. Остаточный plaintext в старых сообщениях и, возможно, в `chat-images`

**Где:** `supabase/migrations/20261119000000_e2ee_messages_hardening.sql:24` — `client_message_id` допускает NULL для старых строк; массового `UPDATE messages SET content = NULL` нет. `last_message_preview` для не-JSON контента может содержать plaintext (`delete_message`, строки 240-245).

**Последствия:** если в БД есть сообщения до E2EE, они лежат открытым текстом — нарушение требования «в БД только ciphertext». Старые объекты `chat-images` тоже могут быть незашифрованными.

**Исправление:** проверить `messages.content` на строки, не являющиеся `{"v":1,...}`; решить судьбу истории (обнулить/архивировать после уведомления); проверить `chat-images` и удалить/перешифровать legacy-файлы; обновить `last_message_preview`.

---

### M13. Удаление профиля каскадно уничтожает жалобы и переписку собеседника

**Где:** `supabase/migrations/20260919164719_local_baseline.sql:507-527` — `matches`/`messages` `ON DELETE CASCADE`; `:555-559` — `reports.reported_id ON DELETE CASCADE`.

**Последствия:** пользователь может удалить профиль и стереть жалобы на себя и историю переписки у собеседника — потеря доказательств для trust & safety, у жертвы пропадает история.

**Исправление:** soft-delete/анонимизация профиля; хранить `reports` и модерационные записи с tombstone; архивировать переписку для разборов; зафиксировать retention policy.

---

## 4. Низкие риски

### L1. `report_attachments.storage_path` не валидируется

**Где:** `supabase/migrations/20260919164719_local_baseline.sql:201-206` (таблица), `:890-892` (INSERT-политика), `20261117000000_security_hardening.sql:307-324` (SELECT storage).

INSERT проверяет только владельца жалобы, но не префикс пути. Можно вставить `storage_path` чужого объекта из `report-images` в свою жалобу и получить на него signed URL (если путь известен).

**Исправление:** CHECK/триггер `storage_path LIKE auth.uid()::text || '/%'`; либо выдавать путь только через RPC.

### L2. Push показывает имя отправителя на lock screen

**Где:** `supabase/migrations/20261115000000_push_direct_pg_net.sql:55` — `title = sender_name`, `body = 'Новое сообщение'`.

**Последствия:** на заблокированном экране видно имя отправителя и факт использования приложения. Для чувствительной тематики — нежелательно.

**Исправление:** generic title («Новое сообщение») или настройка «скрывать превью»; имя — только внутри приложения.

### L3. `SYSTEM_ALERT_WINDOW` и `expo-dev-client` в production

**Где:** `AndroidManifest.xml:7`; `package.json` — `expo-dev-client` в `dependencies`, не в `devDependencies`.

**Последствия:** лишнее разрешение на overlay и dev-инфраструктура в релизной сборке. В release dev-client обычно неактивен, но permission и код остаются.

**Исправление:** убрать `expo-dev-client` из production-зависимостей/сборки; пересобрать манифест без `SYSTEM_ALERT_WINDOW`.

### L4. `is_support` можно выставить с клиента

**Где:** `supabase/migrations/20261115000000_support_flag_auto.sql:28-54` — триггер только ставит `true`, если второй участник админ, но не запрещает `true` для не-админа.

**Последствия:** пока UI нигде не показывает `is_support`, эффект нулевой; но это латентный trust-флаг. Если появится бейдж «Поддержка», его можно подделать.

**Исправление:** в триггере при `is_support = true` требовать, чтобы второй участник был админом; иначе `false`.

### L5. `messages.created_at` задаётся клиентом

**Где:** таблица `messages` + table-level INSERT; триггера, принудительно ставящего `created_at = now()`, нет.

**Последствия:** можно подделать время сообщения и порядок в чате.

**Исправление:** BEFORE INSERT триггер `new.created_at := now()`; отозвать INSERT по колонке `created_at`.

### L6. Legacy-разрешения на внешнее хранилище

**Где:** `AndroidManifest.xml:5,9` — `READ/WRITE_EXTERNAL_STORAGE` с `maxSdkVersion=32`.

**Последствия:** для современного image picker не нужны; лишняя поверхность.

**Исправление:** удалить, если не используются; перейти на Photo Picker.

---

## 5. Что уже сделано хорошо

- **Секреты:** `service_role` в клиенте и истории git не найден; `.env` содержит только URL и публичный anon-ключ; Firebase-файлы не отслеживаются.
- **E2EE-конверт:** `nacl.box`, nonce из CSPRNG (`src/lib/e2ee.ts:325`), в БД пишется `{v, nonce, ct}`; plaintext-fallback в отправке нет.
- **Резервные копии ключей:** `e2ee_key_backups` с RLS «только своя строка»; бэкап зашифрован password-derived KEK.
- **Сообщения:** UPDATE на `content`/`image_path` отозван, разрешён только `read_at`; `delete_message()` проверяет участие и авторство.
- **Блокировки:** `messages` INSERT проверяет `blocks`; `feed_profiles` фильтрует blocks/visible/hidden и маскирует поля.
- **Приватность анкеты:** `profile_cards` маскирует `show_*` и `profile_hidden`; `my_profile()` отдаёт свою строку.
- **`moderation_note`:** чтение отозвано шагом 9.
- **`handle_new_user()`:** `search_path` исправлен.
- **Идемпотентность:** `client_message_id` + уникальный индекс; replay по nonce.
- **TOFU:** предупреждение при смене ключа и блокировка отправки.
- **Push:** тело без текста сообщения; баннер подавляется при активном приложении.
- **Триггеры согласий:** исправлены (`terms_accepted_at`).

---

## 6. Что не удалось проверить

1. **Edge Functions `telegram-*` и `delete-account`** — исходников в репозитории нет. Нельзя подтвердить проверку JWT, работу с `service_role`, отсутствие обхода авторизации.
2. **Production-настройки Supabase Auth** — `config.toml` описывает локальный стек; в панели могут быть другие `enable_confirmations`, password policy, redirect allowlist, rate limits.
3. **Фактическое состояние БД** — миграции применяются вручную; функции/политики могли разойтись с репозиторием (как было с `terms_accept_at`). Перед исправлениями нужно сверять `pg_get_functiondef`/`pg_policies`.
4. **Runtime push и реальные звонки** — нет Android-устройства в среде.
5. **Содержимое storage** — есть ли старые незашифрованные `chat-images`/plaintext-сообщения.
6. **Ограничения Firebase API key** и статус ротации service-account ключа.
7. **TURN** — не реализован; звонки между сетями не работают.

---

## 7. Чек-лист для плана работ

**Легенда типа изменения:**
- **SQL** — миграция, применять вручную через Supabase SQL Editor, отдельными идемпотентными транзакциями.
- **APK** — изменение клиента, нужна новая сборка.
- **Config** — панель Supabase / Android-манифест / EAS / CI.
- **Ops** — секреты, ротация, процессы, проверка данных.

**Правило порядка:** сначала SQL, затем APK; конфигурацию и секреты — до публикации сборки.

| ID | Приоритет | Область | Задача | Тип | Зависимости | Критерий готовности | Статус |
|---|---|---|---|---|---|---|---|
| H1 | P0 | `matches` | Запретить прямой INSERT со `status = 'matched'`; создание пары через RPC с проверкой взаимности и blocks | SQL + APK | — | Прямой INSERT с `matched` отклоняется; support-чат работает; лайк/мэтч проходят | Не начато |
| H2 | P0 | Звонки | Private Realtime + авторизация топиков; проверка `from`/`matchId`/blocks; отказ от авто-перехода; `ready` после принятия; `randomUUID`; rate limit | SQL + APK + Config | H1 (для проверки мэтча) | Посторонний не может подписаться на канал; invite без мэтча/с блокировкой отклоняется; спам-вызовы ограничены | Не начато |
| H3 | P0 | Геолокация | Убрать координаты клиента; считать от `my_location()`; округлять расстояние; вернуть blocks/visible; ограничить `row_limit` | SQL + APK | — | Трилатерация не даёт точных координат; заблокированные/скрытые не попадают в выдачу | Не начато |
| H4 | P0 | Аватары | Приватный bucket + signed URLs после проверки прав; либо рандомные пути | SQL + APK + Config | M1 (проверка прав) | Прямой публичный URL не работает; фото скрытого профиля недоступно | Не начато |
| H5 | P0 | Подпись APK | Release-keystore, EAS/CI secrets, `signingConfigs.release` | Config + Ops | — | Release APK подписан не debug-ключом; ключ не в git | Не начато |
| M1 | P1 | `profile_cards` | Добавить фильтры blocks/`profile_visible`; вынести `is_admin` в RPC | SQL + APK | H4 | Заблокированный не читает карточку; скрытые не перечисляются; support работает | Не начато |
| M2 | P1 | Backup | `allowBackup=false` или `dataExtractionRules`; не хранить ключи в AsyncStorage | Config + APK | M3 | Auto Backup не содержит сессию/ключи | Не начато |
| M3 | P1 | SecureStore | Fail closed при недоступности SecureStore; очистка ключей при выходе; web — non-extractable key/CSP | APK + Config | — | Без SecureStore E2EE не работает; после signOut ключей нет | Не начато |
| M4 | P1 | Key backup | PBKDF2 210k+; rate limit на чтение бэкапа | APK + SQL | — | Новые бэкапы с 210k+; старые читаются | Не начато |
| M5 | P1 | Auth | PKCE; HTTPS App Links; email confirmations; `secure_password_change`; password policy | Config + APK | — | Email-подтверждение работает; токены не ходят через custom scheme; пароль ≥10 | Не начато |
| M6 | P1 | Жалобы | SELECT только автор+админ; санитизированный ответ обвиняемому | SQL + APK | — | Обвиняемый не видит `reporter_id`/описание | Не начато |
| M7 | P1 | `photo_url` | Разрешить только свой bucket/путь; отклонять внешние URL | SQL + APK | H4 | Внешний URL не сохраняется/не рендерится | Не начато |
| M8 | P1 | Профиль | Защитить `display_name`/`birth_date` в триггере или RPC | SQL + APK | — | Прямой UPDATE этих полей отклоняется после первичной настройки | Не начато |
| M9 | P1 | Секреты | Ротировать Firebase Admin key; хранить в secrets; secret scanning; ограничить API key | Ops + Config | — | Локальной копии ключа нет; ключ ротирован; scanning включён | Не начато |
| M10 | P2 | E2EE | Привязка `match_id`/`sender_id`/`created_at` к payload; в перспективе ratchet | APK | — | Подмена отправителя/чата обнаруживается; threat model описан | Не начато |
| M11 | P1 | Rate limit | Лимиты на звонки/сообщения/жалобы | SQL + Config | H1, H2 | Превышение лимита отклоняется; есть мониторинг | Не начато |
| M12 | P1 | Legacy plaintext | Аудит `messages.content` и `chat-images`; обнулить/архивировать legacy | Ops + SQL | — | В БД нет plaintext-сообщений; legacy-файлы обработаны | Не начато |
| M13 | P2 | Удаление | Soft-delete/анонимизация; retention для reports/messages | SQL + APK + Ops | — | Удаление профиля не стирает жалобы/историю собеседника | Не начато |
| L1 | P2 | `report_attachments` | Валидация `storage_path` по префиксу `uid/` | SQL | — | Чужой путь вставить нельзя | Не начато |
| L2 | P2 | Push | Generic title или настройка скрытия превью | SQL + APK | — | На lock screen нет имени отправителя | Не начато |
| L3 | P2 | Android | Убрать `expo-dev-client` из production; убрать `SYSTEM_ALERT_WINDOW` | Config + APK | — | В release-манифесте нет overlay; dev-client не входит | Не начато |
| L4 | P2 | `is_support` | Триггер: `is_support = true` только если второй — админ | SQL | — | Клиент не может подделать support-флаг | Не начато |
| L5 | P2 | `created_at` | BEFORE INSERT `created_at := now()`; отозвать колонку | SQL | — | Клиент не задаёт время сообщения | Не начато |
| L6 | P2 | Android | Удалить legacy storage permissions, если не нужны | Config + APK | — | В манифесте нет лишних разрешений | Не начато |

---

## 8. Предлагаемый порядок работ

### Этап 0 — подготовка
- Сверить фактическое состояние production-БД с репозиторием: `pg_policies`, `pg_get_functiondef`, гранты.
- Зафиксировать текущий release-keystore и план ротации.
- Проверить, какие Edge Functions развёрнуты и где лежат их секреты.

### Этап 1 — P0 (до следующей раздачи APK)
1. H1 — `matches` через RPC.
2. H2 — авторизация звонков.
3. H3 — геолокация.
4. H4 — аватары.
5. H5 — release-подпись.

### Этап 2 — P1 (следующая миграция + APK)
6. M1–M8, M11, M12.
7. M9 — секреты (можно параллельно, не блокирует APK).

### Этап 3 — P2
8. M10, M13, L1–L6.

---

## 9. По TURN

TURN не реализован и в этом аудите не проверялся. Для безопасности он полезен: relay-кандидаты скрывают IP-адреса от собеседника (но не от TURN-сервера). Однако TURN **не закрывает H2** — публичный сигналинг и отсутствие проверки вызывающего. Решение о TURN (свой coturn на VPS или управляемый провайдер) принимается отдельно, до реализации.

---

## 10. Ссылки

- Предыдущий аудит: `docs/compliance/security-audit-2026-11-13.md`.
- E2EE-аудит: `docs/compliance/e2ee-audit-2026-11-13.md`.
- Ключевые миграции: `20260919164719_local_baseline.sql`, `20261116000000_privacy_settings.sql`, `20261117000000_security_hardening.sql`, `20261119000000_e2ee_messages_hardening.sql`, `20261113000000_e2ee_key_backup.sql`.
