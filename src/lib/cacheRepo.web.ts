// src/lib/cacheRepo.web.ts
//
// Веб-фолбэк локального кеша. На вебе нет expo-sqlite (SQLCipher требует
// нативной сборки), поэтому данные лежат в AsyncStorage (localStorage) под
// ключом конкретного пользователя. Состав и семантика те же, что у нативной
// SQLite-базы; сообщения, как и на сервере, хранятся только как ciphertext.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { log } from './log';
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

type WebCacheState = {
  version: 1;
  feed: Record<string, CachedFeedEntry[]>;
  profileCards: Record<string, CachedProfileRow>;
  myProfile: Record<string, unknown> | null;
  matches: Record<string, CachedMatchRow>;
  blocks: Record<string, CachedBlockRow>;
  incomingLikes: CachedIncomingLike[];
  peerKeys: Record<string, string>;
  messages: Record<string, CachedMessageRow>;
  hidden: string[];
  unread: string[];
};

function emptyState(): WebCacheState {
  return {
    version: 1,
    feed: {},
    profileCards: {},
    myProfile: null,
    matches: {},
    blocks: {},
    incomingLikes: [],
    peerKeys: {},
    messages: {},
    hidden: [],
    unread: [],
  };
}

function normalizeState(raw: unknown): WebCacheState {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return base;
  const value = raw as Partial<WebCacheState>;
  return {
    version: 1,
    feed: value.feed && typeof value.feed === 'object' ? value.feed : {},
    profileCards:
      value.profileCards && typeof value.profileCards === 'object' ? value.profileCards : {},
    myProfile:
      value.myProfile && typeof value.myProfile === 'object' ? value.myProfile : null,
    matches: value.matches && typeof value.matches === 'object' ? value.matches : {},
    blocks: value.blocks && typeof value.blocks === 'object' ? value.blocks : {},
    incomingLikes: Array.isArray(value.incomingLikes) ? value.incomingLikes : [],
    peerKeys: value.peerKeys && typeof value.peerKeys === 'object' ? value.peerKeys : {},
    messages: value.messages && typeof value.messages === 'object' ? value.messages : {},
    hidden: Array.isArray(value.hidden) ? value.hidden : [],
    unread: Array.isArray(value.unread) ? value.unread : [],
  };
}

const storageKey = (userId: string) => `addate:cache:web:v1:${userId}`;

const statePromises = new Map<string, Promise<WebCacheState>>();
const saveQueues = new Map<string, Promise<void>>();

function loadState(userId: string): Promise<WebCacheState> {
  const existing = statePromises.get(userId);
  if (existing) return existing;
  const promise = AsyncStorage.getItem(storageKey(userId))
    .then((raw) => {
      if (!raw) return emptyState();
      try {
        return normalizeState(JSON.parse(raw));
      } catch {
        return emptyState();
      }
    })
    .catch((e) => {
      log.warn('Кеш (web): не удалось прочитать хранилище:', e);
      return emptyState();
    });
  statePromises.set(userId, promise);
  return promise;
}

async function persist(userId: string, state: WebCacheState): Promise<void> {
  const snapshot = JSON.stringify(state);
  const previous = saveQueues.get(userId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => AsyncStorage.setItem(storageKey(userId), snapshot))
    .catch((e) => {
      log.warn('Кеш (web): не удалось сохранить:', e);
    });
  saveQueues.set(userId, next);
  return next;
}

function compareAsc(a: CachedMessageRow, b: CachedMessageRow): number {
  const byTime = a.created_at.localeCompare(b.created_at);
  return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
}

async function read<T>(userId: string, fn: (state: WebCacheState) => T): Promise<T> {
  const state = await loadState(userId);
  return fn(state);
}

async function write<T>(
  userId: string,
  fn: (state: WebCacheState) => T
): Promise<T> {
  const state = await loadState(userId);
  const result = fn(state);
  await persist(userId, state);
  return result;
}

export const cacheRepo: CacheRepository = {
  async getFeedItems(userId: string, kind: FeedKind): Promise<CachedFeedEntry[]> {
    return read(userId, (state) => {
      const items = state.feed[kind] ?? [];
      return items.map((item) => ({
        profileId: item.profileId,
        payload: { ...item.payload },
      }));
    });
  },

  async replaceFeedItems(
    userId: string,
    kind: FeedKind,
    items: CachedFeedEntry[]
  ): Promise<void> {
    await write(userId, (state) => {
      state.feed[kind] = items.map((item) => ({
        profileId: item.profileId,
        payload: { ...item.payload },
      }));
    });
  },

  async appendFeedItems(
    userId: string,
    kind: FeedKind,
    startPosition: number,
    items: CachedFeedEntry[]
  ): Promise<void> {
    await write(userId, (state) => {
      const prev = state.feed[kind] ?? [];
      const next = prev.slice(0, startPosition);
      for (const item of items) {
        next.push({ profileId: item.profileId, payload: { ...item.payload } });
      }
      state.feed[kind] = next;
    });
  },

  async removeFeedItem(userId: string, kind: FeedKind, profileId: string): Promise<void> {
    await write(userId, (state) => {
      const prev = state.feed[kind] ?? [];
      state.feed[kind] = prev.filter((item) => item.profileId !== profileId);
    });
  },

  async cacheProfileCards(userId: string, cards: CachedProfileRow[]): Promise<void> {
    if (cards.length === 0) return;
    await write(userId, (state) => {
      for (const card of cards) {
        if (!card?.id) continue;
        const existing = state.profileCards[card.id];
        state.profileCards[card.id] = { ...(existing ?? {}), ...card };
      }
    });
  },

  async getProfileCard(userId: string, id: string): Promise<CachedProfileRow | null> {
    return read(userId, (state) => {
      const card = state.profileCards[id];
      return card ? { ...card } : null;
    });
  },

  async getProfileCards(
    userId: string,
    ids: string[]
  ): Promise<Record<string, CachedProfileRow>> {
    if (ids.length === 0) return {};
    return read(userId, (state) => {
      const result: Record<string, CachedProfileRow> = {};
      for (const id of new Set(ids)) {
        const card = state.profileCards[id];
        if (card) result[id] = { ...card };
      }
      return result;
    });
  },

  async getMyProfile(userId: string): Promise<Record<string, unknown> | null> {
    return read(userId, (state) =>
      state.myProfile ? { ...state.myProfile } : null
    );
  },

  async setMyProfile(userId: string, profile: Record<string, unknown>): Promise<void> {
    await write(userId, (state) => {
      state.myProfile = { ...profile };
    });
  },

  async cacheMatches(userId: string, rows: CachedMatchRow[]): Promise<void> {
    if (rows.length === 0) return;
    await write(userId, (state) => {
      for (const row of rows) {
        if (!row?.id) continue;
        const prev = state.matches[row.id];
        state.matches[row.id] = prev
          ? {
              ...prev,
              ...row,
              status: row.status ?? prev.status,
              matched_at: row.matched_at ?? prev.matched_at,
              last_message_at: row.last_message_at ?? prev.last_message_at,
              last_message_preview: row.last_message_preview ?? prev.last_message_preview,
              created_at: row.created_at ?? prev.created_at,
            }
          : { ...row };
      }
    });
  },

  async getMatches(userId: string, myId: string): Promise<CachedMatchRow[]> {
    return read(userId, (state) =>
      Object.values(state.matches)
        .filter((m) => m.user_a === myId || m.user_b === myId)
        .map((m) => ({ ...m }))
    );
  },

  async updateMatchStatus(
    userId: string,
    matchId: string,
    status: string,
    matchedAt?: string | null
  ): Promise<void> {
    await write(userId, (state) => {
      const match = state.matches[matchId];
      if (!match) return;
      state.matches[matchId] = {
        ...match,
        status,
        matched_at: matchedAt ?? match.matched_at ?? null,
      };
    });
  },

  async removeMatch(userId: string, matchId: string): Promise<void> {
    await write(userId, (state) => {
      delete state.matches[matchId];
    });
  },

  async cacheBlocks(userId: string, blocks: CachedBlockRow[]): Promise<void> {
    if (blocks.length === 0) return;
    await write(userId, (state) => {
      for (const block of blocks) {
        if (!block?.id) continue;
        const prev = state.blocks[block.id];
        state.blocks[block.id] = prev
          ? { ...prev, ...block, created_at: block.created_at ?? prev.created_at }
          : { ...block };
      }
    });
  },

  async removeBlock(userId: string, blockId: string): Promise<void> {
    await write(userId, (state) => {
      delete state.blocks[blockId];
    });
  },

  async getBlocks(userId: string, myId: string): Promise<CachedBlockRow[]> {
    return read(userId, (state) =>
      Object.values(state.blocks)
        .filter((b) => b.blocker_id === myId || b.blocked_id === myId)
        .map((b) => ({ ...b }))
    );
  },

  async replaceIncomingLikes(userId: string, likes: CachedIncomingLike[]): Promise<void> {
    await write(userId, (state) => {
      state.incomingLikes = likes.map((like) => ({ ...like }));
    });
  },

  async getIncomingLikes(userId: string): Promise<CachedIncomingLike[]> {
    return read(userId, (state) => state.incomingLikes.map((like) => ({ ...like })));
  },

  async removeIncomingLike(userId: string, matchId: string): Promise<void> {
    await write(userId, (state) => {
      state.incomingLikes = state.incomingLikes.filter((like) => like.matchId !== matchId);
    });
  },

  async cachePeerKeys(userId: string, keys: Record<string, string>): Promise<void> {
    await write(userId, (state) => {
      for (const [id, key] of Object.entries(keys)) {
        if (id && key) state.peerKeys[id] = key;
      }
    });
  },

  async getPeerKeys(userId: string, ids: string[]): Promise<Record<string, string>> {
    if (ids.length === 0) return {};
    return read(userId, (state) => {
      const result: Record<string, string> = {};
      for (const id of new Set(ids)) {
        if (state.peerKeys[id]) result[id] = state.peerKeys[id];
      }
      return result;
    });
  },

  async cacheMessages(userId: string, rows: CachedMessageRow[]): Promise<void> {
    if (rows.length === 0) return;
    await write(userId, (state) => {
      for (const raw of rows) {
        if (!raw?.id || !raw.match_id) continue;
        if (state.hidden.includes(raw.id)) continue;
        const prev = state.messages[raw.id];
        const deletedAt = raw.deleted_at ?? prev?.deleted_at ?? null;
        const merged: CachedMessageRow = {
          id: raw.id,
          match_id: raw.match_id,
          sender_id: raw.sender_id,
          created_at: raw.created_at,
          content: deletedAt ? null : raw.content ?? null,
          image_path: deletedAt ? null : raw.image_path ?? null,
          client_message_id: raw.client_message_id ?? prev?.client_message_id ?? null,
          deleted_at: deletedAt,
          read_at: raw.read_at ?? prev?.read_at ?? null,
        };
        state.messages[raw.id] = merged;
      }
    });
  },

  async getMessages(userId: string, matchId: string): Promise<CachedMessageRow[]> {
    return read(userId, (state) =>
      Object.values(state.messages)
        .filter((m) => m.match_id === matchId && !state.hidden.includes(m.id))
        .sort(compareAsc)
        .map((m) => ({ ...m }))
    );
  },

  async getLastMessages(
    userId: string,
    matchIds: string[]
  ): Promise<Record<string, CachedMessageRow>> {
    if (matchIds.length === 0) return {};
    const wanted = new Set(matchIds);
    return read(userId, (state) => {
      const result: Record<string, CachedMessageRow> = {};
      const sorted = Object.values(state.messages)
        .filter((m) => wanted.has(m.match_id) && !state.hidden.includes(m.id))
        .sort((a, b) => -compareAsc(a, b));
      for (const row of sorted) {
        if (!result[row.match_id]) result[row.match_id] = { ...row };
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
    await write(userId, (state) => {
      for (const row of Object.values(state.messages)) {
        if (row.match_id === matchId && row.sender_id !== myId && !row.read_at) {
          row.read_at = readAt;
        }
      }
    });
  },

  async markMessageDeleted(userId: string, id: string, deletedAt: string): Promise<void> {
    await write(userId, (state) => {
      const row = state.messages[id];
      if (!row) return;
      state.messages[id] = {
        ...row,
        deleted_at: deletedAt,
        content: null,
        image_path: null,
      };
    });
  },

  async removeMessage(userId: string, id: string): Promise<void> {
    await write(userId, (state) => {
      delete state.messages[id];
    });
  },

  async hideMessage(userId: string, id: string): Promise<void> {
    await write(userId, (state) => {
      delete state.messages[id];
      if (!state.hidden.includes(id)) state.hidden.push(id);
    });
  },

  async rememberHiddenMessages(userId: string, messageIds: string[]): Promise<void> {
    if (messageIds.length === 0) return;
    await write(userId, (state) => {
      for (const id of messageIds) {
        if (!state.hidden.includes(id)) state.hidden.push(id);
        delete state.messages[id];
      }
    });
  },

  async getHiddenMessageIds(userId: string): Promise<string[]> {
    return read(userId, (state) => [...state.hidden]);
  },

  async clearMessages(userId: string): Promise<void> {
    await write(userId, (state) => {
      state.messages = {};
    });
  },

  async setUnreadMatches(userId: string, matchIds: string[]): Promise<void> {
    await write(userId, (state) => {
      state.unread = Array.from(new Set(matchIds));
    });
  },

  async getUnreadMatches(userId: string): Promise<string[]> {
    return read(userId, (state) => [...state.unread]);
  },

  async clearUnreadMatch(userId: string, matchId: string): Promise<void> {
    await write(userId, (state) => {
      state.unread = state.unread.filter((id) => id !== matchId);
    });
  },

  async clearUserCache(userId: string): Promise<void> {
    statePromises.delete(userId);
    const pending = saveQueues.get(userId);
    saveQueues.delete(userId);
    if (pending) await pending.catch(() => undefined);
    try {
      await AsyncStorage.removeItem(storageKey(userId));
    } catch (e) {
      log.warn('Кеш (web): не удалось очистить хранилище:', e);
    }
  },
};
