// src/lib/cache.ts
//
// Фасад локального кеша. Все операции безопасны для UI: ошибки хранилища
// логируются и не роняют экран — приложение просто продолжает работать с
// сетью, как раньше. Платформенная реализация выбирается через cacheRepo
// (.native — SQLCipher/SQLite, .web — AsyncStorage).

import { log } from './log';
import { cacheRepo } from './cacheRepo';
import type {
  CachedBlockRow,
  CachedFeedEntry,
  CachedIncomingLike,
  CachedMatchRow,
  CachedMessageRow,
  CachedProfileRow,
  FeedKind,
} from './cacheTypes';
import { clearCachedPhotos } from './photoCache';

async function readCache<T>(
  label: string,
  fallback: T,
  fn: () => Promise<T>
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    log.warn(`Кеш: не удалось ${label}:`, e);
    return fallback;
  }
}

async function writeCache(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    log.warn(`Кеш: не удалось ${label}:`, e);
  }
}

// ---------------------------------------------------------------------------
// Лента и анкеты
// ---------------------------------------------------------------------------

export function loadCachedFeed(userId: string, kind: FeedKind): Promise<CachedFeedEntry[]> {
  return readCache('прочитать ленту', [], () => cacheRepo.getFeedItems(userId, kind));
}

export function replaceCachedFeed(
  userId: string,
  kind: FeedKind,
  items: CachedFeedEntry[]
): Promise<void> {
  return writeCache('сохранить ленту', () => cacheRepo.replaceFeedItems(userId, kind, items));
}

export function appendCachedFeed(
  userId: string,
  kind: FeedKind,
  startPosition: number,
  items: CachedFeedEntry[]
): Promise<void> {
  return writeCache('дописать страницу ленты', () =>
    cacheRepo.appendFeedItems(userId, kind, startPosition, items)
  );
}

export function removeCachedFeedItem(
  userId: string,
  kind: FeedKind,
  profileId: string
): Promise<void> {
  return writeCache('убрать анкету из ленты', () =>
    cacheRepo.removeFeedItem(userId, kind, profileId)
  );
}

export function saveCachedProfileCards(
  userId: string,
  cards: CachedProfileRow[]
): Promise<void> {
  return writeCache('сохранить анкеты', () => cacheRepo.cacheProfileCards(userId, cards));
}

export function loadCachedProfileCard(
  userId: string,
  id: string
): Promise<CachedProfileRow | null> {
  return readCache('прочитать анкету', null, () => cacheRepo.getProfileCard(userId, id));
}

export function loadCachedProfileCards(
  userId: string,
  ids: string[]
): Promise<Record<string, CachedProfileRow>> {
  return readCache('прочитать анкеты', {}, () => cacheRepo.getProfileCards(userId, ids));
}

export function loadCachedMyProfile(
  userId: string
): Promise<Record<string, unknown> | null> {
  return readCache('прочитать свою анкету', null, () => cacheRepo.getMyProfile(userId));
}

export function saveCachedMyProfile(
  userId: string,
  profile: Record<string, unknown>
): Promise<void> {
  return writeCache('сохранить свою анкету', () => cacheRepo.setMyProfile(userId, profile));
}

// ---------------------------------------------------------------------------
// Совпадения, блокировки, входящие лайки, публичные ключи
// ---------------------------------------------------------------------------

export function saveCachedMatches(userId: string, rows: CachedMatchRow[]): Promise<void> {
  return writeCache('сохранить совпадения', () => cacheRepo.cacheMatches(userId, rows));
}

export function loadCachedMatches(userId: string, myId: string): Promise<CachedMatchRow[]> {
  return readCache('прочитать совпадения', [], () =>
    cacheRepo.getMatches(userId, myId)
  );
}

export function updateCachedMatchStatus(
  userId: string,
  matchId: string,
  status: string,
  matchedAt?: string | null
): Promise<void> {
  return writeCache('обновить статус совпадения', () =>
    cacheRepo.updateMatchStatus(userId, matchId, status, matchedAt)
  );
}

export function removeCachedMatch(userId: string, matchId: string): Promise<void> {
  return writeCache('удалить совпадение', () => cacheRepo.removeMatch(userId, matchId));
}

export function saveCachedBlocks(userId: string, blocks: CachedBlockRow[]): Promise<void> {
  return writeCache('сохранить блокировки', () => cacheRepo.cacheBlocks(userId, blocks));
}

export function removeCachedBlock(userId: string, blockId: string): Promise<void> {
  return writeCache('удалить блокировку', () => cacheRepo.removeBlock(userId, blockId));
}

export function loadCachedBlocks(userId: string, myId: string): Promise<CachedBlockRow[]> {
  return readCache('прочитать блокировки', [], () => cacheRepo.getBlocks(userId, myId));
}

export function saveCachedIncomingLikes(
  userId: string,
  likes: CachedIncomingLike[]
): Promise<void> {
  return writeCache('сохранить входящие лайки', () =>
    cacheRepo.replaceIncomingLikes(userId, likes)
  );
}

export function loadCachedIncomingLikes(userId: string): Promise<CachedIncomingLike[]> {
  return readCache('прочитать входящие лайки', [], () =>
    cacheRepo.getIncomingLikes(userId)
  );
}

export function removeCachedIncomingLike(userId: string, matchId: string): Promise<void> {
  return writeCache('убрать входящий лайк', () =>
    cacheRepo.removeIncomingLike(userId, matchId)
  );
}

export function saveCachedPeerKeys(
  userId: string,
  keys: Record<string, string>
): Promise<void> {
  return writeCache('сохранить публичные ключи', () =>
    cacheRepo.cachePeerKeys(userId, keys)
  );
}

export function loadCachedPeerKeys(
  userId: string,
  ids: string[]
): Promise<Record<string, string>> {
  return readCache('прочитать публичные ключи', {}, () =>
    cacheRepo.getPeerKeys(userId, ids)
  );
}

// ---------------------------------------------------------------------------
// Сообщения
// ---------------------------------------------------------------------------

export function saveCachedMessages(
  userId: string,
  rows: CachedMessageRow[]
): Promise<void> {
  return writeCache('сохранить сообщения', () => cacheRepo.cacheMessages(userId, rows));
}

export function loadCachedMessages(
  userId: string,
  matchId: string
): Promise<CachedMessageRow[]> {
  return readCache('прочитать сообщения', [], () =>
    cacheRepo.getMessages(userId, matchId)
  );
}

export function loadCachedLastMessages(
  userId: string,
  matchIds: string[]
): Promise<Record<string, CachedMessageRow>> {
  return readCache('прочитать последние сообщения', {}, () =>
    cacheRepo.getLastMessages(userId, matchIds)
  );
}

export function markCachedMessagesRead(
  userId: string,
  matchId: string,
  myId: string,
  readAt?: string
): Promise<void> {
  return writeCache('отметить сообщения прочитанными', () =>
    cacheRepo.markMessagesRead(userId, matchId, myId, readAt ?? new Date().toISOString())
  );
}

export function markCachedMessageDeleted(
  userId: string,
  id: string,
  deletedAt?: string
): Promise<void> {
  return writeCache('отметить сообщение удалённым', () =>
    cacheRepo.markMessageDeleted(userId, id, deletedAt ?? new Date().toISOString())
  );
}

export function removeCachedMessage(userId: string, id: string): Promise<void> {
  return writeCache('удалить сообщение', () => cacheRepo.removeMessage(userId, id));
}

export function hideCachedMessage(userId: string, id: string): Promise<void> {
  return writeCache('скрыть сообщение', () => cacheRepo.hideMessage(userId, id));
}

export function rememberCachedHiddenMessages(
  userId: string,
  ids: string[]
): Promise<void> {
  return writeCache('запомнить скрытые сообщения', () =>
    cacheRepo.rememberHiddenMessages(userId, ids)
  );
}

export function loadCachedHiddenMessageIds(userId: string): Promise<string[]> {
  return readCache('прочитать скрытые сообщения', [], () =>
    cacheRepo.getHiddenMessageIds(userId)
  );
}

export function clearCachedMessages(userId: string): Promise<void> {
  return writeCache('очистить кеш сообщений', () => cacheRepo.clearMessages(userId));
}

// Собеседник по matchId из кеша (нужен, когда чат открыт по ссылке без
// otherUserId, а сети нет).
export async function loadCachedPeerId(
  userId: string,
  matchId: string
): Promise<string | null> {
  const matches = await readCache('прочитать совпадения', [], () =>
    cacheRepo.getMatches(userId, userId)
  );
  const match = matches.find((m) => m.id === matchId);
  if (!match) return null;
  return match.user_a === userId ? match.user_b : match.user_a;
}

export function saveCachedUnreadMatches(
  userId: string,
  matchIds: string[]
): Promise<void> {
  return writeCache('сохранить непрочитанные диалоги', () =>
    cacheRepo.setUnreadMatches(userId, matchIds)
  );
}

export function loadCachedUnreadMatches(userId: string): Promise<string[]> {
  return readCache('прочитать непрочитанные диалоги', [], () =>
    cacheRepo.getUnreadMatches(userId)
  );
}

export function clearCachedUnreadMatch(userId: string, matchId: string): Promise<void> {
  return writeCache('сбросить непрочитанное в диалоге', () =>
    cacheRepo.clearUnreadMatch(userId, matchId)
  );
}

// ---------------------------------------------------------------------------
// Очистка
// ---------------------------------------------------------------------------

// Полностью удаляет локальные данные пользователя: зашифрованную базу,
// ключ SQLCipher и скачанные фото. Вызывается при выходе и удалении аккаунта.
export async function clearCachedUserData(userId: string): Promise<void> {
  await Promise.allSettled([
    cacheRepo.clearUserCache(userId).catch((e) => {
      log.warn('Кеш: не удалось очистить базу пользователя:', e);
    }),
    clearCachedPhotos(userId).catch((e) => {
      log.warn('Кеш фото: не удалось очистить:', e);
    }),
  ]);
}
