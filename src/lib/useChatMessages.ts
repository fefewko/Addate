// src/lib/useChatMessages.ts
//
// Загрузка истории переписки для Chat.tsx и быстрого чата в AllUsers.tsx.
//
// Что важно в этой реализации:
//   * Сервер отдаёт страницу последних сообщений (CHAT_PAGE_SIZE), а не всю
//     историю целиком. Более старые страницы догружаются по курсору
//     (created_at, id), поэтому новые вставки не сдвигают границы страниц.
//   * Строки попадают в список сразу после запроса — ещё до расшифровки.
//     Текст сначала показывается как «Расшифровка…» и обновляется по мере
//     готовности, а не ждёт Promise.all по всей истории.
//   * Изображения расшифровываются отдельной очередью и не задерживают текст.
//     Подписанные ссылки запрашиваются параллельно, а не после расшифровки.
//   * Загрузка сообщений не зависит от peerId: если собеседник определяется
//     позже (открытие чата по ссылке), запрос к messages не повторяется.
//     Ключи для расшифровки подхватываются, как только peerId стал известен.
//   * Приватный ключ и публичный ключ собеседника читаются один раз и
//     кешируются в памяти на время открытого диалога — realtime-обработчик
//     больше не ходит за ними на каждое новое сообщение.
//
// E2EE не меняется: в БД/storage остаётся ciphertext, расшифровка только на
// клиенте.

import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from './supabase';
import { log } from './log';
import { decryptText, getLocalPrivateKey, getPublicKey, publicKeyToBase64 } from './e2ee';
import { decryptChatImage, getSignedChatImageUrls, writeDecryptedImage } from './chatImages';
import {
  dedupeByNonce,
  envelopeNonce,
  fetchHiddenMessageIds,
  loadSeenNonces,
  rememberSeenNonces,
} from './messageApi';
import { getPeerKeyStatus, rememberPeerKey } from './keyTrust';
import {
  clearCachedUnreadMatch,
  hideCachedMessage,
  loadCachedHiddenMessageIds,
  loadCachedMessages,
  loadCachedPeerKeys,
  markCachedMessageDeleted,
  markCachedMessagesRead,
  rememberCachedHiddenMessages,
  removeCachedMessage,
  saveCachedMessages,
  saveCachedPeerKeys,
} from './cache';
import type { CachedMessageRow } from './cacheTypes';

export type ChatMessage = {
  id: string;
  match_id: string;
  sender_id: string;
  content: string | null;
  image_path: string | null;
  created_at: string;
  client_message_id?: string | null;
  deleted_at?: string | null;
  read_at?: string | null;
  /** true, пока ciphertext ещё расшифровывается на клиенте. */
  decrypting?: boolean;
};

type RawChatMessage = Omit<ChatMessage, 'decrypting'>;

type Cursor = {
  created_at: string;
  id: string;
};

type ChatKeys = {
  privateKey: Uint8Array;
  peerPublicKeyB64: string;
};

export type PeerKeyWarning = {
  fingerprint: string;
  previousFingerprint: string | null;
};

export const CHAT_PAGE_SIZE = 50;

const UNDECRYPTABLE = 'Сообщение не удалось расшифровать';

function undecrypted(content: string | null): string | null {
  return envelopeNonce(content) ? UNDECRYPTABLE : content;
}

function compareMessages(a: ChatMessage, b: ChatMessage): number {
  const byTime = a.created_at.localeCompare(b.created_at);
  return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
}

function compareCursor(a: Cursor, b: Cursor): number {
  const byTime = a.created_at.localeCompare(b.created_at);
  return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
}

function needsTextDecrypt(row: RawChatMessage): boolean {
  return (
    !row.deleted_at &&
    !row.image_path &&
    !!row.content &&
    !!envelopeNonce(row.content)
  );
}

function needsImageDecrypt(row: RawChatMessage): boolean {
  return !row.deleted_at && !!row.image_path && !!row.content;
}

// Показывает строку сразу, не дожидаясь криптографии. Шифртекст в content
// никогда не попадает в UI: вместо него либо пустая строка с флагом
// decrypting, либо legacy-plaintext (старые сообщения без конверта).
function toDisplayMessage(row: RawChatMessage): ChatMessage {
  if (row.deleted_at) {
    return { ...row, content: null, image_path: null, decrypting: false };
  }
  if (row.image_path) {
    // Пока E2EE-картинка расшифровывается, не подставляем подписанную ссылку
    // на ciphertext вместо локального расшифрованного файла: UI показывает
    // индикатор, а не битую картинку.
    return { ...row, decrypting: needsImageDecrypt(row) };
  }
  if (!row.content) {
    return { ...row, decrypting: false };
  }
  if (!envelopeNonce(row.content)) {
    return { ...row, decrypting: false };
  }
  return { ...row, content: '', decrypting: true };
}

async function fetchMessagePage(
  matchId: string,
  cursor: Cursor | null
): Promise<{ rows: RawChatMessage[]; error: { message: string } | null }> {
  // Берём страницу в обратном порядке, затем разворачиваем в хронологический.
  // Для старых страниц курсор — самая ранняя загруженная строка.
  let query = supabase
    .from('messages')
    .select('*')
    .eq('match_id', matchId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(CHAT_PAGE_SIZE);

  if (cursor) {
    // Составной курсор: одинаковые created_at (например, две вставки в одну
    // микросекунду) не теряются на границе страниц.
    query = query.or(
      `created_at.lt.${cursor.created_at},and(created_at.eq.${cursor.created_at},id.lt.${cursor.id})`
    );
  }

  const { data, error } = await query;
  return {
    rows: ((data || []) as RawChatMessage[]).slice().reverse(),
    error: error ? { message: error.message } : null,
  };
}

export type UseChatMessagesOptions = {
  active?: boolean;
  matchId: string | null | undefined;
  myId: string | null;
  peerId: string | null;
};

export function useChatMessages({
  active: activeOption = true,
  matchId: matchIdOption,
  myId,
  peerId,
}: UseChatMessagesOptions) {
  const active = activeOption;
  const matchId = matchIdOption ?? null;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const [decryptedImages, setDecryptedImages] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [peerFingerprint, setPeerFingerprint] = useState<string | null>(null);
  const [keyWarning, setKeyWarning] = useState<PeerKeyWarning | null>(null);

  const contextRef = useRef({ active, matchId, myId, peerId });
  contextRef.current = { active, matchId, myId, peerId };

  // Поколение контекста (matchId/active). Асинхронные операции сверяют его
  // перед обновлением состояния, чтобы ответ от прошлого чата не попал в новый.
  const generationRef = useRef(0);

  const rawRowsRef = useRef<Map<string, RawChatMessage>>(new Map());
  const pendingTextRef = useRef<Set<string>>(new Set());
  const pendingImageRef = useRef<Set<string>>(new Set());
  const textRunningRef = useRef(false);
  const imageRunningRef = useRef(false);
  const seenNoncesRef = useRef<Set<string>>(new Set());
  // nonce, которые ещё не удалось привязать к переписке: peerId мог выясниться
  // позже (открытие чата по ссылке). Сохраним их, как только он станет известен.
  const unsavedNoncesRef = useRef<Set<string>>(new Set());
  const nonceLoadRef = useRef<{ token: string; promise: Promise<void> } | null>(null);
  const oldestCursorRef = useRef<Cursor | null>(null);
  const hasMoreRef = useRef(false);
  const loadingOlderRef = useRef(false);

  // Кеш ключей на время открытого диалога.
  const keyCacheRef = useRef<{ cacheKey: string; keys: ChatKeys } | null>(null);
  const keyPromiseRef = useRef<{
    cacheKey: string;
    promise: Promise<ChatKeys | null>;
  } | null>(null);
  const peerKeyRef = useRef<{ contextKey: string; key: string } | null>(null);
  const trustCheckedRef = useRef<string | null>(null);

  const channelSeqRef = useRef(0);
  if (channelSeqRef.current === 0) {
    channelSeqRef.current = Date.now() % 1000000 + Math.floor(Math.random() * 1000000);
  }

  const setHasMoreValue = useCallback((value: boolean) => {
    hasMoreRef.current = value;
    setHasMore(value);
  }, []);

  // Учитывает nonce показанных сообщений и сохраняет их для replay-защиты.
  // Если peerId ещё не известен, откладывает сохранение до его появления.
  const recordNonces = useCallback((nonces: string[]) => {
    if (nonces.length === 0) return;
    const fresh: string[] = [];
    for (const nonce of nonces) {
      if (!seenNoncesRef.current.has(nonce)) {
        seenNoncesRef.current.add(nonce);
        fresh.push(nonce);
      }
    }
    if (fresh.length === 0) return;

    const ctx = contextRef.current;
    if (ctx.myId && ctx.peerId) {
      void rememberSeenNonces(ctx.myId, ctx.peerId, fresh);
    } else {
      for (const nonce of fresh) unsavedNoncesRef.current.add(nonce);
    }
  }, []);

  const updateMessage = useCallback(
    (id: string, patch: Partial<ChatMessage>, gen: number) => {
      if (generationRef.current !== gen) return;
      setMessages((prev) => {
        let changed = false;
        const next = prev.map((m) => {
          if (m.id !== id) return m;
          if (m.deleted_at) {
            if (m.decrypting && patch.decrypting === false) {
              changed = true;
              return { ...m, decrypting: false };
            }
            return m;
          }
          changed = true;
          return { ...m, ...patch };
        });
        return changed ? next : prev;
      });
    },
    []
  );

  const updatePeerTrust = useCallback(
    async (userId: string, targetId: string, publicKeyB64: string, gen: number) => {
      const contextKey = `${userId}|${targetId}`;
      const token = `${contextKey}|${publicKeyB64}`;
      if (trustCheckedRef.current === token) return;
      trustCheckedRef.current = token;

      try {
        const check = await getPeerKeyStatus(userId, targetId, publicKeyB64);
        if (generationRef.current !== gen) return;
        const ctx = contextRef.current;
        if (!ctx.active || ctx.myId !== userId || ctx.peerId !== targetId) return;

        setPeerFingerprint(check.fingerprint);
        if (check.status === 'new') {
          await rememberPeerKey(userId, targetId, publicKeyB64);
          if (generationRef.current === gen) setKeyWarning(null);
        } else if (check.status === 'changed') {
          setKeyWarning({
            fingerprint: check.fingerprint,
            previousFingerprint: check.previousFingerprint,
          });
        } else {
          setKeyWarning(null);
        }
      } catch (e) {
        log.warn('E2EE: не удалось проверить ключ собеседника:', e);
      }
    },
    []
  );

  // Один запрос ключей на пару myId/peerId. Параллельные вызовы (очередь
  // расшифровки + realtime) ждут один и тот же промис, повторные — берут кеш.
  const loadKeysFor = useCallback(
    async (
      userId: string,
      targetId: string | null,
      gen: number
    ): Promise<ChatKeys | null> => {
      if (!targetId) return null;
      const cacheKey = `${userId}|${targetId}`;

      if (keyCacheRef.current?.cacheKey === cacheKey) {
        return keyCacheRef.current.keys;
      }
      if (keyPromiseRef.current?.cacheKey === cacheKey) {
        return keyPromiseRef.current.promise;
      }

      const promise = (async (): Promise<ChatKeys | null> => {
        let privateKey: Uint8Array | null = null;
        let peerPublicKeyB64: string | null = null;

        try {
          privateKey = await getLocalPrivateKey(userId);
        } catch (e) {
          log.warn('E2EE: не удалось прочитать локальный ключ:', e);
        }

        try {
          const peerPublicKey = await getPublicKey(targetId);
          if (peerPublicKey) {
            peerPublicKeyB64 = await publicKeyToBase64(peerPublicKey);
            // Публичный ключ собеседника сохраняем локально: без сети он нужен
            // для расшифровки кешированной истории и превью диалогов.
            await saveCachedPeerKeys(userId, { [targetId]: peerPublicKeyB64 });
          }
        } catch (e) {
          // Сообщения всё равно показываем: без ключа они получат понятную
          // пометку «не удалось расшифровать», а не пропадут из списка.
          log.warn('E2EE: не удалось прочитать публичный ключ собеседника:', e);
        }

        if (!peerPublicKeyB64) {
          const cachedKeys = await loadCachedPeerKeys(userId, [targetId]);
          if (cachedKeys[targetId]) peerPublicKeyB64 = cachedKeys[targetId];
        }

        if (!privateKey || !peerPublicKeyB64) return null;
        return { privateKey, peerPublicKeyB64 };
      })();

      keyPromiseRef.current = { cacheKey, promise };
      try {
        const keys = await promise;
        if (keyPromiseRef.current?.promise === promise) {
          keyPromiseRef.current = null;
        }
        if (!keys) return null;

        const ctx = contextRef.current;
        if (
          generationRef.current === gen &&
          ctx.active &&
          ctx.myId === userId &&
          ctx.peerId === targetId
        ) {
          keyCacheRef.current = { cacheKey, keys };
          peerKeyRef.current = { contextKey: cacheKey, key: keys.peerPublicKeyB64 };
          void updatePeerTrust(userId, targetId, keys.peerPublicKeyB64, gen);
        }
        return keys;
      } catch (e) {
        if (keyPromiseRef.current?.promise === promise) {
          keyPromiseRef.current = null;
        }
        log.warn('E2EE: не удалось подготовить ключи для расшифровки:', e);
        return null;
      }
    },
    [updatePeerTrust]
  );

  const runTextQueue = useCallback(async () => {
    if (textRunningRef.current) return;
    textRunningRef.current = true;
    try {
      while (pendingTextRef.current.size > 0) {
        const ctx = contextRef.current;
        if (!ctx.active || !ctx.matchId || !ctx.myId) break;
        const gen = generationRef.current;
        const keys = await loadKeysFor(ctx.myId, ctx.peerId, gen);
        if (generationRef.current !== gen) continue;
        if (!keys) {
          if (ctx.peerId) {
            // Собеседник известен, но его ключ недоступен — показываем понятную
            // пометку вместо бесконечной «Расшифровки…».
            for (const id of Array.from(pendingTextRef.current)) {
              pendingTextRef.current.delete(id);
              const pendingRow = rawRowsRef.current.get(id);
              if (pendingRow) {
                updateMessage(
                  pendingRow.id,
                  { decrypting: false, content: undecrypted(pendingRow.content) },
                  gen
                );
              }
            }
          }
          break;
        }

        const next = pendingTextRef.current.values().next().value as string | undefined;
        if (!next) break;
        pendingTextRef.current.delete(next);

        const row = rawRowsRef.current.get(next);
        if (!row) continue;
        if (row.deleted_at || row.image_path || !row.content) {
          updateMessage(row.id, { decrypting: false, content: null }, gen);
          continue;
        }
        if (!envelopeNonce(row.content)) {
          updateMessage(row.id, { decrypting: false, content: row.content }, gen);
          continue;
        }

        try {
          const plaintext = await decryptText(keys.privateKey, keys.peerPublicKeyB64, row.content);
          updateMessage(row.id, { decrypting: false, content: plaintext }, gen);
        } catch (e) {
          log.warn('E2EE: не удалось расшифровать сообщение:', e);
          updateMessage(row.id, { decrypting: false, content: undecrypted(row.content) }, gen);
        }
      }
    } finally {
      textRunningRef.current = false;
    }
  }, [loadKeysFor, updateMessage]);

  const runImageQueue = useCallback(async () => {
    if (imageRunningRef.current) return;
    imageRunningRef.current = true;
    try {
      while (pendingImageRef.current.size > 0) {
        const ctx = contextRef.current;
        if (!ctx.active || !ctx.matchId || !ctx.myId) break;
        const gen = generationRef.current;
        const keys = await loadKeysFor(ctx.myId, ctx.peerId, gen);
        if (generationRef.current !== gen) continue;
        if (!keys) {
          if (ctx.peerId) {
            for (const id of Array.from(pendingImageRef.current)) {
              pendingImageRef.current.delete(id);
              const pendingRow = rawRowsRef.current.get(id);
              if (pendingRow) {
                updateMessage(pendingRow.id, { decrypting: false }, gen);
              }
            }
          }
          break;
        }

        const next = pendingImageRef.current.values().next().value as string | undefined;
        if (!next) break;
        pendingImageRef.current.delete(next);

        const row = rawRowsRef.current.get(next);
        if (!row) continue;
        const path = row.image_path;
        if (row.deleted_at || !path || !row.content) {
          updateMessage(row.id, { decrypting: false }, gen);
          continue;
        }

        try {
          const result = await decryptChatImage(keys.privateKey, keys.peerPublicKeyB64, row.content);
          if (!result) {
            updateMessage(row.id, { decrypting: false }, gen);
            continue;
          }
          const uri = await writeDecryptedImage(result.bytes, result.format.mimeType, path);
          if (generationRef.current !== gen) continue;
          setDecryptedImages((prev) => ({ ...prev, [path]: uri }));
          updateMessage(row.id, { decrypting: false }, gen);
        } catch (e) {
          log.warn('E2EE: не удалось расшифровать изображение:', e);
          updateMessage(row.id, { decrypting: false }, gen);
        }
      }
    } finally {
      imageRunningRef.current = false;
    }
  }, [loadKeysFor, updateMessage]);

  const loadSignedUrls = useCallback(async (paths: string[], gen: number) => {
    if (paths.length === 0) return;
    try {
      const urls = await getSignedChatImageUrls(paths);
      if (generationRef.current !== gen || Object.keys(urls).length === 0) return;
      setImageUrls((prev) => ({ ...prev, ...urls }));
    } catch (e) {
      log.warn('Не удалось получить ссылки на изображения:', e);
    }
  }, []);

  // Сброс при смене чата/закрытии быстрого чата. Поколение растёт и на
  // размонтировании: старые async-операции перестают менять состояние.
  useEffect(() => {
    generationRef.current += 1;
    rawRowsRef.current = new Map();
    pendingTextRef.current = new Set();
    pendingImageRef.current = new Set();
    seenNoncesRef.current = new Set();
    unsavedNoncesRef.current = new Set();
    nonceLoadRef.current = null;
    oldestCursorRef.current = null;
    hasMoreRef.current = false;
    loadingOlderRef.current = false;
    keyCacheRef.current = null;
    keyPromiseRef.current = null;
    peerKeyRef.current = null;
    trustCheckedRef.current = null;

    setMessages([]);
    setImageUrls({});
    setDecryptedImages({});
    setPeerFingerprint(null);
    setKeyWarning(null);
    setHasMore(false);
    setLoadingOlder(false);
    setLoading(active && !!matchId);

    return () => {
      generationRef.current += 1;
    };
  }, [active, matchId]);

  // Первая страница. Зависит от matchId/myId, но НЕ от peerId: когда
  // собеседник определяется позже, повторного запроса истории нет.
  useEffect(() => {
    if (!active || !matchId || !myId) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    const gen = generationRef.current;
    setLoading(true);

    (async () => {
      const ingest = (rows: RawChatMessage[]): ChatMessage[] => {
        const display: ChatMessage[] = [];
        const nonces: string[] = [];
        for (const row of rows) {
          if (rawRowsRef.current.has(row.id)) continue;
          rawRowsRef.current.set(row.id, row);
          const nonce = envelopeNonce(row.content);
          if (nonce) nonces.push(nonce);
          display.push(toDisplayMessage(row));
          if (needsTextDecrypt(row)) {
            pendingTextRef.current.add(row.id);
          } else if (needsImageDecrypt(row)) {
            pendingImageRef.current.add(row.id);
          }
        }
        recordNonces(nonces);
        return display;
      };

      // 1. Сначала локальная история: чат открывается сразу, без ожидания
      //    сети. В кеше только ciphertext — расшифровка идёт теми же очередями.
      const [cachedRows, cachedHiddenIds] = await Promise.all([
        loadCachedMessages(myId, matchId),
        loadCachedHiddenMessageIds(myId),
      ]);
      if (cancelled || generationRef.current !== gen) return;

      const cachedHidden = new Set(cachedHiddenIds);
      const cachedVisible = dedupeByNonce(
        (cachedRows as RawChatMessage[]).filter((m) => !cachedHidden.has(m.id))
      );
      const hadCache = cachedVisible.length > 0;

      if (hadCache) {
        const cachedDisplay = ingest(cachedVisible);
        oldestCursorRef.current = {
          created_at: cachedVisible[0].created_at,
          id: cachedVisible[0].id,
        };
        setMessages([...cachedDisplay].sort(compareMessages));
        setHasMoreValue(cachedVisible.length >= CHAT_PAGE_SIZE);
        setLoading(false);

        const cachedImagePaths = cachedDisplay
          .map((m) => m.image_path)
          .filter((p): p is string => !!p);
        void loadSignedUrls(cachedImagePaths, gen);

        if (pendingTextRef.current.size > 0) void runTextQueue();
        if (pendingImageRef.current.size > 0) void runImageQueue();
      }

      // 2. Синхронизация с Supabase поверх локальной истории.
      const { rows: pageRows, error } = await fetchMessagePage(matchId, null);
      if (cancelled || generationRef.current !== gen) return;

      if (error) {
        log.warn('Ошибка загрузки сообщений:', error.message);
        setLoading(false);
        return;
      }

      if (pageRows.length > 0) {
        const pageCursor = {
          created_at: pageRows[0].created_at,
          id: pageRows[0].id,
        };
        // Курсор для догрузки старых страниц — самая ранняя из известных
        // строк (кеш мог содержать более старые страницы, загруженные ранее).
        if (
          !oldestCursorRef.current ||
          compareCursor(pageCursor, oldestCursorRef.current) < 0
        ) {
          oldestCursorRef.current = pageCursor;
        }
      }

      const hidden = await fetchHiddenMessageIds(
        myId,
        pageRows.map((m) => m.id)
      );
      if (cancelled || generationRef.current !== gen) return;

      if (hidden.size > 0) {
        void rememberCachedHiddenMessages(myId, Array.from(hidden));
        for (const id of hidden) cachedHidden.add(id);
      }

      const visibleRaw = dedupeByNonce(
        pageRows.filter((m) => !hidden.has(m.id) && !cachedHidden.has(m.id))
      );
      const display = ingest(visibleRaw);
      if (visibleRaw.length > 0) {
        void saveCachedMessages(myId, visibleRaw as unknown as CachedMessageRow[]);
      }

      setMessages((prev) => {
        const prevIds = new Set(prev.map((m) => m.id));
        const merged = [...display.filter((m) => !prevIds.has(m.id)), ...prev];
        merged.sort(compareMessages);
        return merged;
      });
      setHasMoreValue(pageRows.length === CHAT_PAGE_SIZE);
      setLoading(false);

      // Подписанные ссылки — параллельно расшифровке, не блокируют текст.
      const imagePaths = display
        .map((m) => m.image_path)
        .filter((p): p is string => !!p);
      void loadSignedUrls(imagePaths, gen);

      if (pendingTextRef.current.size > 0) void runTextQueue();
      if (pendingImageRef.current.size > 0) void runImageQueue();

      // Отмечаем чужие непрочитанные сообщения прочитанными. Запрос не ждём:
      // интерфейс не должен зависеть от этой необязательной операции.
      const readAt = new Date().toISOString();
      void markCachedMessagesRead(myId, matchId, myId, readAt);
      void clearCachedUnreadMatch(myId, matchId);
      void supabase
        .from('messages')
        .update({ read_at: readAt })
        .eq('match_id', matchId)
        .neq('sender_id', myId)
        .is('read_at', null)
        .then(({ error: readError }) => {
          if (readError) {
            log.warn('Не удалось отметить сообщения прочитанными:', readError.message);
          }
        });
    })().catch((e) => {
      if (cancelled || generationRef.current !== gen) return;
      log.warn('Ошибка загрузки переписки:', e);
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [
    active,
    matchId,
    myId,
    loadSignedUrls,
    recordNonces,
    runImageQueue,
    runTextQueue,
    setHasMoreValue,
  ]);

  // Догрузка более ранней страницы по курсору.
  const loadOlder = useCallback(async () => {
    const ctx = contextRef.current;
    if (!ctx.active || !ctx.matchId || !ctx.myId) return;
    if (loadingOlderRef.current || !hasMoreRef.current) return;

    const cursor = oldestCursorRef.current;
    if (!cursor) {
      setHasMoreValue(false);
      return;
    }

    const gen = generationRef.current;
    const targetMatchId = ctx.matchId;
    const userId = ctx.myId;
    loadingOlderRef.current = true;
    setLoadingOlder(true);

    try {
      const { rows: pageRows, error } = await fetchMessagePage(targetMatchId, cursor);
      if (generationRef.current !== gen) return;
      if (error) {
        log.warn('Ошибка загрузки старых сообщений:', error.message);
        return;
      }

      if (pageRows.length > 0) {
        oldestCursorRef.current = {
          created_at: pageRows[0].created_at,
          id: pageRows[0].id,
        };
      }

      const hidden = await fetchHiddenMessageIds(
        userId,
        pageRows.map((m) => m.id)
      );
      if (generationRef.current !== gen) return;

      if (hidden.size > 0) void rememberCachedHiddenMessages(userId, Array.from(hidden));

      const visibleRaw = dedupeByNonce(pageRows.filter((m) => !hidden.has(m.id)));
      if (visibleRaw.length > 0) {
        void saveCachedMessages(userId, visibleRaw as unknown as CachedMessageRow[]);
      }
      const display: ChatMessage[] = [];
      const nonces: string[] = [];

      for (const row of visibleRaw) {
        if (rawRowsRef.current.has(row.id)) continue;
        rawRowsRef.current.set(row.id, row);
        const nonce = envelopeNonce(row.content);
        if (nonce) nonces.push(nonce);
        display.push(toDisplayMessage(row));
        if (needsTextDecrypt(row)) {
          pendingTextRef.current.add(row.id);
        } else if (needsImageDecrypt(row)) {
          pendingImageRef.current.add(row.id);
        }
      }

      recordNonces(nonces);

      if (display.length > 0) {
        setMessages((prev) => {
          const ids = new Set(prev.map((m) => m.id));
          const fresh = display.filter((m) => !ids.has(m.id));
          if (fresh.length === 0) return prev;
          return [...fresh, ...prev].sort(compareMessages);
        });

        const imagePaths = display
          .map((m) => m.image_path)
          .filter((p): p is string => !!p);
        void loadSignedUrls(imagePaths, gen);

        if (pendingTextRef.current.size > 0) void runTextQueue();
        if (pendingImageRef.current.size > 0) void runImageQueue();
      }

      setHasMoreValue(pageRows.length === CHAT_PAGE_SIZE);
    } catch (e) {
      if (generationRef.current === gen) {
        log.warn('Ошибка загрузки старых сообщений:', e);
      }
    } finally {
      if (generationRef.current === gen) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    }
  }, [loadSignedUrls, recordNonces, runImageQueue, runTextQueue, setHasMoreValue]);

  // Смена собеседника: старые ключи/предупреждение не должны относиться к
  // новому чату. pending-строки остаются и будут расшифрованы новыми ключами.
  useEffect(() => {
    keyCacheRef.current = null;
    keyPromiseRef.current = null;
    peerKeyRef.current = null;
    trustCheckedRef.current = null;
    setPeerFingerprint(null);
    setKeyWarning(null);
  }, [peerId]);

  // Если peerId появился/сменился после загрузки строк, ключи теперь доступны —
  // загружаем их (это также проверка доверия/предупреждение о смене ключа даже
  // в пустом диалоге) и будим очереди расшифровки. Сами сообщения повторно не
  // запрашиваются.
  useEffect(() => {
    if (!active || !matchId || !myId || !peerId) return;
    const gen = generationRef.current;
    void loadKeysFor(myId, peerId, gen);
    if (pendingTextRef.current.size > 0) void runTextQueue();
    if (pendingImageRef.current.size > 0) void runImageQueue();
  }, [active, matchId, myId, peerId, loadKeysFor, runImageQueue, runTextQueue]);

  // Загруженные ранее nonce для replay-защиты. Добавляем к уже накопленным,
  // а не заменяем: realtime или страница могли успеть добавить свои.
  // Promise сохранён в nonceLoadRef: INSERT, пришедший до окончания чтения,
  // дождётся merge и не пропустит replay.
  useEffect(() => {
    if (!active || !matchId || !myId || !peerId) return;
    let cancelled = false;
    const token = `${myId}|${peerId}`;
    const promise = loadSeenNonces(myId, peerId)
      .then((stored) => {
        if (cancelled) return;
        for (const nonce of stored) seenNoncesRef.current.add(nonce);
        const unsaved = Array.from(unsavedNoncesRef.current);
        unsavedNoncesRef.current.clear();
        if (unsaved.length > 0) void rememberSeenNonces(myId, peerId, unsaved);
      })
      .catch(() => {});
    nonceLoadRef.current = { token, promise };
    return () => {
      cancelled = true;
      if (nonceLoadRef.current?.promise === promise) {
        nonceLoadRef.current = null;
      }
    };
  }, [active, matchId, myId, peerId]);

  // Realtime: INSERT дешифруется через общий кеш ключей; UPDATE/DELETE
  // обновляют уже показанные строки. Подписка не зависит от peerId.
  useEffect(() => {
    if (!active || !matchId || !myId) return;
    const gen = generationRef.current;

    const channel = supabase
      .channel(`messages-${matchId}-${channelSeqRef.current}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'messages', filter: `match_id=eq.${matchId}` },
        (payload) => {
          void (async () => {
            if (generationRef.current !== gen) return;
            const newMessage = payload.new as RawChatMessage;
            if (rawRowsRef.current.has(newMessage.id)) return;

            // Replay: тот же nonce, что уже показывали. Старый шифртекст
            // вставили повторно — второй раз не показываем.
            const nonce = envelopeNonce(newMessage.content);
            if (nonce) {
              const ctx = contextRef.current;
              if (ctx.myId && ctx.peerId) {
                const pendingLoad = nonceLoadRef.current;
                if (pendingLoad?.token === `${ctx.myId}|${ctx.peerId}`) {
                  await pendingLoad.promise;
                }
              }
              if (generationRef.current !== gen) return;
              if (rawRowsRef.current.has(newMessage.id)) return;
              if (seenNoncesRef.current.has(nonce)) {
                log.warn('E2EE: повторное сообщение (replay) отброшено:', newMessage.id);
                return;
              }
              recordNonces([nonce]);
            }

            rawRowsRef.current.set(newMessage.id, newMessage);
            void saveCachedMessages(myId, [newMessage as unknown as CachedMessageRow]);
            const display = toDisplayMessage(newMessage);
            setMessages((prev) => {
              if (prev.some((m) => m.id === newMessage.id)) return prev;
              return [...prev, display].sort(compareMessages);
            });

            if (!newMessage.deleted_at && newMessage.image_path) {
              // Подписанная ссылка нужна как резерв, если локальная расшифровка
              // не удастся; запрашиваем параллельно с очередью изображений.
              void loadSignedUrls([newMessage.image_path], gen);
            }
            if (needsTextDecrypt(newMessage)) {
              pendingTextRef.current.add(newMessage.id);
              void runTextQueue();
            } else if (needsImageDecrypt(newMessage)) {
              pendingImageRef.current.add(newMessage.id);
              void runImageQueue();
            }
          })().catch((e) => log.warn('Ошибка обработки нового сообщения:', e));
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'messages', filter: `match_id=eq.${matchId}` },
        (payload) => {
          if (generationRef.current !== gen) return;
          const updated = payload.new as RawChatMessage;
          const raw = rawRowsRef.current.get(updated.id);
          if (raw) {
            rawRowsRef.current.set(
              updated.id,
              updated.deleted_at
                ? { ...raw, ...updated, content: null, image_path: null }
                : { ...raw, read_at: updated.read_at }
            );
          }
          if (updated.deleted_at) {
            pendingTextRef.current.delete(updated.id);
            pendingImageRef.current.delete(updated.id);
            void markCachedMessageDeleted(myId, updated.id, updated.deleted_at);
          } else if (updated.id && updated.match_id && updated.created_at) {
            void saveCachedMessages(myId, [updated as unknown as CachedMessageRow]);
          }
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== updated.id) return m;
              if (updated.deleted_at) {
                return {
                  ...m,
                  deleted_at: updated.deleted_at,
                  content: null,
                  image_path: null,
                  decrypting: false,
                };
              }
              return { ...m, read_at: updated.read_at };
            })
          );
        }
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'messages', filter: `match_id=eq.${matchId}` },
        (payload) => {
          if (generationRef.current !== gen) return;
          const removed = payload.old as { id?: string };
          if (!removed?.id) return;
          rawRowsRef.current.delete(removed.id);
          pendingTextRef.current.delete(removed.id);
          pendingImageRef.current.delete(removed.id);
          void removeCachedMessage(myId, removed.id);
          setMessages((prev) => prev.filter((m) => m.id !== removed.id));
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [active, matchId, myId, loadSignedUrls, recordNonces, runImageQueue, runTextQueue]);

  const refreshImage = useCallback(async (path: string) => {
    const gen = generationRef.current;
    try {
      const urls = await getSignedChatImageUrls([path]);
      if (generationRef.current === gen && urls[path]) {
        setImageUrls((prev) => ({ ...prev, [path]: urls[path] }));
      }
    } catch (e) {
      log.warn('Не удалось обновить ссылку на изображение:', e);
    }
  }, []);

  const rememberDecryptedImage = useCallback((path: string, uri: string) => {
    setDecryptedImages((prev) => ({ ...prev, [path]: uri }));
  }, []);

  // Локальные правки после delete_message RPC: не ждём realtime-события.
  const removeMessageLocally = useCallback((id: string) => {
    rawRowsRef.current.delete(id);
    pendingTextRef.current.delete(id);
    pendingImageRef.current.delete(id);
    const userId = contextRef.current.myId;
    if (userId) void hideCachedMessage(userId, id);
    setMessages((prev) => prev.filter((m) => m.id !== id));
  }, []);

  const markMessageDeletedLocally = useCallback((id: string, deletedAt?: string) => {
    const when = deletedAt ?? new Date().toISOString();
    pendingTextRef.current.delete(id);
    pendingImageRef.current.delete(id);
    const userId = contextRef.current.myId;
    if (userId) void markCachedMessageDeleted(userId, id, when);
    const raw = rawRowsRef.current.get(id);
    if (raw) {
      rawRowsRef.current.set(id, {
        ...raw,
        content: null,
        image_path: null,
        deleted_at: when,
      });
    }
    setMessages((prev) =>
      prev.map((m) =>
        m.id === id
          ? {
              ...m,
              content: null,
              image_path: null,
              deleted_at: when,
              decrypting: false,
            }
          : m
      )
    );
  }, []);

  const acceptPeerKey = useCallback(async () => {
    const ctx = contextRef.current;
    const pk = peerKeyRef.current;
    if (!ctx.myId || !ctx.peerId || !pk) return;
    if (pk.contextKey !== `${ctx.myId}|${ctx.peerId}`) return;
    await rememberPeerKey(ctx.myId, ctx.peerId, pk.key);
    const current = contextRef.current;
    if (current.myId === ctx.myId && current.peerId === ctx.peerId) {
      setKeyWarning(null);
    }
  }, []);

  // Сброс кеша после замены ключа на устройстве (resetIdentity): иначе
  // realtime продолжил бы расшифровывать старым приватным ключом.
  const invalidateKeys = useCallback(() => {
    keyCacheRef.current = null;
    keyPromiseRef.current = null;
    peerKeyRef.current = null;
    trustCheckedRef.current = null;
  }, []);

  return {
    messages,
    loading,
    loadingOlder,
    hasMore,
    loadOlder,
    imageUrls,
    decryptedImages,
    refreshImage,
    rememberDecryptedImage,
    removeMessageLocally,
    markMessageDeletedLocally,
    peerFingerprint,
    keyWarning,
    acceptPeerKey,
    invalidateKeys,
  };
}
