// src/lib/cacheRepo.native.ts
//
// Локальный кеш для нативных платформ: expo-sqlite, зашифрованная база
// SQLCipher (expo-sqlite с useSQLCipher в app.json). У каждого пользователя
// своя база `addate-cache-<userId>.db` и свой 256-битный ключ в SecureStore.
// В базе нет plaintext переписки: сообщения хранятся ровно в том ciphertext,
// который вернул Supabase (или null после удаления).

import * as Crypto from 'expo-crypto';
import {
  deleteDatabaseAsync,
  openDatabaseAsync,
  type SQLiteDatabase,
} from 'expo-sqlite';
import { log } from './log';
import { deleteSecret, getSecret, setSecret } from './secureStorage';
import type {
  CachedBlockRow,
  CachedFeedEntry,
  CachedIncomingLike,
  CachedMatchRow,
  CachedMessageRow,
  CachedProfileRow,
  CacheRepository,
  FeedKind,
} from './cacheTypes';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS profile_cards (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feed_items (
  kind TEXT NOT NULL,
  position INTEGER NOT NULL,
  profile_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (kind, position)
);
CREATE INDEX IF NOT EXISTS idx_feed_items_kind ON feed_items(kind, position);

CREATE TABLE IF NOT EXISTS my_profile (
  user_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  user_a TEXT NOT NULL,
  user_b TEXT NOT NULL,
  status TEXT,
  matched_at TEXT,
  last_message_at TEXT,
  last_message_preview TEXT,
  created_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY,
  blocker_id TEXT NOT NULL,
  blocked_id TEXT NOT NULL,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS incoming_likes (
  match_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS peer_keys (
  user_id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  content TEXT,
  image_path TEXT,
  created_at TEXT NOT NULL,
  client_message_id TEXT,
  deleted_at TEXT,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_match ON messages(match_id, created_at, id);

CREATE TABLE IF NOT EXISTS hidden_messages (
  message_id TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS unread_matches (
  match_id TEXT PRIMARY KEY
);
`;

const dbPromises = new Map<string, Promise<SQLiteDatabase | null>>();

const dbName = (userId: string) => `addate-cache-${userId.replace(/[^A-Za-z0-9_-]/g, '_')}.db`;
const keySecretName = (userId: string) => `cache:sqlcipher:${userId}`;

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

async function obtainKey(userId: string): Promise<{ key: string; fresh: boolean }> {
  try {
    const stored = await getSecret(keySecretName(userId));
    if (stored && /^[0-9a-f]{64}$/i.test(stored)) {
      return { key: stored.toLowerCase(), fresh: false };
    }
  } catch (e) {
    log.warn('Кеш: не удалось прочитать ключ базы, пересоздаём:', e);
  }
  const key = toHex(await Crypto.getRandomBytesAsync(32));
  await setSecret(keySecretName(userId), key);
  return { key, fresh: true };
}

async function migrate(db: SQLiteDatabase): Promise<void> {
  await db.execAsync(SCHEMA);
}

async function openEncrypted(
  name: string,
  key: string
): Promise<SQLiteDatabase> {
  const db = await openDatabaseAsync(name);
  try {
    // Ключ задаётся ДО первого обращения к файлу базы.
    await db.execAsync(`PRAGMA key = "x'${key}'";`);
    try {
      await db.execAsync('PRAGMA cipher_memory_security = ON;');
    } catch {
      // Не все сборки SQLCipher знают этот pragma — не критично.
    }
    // Проверка ключа: при неверном ключе/битом файле запрос упадёт.
    await db.getFirstAsync<{ c: number }>('SELECT count(*) AS c FROM sqlite_master');
    await db.execAsync('PRAGMA journal_mode = WAL;');
    await db.execAsync('PRAGMA foreign_keys = ON;');
    await migrate(db);
    return db;
  } catch (e) {
    await db.closeAsync().catch(() => {});
    throw e;
  }
}

async function getDb(userId: string): Promise<SQLiteDatabase | null> {
  const existing = dbPromises.get(userId);
  if (existing) return existing;

  const promise = (async (): Promise<SQLiteDatabase | null> => {
    const name = dbName(userId);
    try {
      let { key, fresh } = await obtainKey(userId);
      if (fresh) {
        await deleteDatabaseAsync(name).catch(() => undefined);
      }
      try {
        return await openEncrypted(name, key);
      } catch (firstError) {
        // Ключ потерян / база повреждена: старый кеш удаляем и открываем
        // новый файл. Это безопасно — кеш всегда восстанавливается с сервера.
        log.warn('Кеш: не удалось открыть зашифрованную БД, пересоздаём:', firstError);
        await deleteSecret(keySecretName(userId));
        await deleteDatabaseAsync(name).catch(() => undefined);
        const rotated = await obtainKey(userId);
        await deleteDatabaseAsync(name).catch(() => undefined);
        return await openEncrypted(name, rotated.key);
      }
    } catch (e) {
      log.warn('Кеш: локальная БД недоступна:', e);
      dbPromises.delete(userId);
      return null;
    }
  })();

  dbPromises.set(userId, promise);
  return promise;
}

async function withDb<T>(
  userId: string,
  fallback: T,
  fn: (db: SQLiteDatabase) => Promise<T>
): Promise<T> {
  const db = await getDb(userId);
  if (!db) return fallback;
  return fn(db);
}

function parseProfile(payload: string, fallbackId?: string): CachedProfileRow | null {
  try {
    const parsed = JSON.parse(payload) as CachedProfileRow;
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.id && fallbackId) parsed.id = fallbackId;
    return parsed;
  } catch {
    return null;
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

const MESSAGE_COLUMNS =
  'id, match_id, sender_id, content, image_path, created_at, client_message_id, deleted_at, read_at';

function normalizeMessage(row: CachedMessageRow): CachedMessageRow {
  const deleted = row.deleted_at ?? null;
  return {
    id: row.id,
    match_id: row.match_id,
    sender_id: row.sender_id,
    content: deleted ? null : row.content ?? null,
    image_path: deleted ? null : row.image_path ?? null,
    created_at: row.created_at,
    client_message_id: row.client_message_id ?? null,
    deleted_at: deleted,
    read_at: row.read_at ?? null,
  };
}

export const cacheRepo: CacheRepository = {
  async getFeedItems(userId: string, kind: FeedKind): Promise<CachedFeedEntry[]> {
    return withDb(userId, [], async (db) => {
      const rows = await db.getAllAsync<{ profile_id: string; payload: string }>(
        'SELECT profile_id, payload FROM feed_items WHERE kind = ? ORDER BY position ASC',
        [kind]
      );
      const result: CachedFeedEntry[] = [];
      for (const row of rows) {
        const payload = parseProfile(row.payload, row.profile_id);
        if (payload) result.push({ profileId: row.profile_id, payload });
      }
      return result;
    });
  },

  async replaceFeedItems(
    userId: string,
    kind: FeedKind,
    items: CachedFeedEntry[]
  ): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      const now = new Date().toISOString();
      await db.runAsync('DELETE FROM feed_items WHERE kind = ?', [kind]);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        await db.runAsync(
          'INSERT INTO feed_items (kind, position, profile_id, payload, updated_at) VALUES (?, ?, ?, ?, ?)',
          [kind, i, item.profileId, JSON.stringify(item.payload), now]
        );
      }
    });
  },

  async appendFeedItems(
    userId: string,
    kind: FeedKind,
    startPosition: number,
    items: CachedFeedEntry[]
  ): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      const now = new Date().toISOString();
      await db.runAsync('DELETE FROM feed_items WHERE kind = ? AND position >= ?', [
        kind,
        startPosition,
      ]);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        await db.runAsync(
          'INSERT INTO feed_items (kind, position, profile_id, payload, updated_at) VALUES (?, ?, ?, ?, ?)',
          [kind, startPosition + i, item.profileId, JSON.stringify(item.payload), now]
        );
      }
    });
  },

  async removeFeedItem(userId: string, kind: FeedKind, profileId: string): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      const rows = await db.getAllAsync<{
        profile_id: string;
        payload: string;
        updated_at: string;
      }>(
        'SELECT profile_id, payload, updated_at FROM feed_items WHERE kind = ? ORDER BY position ASC',
        [kind]
      );
      if (!rows.some((row) => row.profile_id === profileId)) return;

      // После удаления пересобираем позиции подряд: appendFeedItems и
      // loadMore ориентируются на длину списка как на следующую позицию.
      const remaining = rows.filter((row) => row.profile_id !== profileId);
      await db.runAsync('DELETE FROM feed_items WHERE kind = ?', [kind]);
      for (let i = 0; i < remaining.length; i++) {
        const row = remaining[i];
        await db.runAsync(
          'INSERT INTO feed_items (kind, position, profile_id, payload, updated_at) VALUES (?, ?, ?, ?, ?)',
          [kind, i, row.profile_id, row.payload, row.updated_at]
        );
      }
    });
  },

  async cacheProfileCards(userId: string, cards: CachedProfileRow[]): Promise<void> {
    if (cards.length === 0) return;
    await withDb(userId, undefined, async (db) => {
      const now = new Date().toISOString();
      for (const card of cards) {
        if (!card?.id) continue;
        const existing = await db.getFirstAsync<{ payload: string }>(
          'SELECT payload FROM profile_cards WHERE id = ?',
          [card.id]
        );
        let merged: CachedProfileRow = card;
        if (existing) {
          const old = parseProfile(existing.payload, card.id);
          // Частичные выборки (например, только имя и фото в ChatList) не должны
          // затирать полную анкету из ProfileDetail/ленты.
          if (old) merged = { ...old, ...card };
        }
        await db.runAsync(
          'INSERT INTO profile_cards (id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at',
          [card.id, JSON.stringify(merged), now]
        );
      }
    });
  },

  async getProfileCard(userId: string, id: string): Promise<CachedProfileRow | null> {
    return withDb(userId, null, async (db) => {
      const row = await db.getFirstAsync<{ payload: string }>(
        'SELECT payload FROM profile_cards WHERE id = ?',
        [id]
      );
      return row ? parseProfile(row.payload, id) : null;
    });
  },

  async getProfileCards(
    userId: string,
    ids: string[]
  ): Promise<Record<string, CachedProfileRow>> {
    if (ids.length === 0) return {};
    return withDb(userId, {}, async (db) => {
      const result: Record<string, CachedProfileRow> = {};
      for (const part of chunk(Array.from(new Set(ids)), 400)) {
        const rows = await db.getAllAsync<{ id: string; payload: string }>(
          `SELECT id, payload FROM profile_cards WHERE id IN (${placeholders(part.length)})`,
          part
        );
        for (const row of rows) {
          const parsed = parseProfile(row.payload, row.id);
          if (parsed) result[row.id] = parsed;
        }
      }
      return result;
    });
  },

  async getMyProfile(userId: string): Promise<Record<string, unknown> | null> {
    return withDb(userId, null, async (db) => {
      const row = await db.getFirstAsync<{ payload: string }>(
        'SELECT payload FROM my_profile WHERE user_id = ?',
        [userId]
      );
      if (!row) return null;
      try {
        const parsed = JSON.parse(row.payload) as unknown;
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    });
  },

  async setMyProfile(userId: string, profile: Record<string, unknown>): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync(
        'INSERT INTO my_profile (user_id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at',
        [userId, JSON.stringify(profile), new Date().toISOString()]
      );
    });
  },

  async cacheMatches(userId: string, rows: CachedMatchRow[]): Promise<void> {
    if (rows.length === 0) return;
    await withDb(userId, undefined, async (db) => {
      const now = new Date().toISOString();
      for (const row of rows) {
        if (!row?.id) continue;
        await db.runAsync(
          `INSERT INTO matches (id, user_a, user_b, status, matched_at, last_message_at, last_message_preview, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             user_a = excluded.user_a,
             user_b = excluded.user_b,
             status = COALESCE(excluded.status, matches.status),
             matched_at = COALESCE(excluded.matched_at, matches.matched_at),
             last_message_at = COALESCE(excluded.last_message_at, matches.last_message_at),
             last_message_preview = COALESCE(excluded.last_message_preview, matches.last_message_preview),
             created_at = COALESCE(excluded.created_at, matches.created_at),
             updated_at = excluded.updated_at`,
          [
            row.id,
            row.user_a,
            row.user_b,
            row.status ?? null,
            row.matched_at ?? null,
            row.last_message_at ?? null,
            row.last_message_preview ?? null,
            row.created_at ?? null,
            now,
          ]
        );
      }
    });
  },

  async getMatches(userId: string, myId: string): Promise<CachedMatchRow[]> {
    return withDb(userId, [], async (db) => {
      return db.getAllAsync<CachedMatchRow>(
        `SELECT id, user_a, user_b, status, matched_at, last_message_at, last_message_preview, created_at
         FROM matches WHERE user_a = ? OR user_b = ?`,
        [myId, myId]
      );
    });
  },

  async updateMatchStatus(
    userId: string,
    matchId: string,
    status: string,
    matchedAt?: string | null
  ): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync(
        'UPDATE matches SET status = ?, matched_at = COALESCE(?, matched_at), updated_at = ? WHERE id = ?',
        [status, matchedAt ?? null, new Date().toISOString(), matchId]
      );
    });
  },

  async removeMatch(userId: string, matchId: string): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync('DELETE FROM matches WHERE id = ?', [matchId]);
    });
  },

  async cacheBlocks(userId: string, blocks: CachedBlockRow[]): Promise<void> {
    if (blocks.length === 0) return;
    await withDb(userId, undefined, async (db) => {
      for (const block of blocks) {
        if (!block?.id) continue;
        await db.runAsync(
          `INSERT INTO blocks (id, blocker_id, blocked_id, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET blocker_id = excluded.blocker_id, blocked_id = excluded.blocked_id, created_at = excluded.created_at`,
          [block.id, block.blocker_id, block.blocked_id, block.created_at ?? null]
        );
      }
    });
  },

  async removeBlock(userId: string, blockId: string): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync('DELETE FROM blocks WHERE id = ?', [blockId]);
    });
  },

  async getBlocks(userId: string, myId: string): Promise<CachedBlockRow[]> {
    return withDb(userId, [], async (db) => {
      return db.getAllAsync<CachedBlockRow>(
        'SELECT id, blocker_id, blocked_id, created_at FROM blocks WHERE blocker_id = ? OR blocked_id = ?',
        [myId, myId]
      );
    });
  },

  async replaceIncomingLikes(userId: string, likes: CachedIncomingLike[]): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync('DELETE FROM incoming_likes');
      for (let i = 0; i < likes.length; i++) {
        const like = likes[i];
        await db.runAsync(
          'INSERT INTO incoming_likes (match_id, user_id, position, created_at) VALUES (?, ?, ?, ?)',
          [like.matchId, like.userId, i, like.createdAt ?? null]
        );
      }
    });
  },

  async getIncomingLikes(userId: string): Promise<CachedIncomingLike[]> {
    return withDb(userId, [], async (db) => {
      const rows = await db.getAllAsync<{
        match_id: string;
        user_id: string;
        created_at: string | null;
      }>('SELECT match_id, user_id, created_at FROM incoming_likes ORDER BY position ASC');
      return rows.map((r) => ({
        matchId: r.match_id,
        userId: r.user_id,
        createdAt: r.created_at,
      }));
    });
  },

  async removeIncomingLike(userId: string, matchId: string): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync('DELETE FROM incoming_likes WHERE match_id = ?', [matchId]);
    });
  },

  async cachePeerKeys(userId: string, keys: Record<string, string>): Promise<void> {
    const entries = Object.entries(keys).filter(([id, key]) => !!id && !!key);
    if (entries.length === 0) return;
    await withDb(userId, undefined, async (db) => {
      for (const [id, publicKey] of entries) {
        await db.runAsync(
          'INSERT INTO peer_keys (user_id, public_key) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET public_key = excluded.public_key',
          [id, publicKey]
        );
      }
    });
  },

  async getPeerKeys(userId: string, ids: string[]): Promise<Record<string, string>> {
    if (ids.length === 0) return {};
    return withDb(userId, {}, async (db) => {
      const result: Record<string, string> = {};
      for (const part of chunk(Array.from(new Set(ids)), 400)) {
        const rows = await db.getAllAsync<{ user_id: string; public_key: string }>(
          `SELECT user_id, public_key FROM peer_keys WHERE user_id IN (${placeholders(part.length)})`,
          part
        );
        for (const row of rows) result[row.user_id] = row.public_key;
      }
      return result;
    });
  },

  async cacheMessages(userId: string, rows: CachedMessageRow[]): Promise<void> {
    if (rows.length === 0) return;
    await withDb(userId, undefined, async (db) => {
      for (const raw of rows) {
        if (!raw?.id || !raw.match_id) continue;
        const row = normalizeMessage(raw);
        await db.runAsync(
          `INSERT INTO messages (${MESSAGE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             match_id = excluded.match_id,
             sender_id = excluded.sender_id,
             content = CASE WHEN COALESCE(messages.deleted_at, excluded.deleted_at) IS NOT NULL THEN NULL ELSE excluded.content END,
             image_path = CASE WHEN COALESCE(messages.deleted_at, excluded.deleted_at) IS NOT NULL THEN NULL ELSE excluded.image_path END,
             created_at = excluded.created_at,
             client_message_id = COALESCE(excluded.client_message_id, messages.client_message_id),
             deleted_at = COALESCE(excluded.deleted_at, messages.deleted_at),
             read_at = COALESCE(excluded.read_at, messages.read_at)`,
          [
            row.id,
            row.match_id,
            row.sender_id,
            row.content,
            row.image_path,
            row.created_at,
            row.client_message_id ?? null,
            row.deleted_at ?? null,
            row.read_at ?? null,
          ]
        );
      }
    });
  },

  async getMessages(userId: string, matchId: string): Promise<CachedMessageRow[]> {
    return withDb(userId, [], async (db) => {
      return db.getAllAsync<CachedMessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages
         WHERE match_id = ? AND id NOT IN (SELECT message_id FROM hidden_messages)
         ORDER BY created_at ASC, id ASC`,
        [matchId]
      );
    });
  },

  async getLastMessages(
    userId: string,
    matchIds: string[]
  ): Promise<Record<string, CachedMessageRow>> {
    if (matchIds.length === 0) return {};
    return withDb(userId, {}, async (db) => {
      const result: Record<string, CachedMessageRow> = {};
      for (const part of chunk(Array.from(new Set(matchIds)), 400)) {
        const rows = await db.getAllAsync<CachedMessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM (
             SELECT ${MESSAGE_COLUMNS},
                    ROW_NUMBER() OVER (PARTITION BY match_id ORDER BY created_at DESC, id DESC) AS rn
             FROM messages
             WHERE match_id IN (${placeholders(part.length)})
               AND id NOT IN (SELECT message_id FROM hidden_messages)
           ) WHERE rn = 1`,
          part
        );
        for (const row of rows) result[row.match_id] = row;
      }
      return result;
    });
  },

  async markMessagesRead(
    userId: string,
    matchId: string,
    myId: string,
    readAt: string
  ): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync(
        'UPDATE messages SET read_at = ? WHERE match_id = ? AND sender_id != ? AND read_at IS NULL',
        [readAt, matchId, myId]
      );
    });
  },

  async markMessageDeleted(userId: string, id: string, deletedAt: string): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync(
        'UPDATE messages SET deleted_at = ?, content = NULL, image_path = NULL WHERE id = ?',
        [deletedAt, id]
      );
    });
  },

  async removeMessage(userId: string, id: string): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync('DELETE FROM messages WHERE id = ?', [id]);
    });
  },

  async hideMessage(userId: string, id: string): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync('DELETE FROM messages WHERE id = ?', [id]);
      await db.runAsync('INSERT OR IGNORE INTO hidden_messages (message_id) VALUES (?)', [id]);
    });
  },

  async rememberHiddenMessages(userId: string, messageIds: string[]): Promise<void> {
    if (messageIds.length === 0) return;
    await withDb(userId, undefined, async (db) => {
      for (const id of messageIds) {
        await db.runAsync('INSERT OR IGNORE INTO hidden_messages (message_id) VALUES (?)', [id]);
      }
      for (const part of chunk(Array.from(new Set(messageIds)), 400)) {
        await db.runAsync(
          `DELETE FROM messages WHERE id IN (${placeholders(part.length)})`,
          part
        );
      }
    });
  },

  async getHiddenMessageIds(userId: string): Promise<string[]> {
    return withDb(userId, [], async (db) => {
      const rows = await db.getAllAsync<{ message_id: string }>(
        'SELECT message_id FROM hidden_messages'
      );
      return rows.map((r) => r.message_id);
    });
  },

  async clearMessages(userId: string): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync('DELETE FROM messages');
    });
  },

  async setUnreadMatches(userId: string, matchIds: string[]): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync('DELETE FROM unread_matches');
      for (const id of Array.from(new Set(matchIds))) {
        await db.runAsync('INSERT OR IGNORE INTO unread_matches (match_id) VALUES (?)', [id]);
      }
    });
  },

  async getUnreadMatches(userId: string): Promise<string[]> {
    return withDb(userId, [], async (db) => {
      const rows = await db.getAllAsync<{ match_id: string }>(
        'SELECT match_id FROM unread_matches'
      );
      return rows.map((r) => r.match_id);
    });
  },

  async clearUnreadMatch(userId: string, matchId: string): Promise<void> {
    await withDb(userId, undefined, async (db) => {
      await db.runAsync('DELETE FROM unread_matches WHERE match_id = ?', [matchId]);
    });
  },

  async clearUserCache(userId: string): Promise<void> {
    const promise = dbPromises.get(userId);
    dbPromises.delete(userId);
    if (promise) {
      try {
        const db = await promise;
        if (db) await db.closeAsync().catch(() => undefined);
      } catch {
        // База могла не открыться — файл всё равно попробуем удалить.
      }
    }
    const name = dbName(userId);
    try {
      await deleteDatabaseAsync(name);
    } catch {
      // Файла могло не быть.
    }
    await deleteSecret(keySecretName(userId)).catch(() => undefined);
  },
};
