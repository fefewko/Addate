// src/lib/cacheTypes.ts
//
// Общие типы локального кеша. Реализации лежат в cacheRepo.native.ts
// (expo-sqlite + SQLCipher) и cacheRepo.web.ts (AsyncStorage). Приложение
// работает только через фасад cache.ts, поэтому платформа выбирается
// резолвером Metro (.native / .web), а tsc проверяет нативную реализацию
// (moduleSuffixes в tsconfig.json).

export type FeedKind = 'feed' | 'all';

export type CachedProfileRow = {
  id: string;
  [key: string]: unknown;
};

export type CachedFeedEntry = {
  profileId: string;
  payload: CachedProfileRow;
};

export type CachedMatchRow = {
  id: string;
  user_a: string;
  user_b: string;
  status?: string | null;
  matched_at?: string | null;
  last_message_at?: string | null;
  last_message_preview?: string | null;
  created_at?: string | null;
};

export type CachedBlockRow = {
  id: string;
  blocker_id: string;
  blocked_id: string;
  created_at?: string | null;
};

export type CachedIncomingLike = {
  matchId: string;
  userId: string;
  createdAt?: string | null;
};

export type CachedMessageRow = {
  id: string;
  match_id: string;
  sender_id: string;
  content: string | null;
  image_path: string | null;
  created_at: string;
  client_message_id?: string | null;
  deleted_at?: string | null;
  read_at?: string | null;
};

export interface CacheRepository {
  // Лента «Анкеты» (kind='feed') и «Все» (kind='all').
  getFeedItems(userId: string, kind: FeedKind): Promise<CachedFeedEntry[]>;
  replaceFeedItems(userId: string, kind: FeedKind, items: CachedFeedEntry[]): Promise<void>;
  appendFeedItems(
    userId: string,
    kind: FeedKind,
    startPosition: number,
    items: CachedFeedEntry[]
  ): Promise<void>;
  removeFeedItem(userId: string, kind: FeedKind, profileId: string): Promise<void>;

  // Анкеты (уже прошедшие серверную приватность profile_cards / feed_profiles).
  cacheProfileCards(userId: string, cards: CachedProfileRow[]): Promise<void>;
  getProfileCard(userId: string, id: string): Promise<CachedProfileRow | null>;
  getProfileCards(userId: string, ids: string[]): Promise<Record<string, CachedProfileRow>>;

  // Своя анкета (RPC my_profile).
  getMyProfile(userId: string): Promise<Record<string, unknown> | null>;
  setMyProfile(userId: string, profile: Record<string, unknown>): Promise<void>;

  // Совпадения / лайки / скипы.
  cacheMatches(userId: string, rows: CachedMatchRow[]): Promise<void>;
  getMatches(userId: string, myId: string): Promise<CachedMatchRow[]>;
  updateMatchStatus(
    userId: string,
    matchId: string,
    status: string,
    matchedAt?: string | null
  ): Promise<void>;
  removeMatch(userId: string, matchId: string): Promise<void>;

  // Блокировки.
  cacheBlocks(userId: string, blocks: CachedBlockRow[]): Promise<void>;
  removeBlock(userId: string, blockId: string): Promise<void>;
  getBlocks(userId: string, myId: string): Promise<CachedBlockRow[]>;

  // Входящие лайки.
  replaceIncomingLikes(userId: string, likes: CachedIncomingLike[]): Promise<void>;
  getIncomingLikes(userId: string): Promise<CachedIncomingLike[]>;
  removeIncomingLike(userId: string, matchId: string): Promise<void>;

  // Публичные ключи собеседников (нужны для офлайн-расшифровки превью).
  cachePeerKeys(userId: string, keys: Record<string, string>): Promise<void>;
  getPeerKeys(userId: string, ids: string[]): Promise<Record<string, string>>;

  // Сообщения (только ciphertext, как пришло с сервера).
  cacheMessages(userId: string, rows: CachedMessageRow[]): Promise<void>;
  getMessages(userId: string, matchId: string): Promise<CachedMessageRow[]>;
  getLastMessages(userId: string, matchIds: string[]): Promise<Record<string, CachedMessageRow>>;
  markMessagesRead(userId: string, matchId: string, myId: string, readAt: string): Promise<void>;
  markMessageDeleted(userId: string, id: string, deletedAt: string): Promise<void>;
  removeMessage(userId: string, id: string): Promise<void>;
  hideMessage(userId: string, id: string): Promise<void>;
  rememberHiddenMessages(userId: string, messageIds: string[]): Promise<void>;
  getHiddenMessageIds(userId: string): Promise<string[]>;
  clearMessages(userId: string): Promise<void>;

  // Непрочитанные диалоги для бейджа/точки в списке чатов.
  setUnreadMatches(userId: string, matchIds: string[]): Promise<void>;
  getUnreadMatches(userId: string): Promise<string[]>;
  clearUnreadMatch(userId: string, matchId: string): Promise<void>;

  // Полная очистка локальной базы пользователя (выход/удаление аккаунта).
  clearUserCache(userId: string): Promise<void>;
}
