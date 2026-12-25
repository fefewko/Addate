// src/screens/ChatList.tsx
import React, { useCallback, useEffect, useState } from 'react';
import type { RootNavigation } from '../lib/navigation';
import { log } from '../lib/log';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
} from 'react-native';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { supabase } from '../lib/supabase';
import LoadError from '../ui/LoadError';
import { calcAge } from '../lib/profileDisplay';
import { decryptText, getLocalPrivateKey } from '../lib/e2ee';
import { ENCRYPTED_PREVIEW, readableMessagePreview } from '../lib/messagePreview';
import { fetchHiddenMessageIds } from '../lib/messageApi';
import { colors } from '../lib/theme';
import { getAuthUser } from '../lib/authUser';
import {
  loadCachedBlocks,
  loadCachedLastMessages,
  loadCachedMatches,
  loadCachedPeerKeys,
  loadCachedProfileCards,
  loadCachedUnreadMatches,
  rememberCachedHiddenMessages,
  saveCachedBlocks,
  saveCachedMatches,
  saveCachedMessages,
  saveCachedPeerKeys,
  saveCachedProfileCards,
  saveCachedUnreadMatches,
} from '../lib/cache';
import type { CachedMessageRow, CachedProfileRow } from '../lib/cacheTypes';
import CachedPhoto from '../ui/CachedPhoto';

type MatchRow = {
  id: string;
  user_a: string;
  user_b: string;
  status?: string | null;
  matched_at: string | null;
  last_message_at: string | null;
  last_message_preview: string | null;
};

// Строка из public.profile_cards: сервер уже применил настройки приватности,
// поэтому скрытые поля приходят пустыми, а полностью скрытая анкета — с
// profile_hidden = true.
type ProfileCard = {
  id: string;
  display_name: string | null;
  photo_url: string | null;
  birth_date: string | null;
  profile_hidden: boolean;
};

type MatchItem = {
  matchId: string;
  otherUserId: string;
  otherName: string;
  otherAge: number | null;
  otherPhoto: string | null;
  matchedAt: string | null;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  hasUnread: boolean;
};

const PREVIEW_MAX_LENGTH = 60;

function isEncryptedContent(content: string): boolean {
  const compact = content.replace(/\s+/g, '');
  return compact.startsWith('{"v":1') && compact.includes('"nonce"');
}

function shorten(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > PREVIEW_MAX_LENGTH ? `${clean.slice(0, PREVIEW_MAX_LENGTH)}…` : clean;
}

// Достаёт последнее сообщение диалога и расшифровывает его на клиенте:
// сервер ключей не имеет и увидеть текст принципиально не может. Поэтому
// превью строится здесь, а matches.last_message_preview используется только
// как запасной вариант (например, для старых незашифрованных сообщений).
//
// Запрос на каждый диалог — это N+1, но в списке обычно десятки диалогов,
// а каждый запрос отдаёт одну строку по индексу (match_id, created_at).
// Серверный RPC с DISTINCT ON был бы экономнее, но потребовал бы ещё одной
// миграции: без неё список диалогов остался бы без превью.
type PreviewSource = {
  sender_id: string;
  content: string | null;
  image_path: string | null;
  deleted_at?: string | null;
};

async function buildPreviewFromMessage(
  msg: PreviewSource,
  fallback: string | null,
  myId: string,
  privateKey: Uint8Array | null,
  peerPublicKeyB64: string | null
): Promise<string | null> {
  if (msg.deleted_at) {
    return readableMessagePreview(fallback);
  }
  const mine = msg.sender_id === myId;
  const prefix = mine ? 'Вы: ' : '';

  if (msg.image_path) {
    return `${prefix}Фото`;
  }

  if (!msg.content) {
    return readableMessagePreview(fallback);
  }

  // Старое сообщение без шифрования показываем как есть.
  if (!isEncryptedContent(msg.content)) {
    const short = shorten(msg.content);
    return short ? `${prefix}${short}` : readableMessagePreview(fallback);
  }

  if (!privateKey || !peerPublicKeyB64) {
    return `${prefix}${ENCRYPTED_PREVIEW}`;
  }

  try {
    const decoded = await decryptText(privateKey, peerPublicKeyB64, msg.content);
    const short = shorten(decoded);
    return short ? `${prefix}${short}` : `${prefix}${ENCRYPTED_PREVIEW}`;
  } catch (e) {
    log.warn('Не удалось расшифровать превью сообщения:', e);
    return `${prefix}${ENCRYPTED_PREVIEW}`;
  }
}

type LatestMessageResult = {
  msg: (PreviewSource & { id: string }) | null;
  unavailable: boolean;
};

async function fetchLastMessage(matchId: string): Promise<LatestMessageResult> {
  const { data: msg, error } = await supabase
    .from('messages')
    .select('*')
    .eq('match_id', matchId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  // Сеть/сервер недоступны: вызывающий возьмёт локальный кеш.
  if (error) return { msg: null, unavailable: true };
  return {
    msg: msg ? (msg as unknown as PreviewSource & { id: string }) : null,
    unavailable: false,
  };
}

// «5 мин», «2 ч», «3 дн» — для времени последнего сообщения в списке диалогов.
function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'сейчас';
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ч`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} дн`;
  return new Date(iso).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}

function cardToProfileCard(card: CachedProfileRow | undefined): ProfileCard | undefined {
  if (!card) return undefined;
  return {
    id: card.id,
    display_name: (card.display_name as string | null) ?? null,
    photo_url: (card.photo_url as string | null) ?? null,
    birth_date: (card.birth_date as string | null) ?? null,
    profile_hidden: card.profile_hidden === true,
  };
}

export default function ChatList() {
  const navigation = useNavigation<RootNavigation>();
  const [items, setItems] = useState<MatchItem[]>([]);
  const [myId, setMyId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadMatches = useCallback(async () => {
    setLoading(true);
    setLoadError(null);

    const user = await getAuthUser();
    if (!user) {
      setLoading(false);
      setLoadError('Не удалось проверить сессию.');
      return;
    }
    const userId = user.id;
    setMyId(userId);

    // 1. Локальный кеш: список диалогов и превью показываем сразу, без сети.
    const cachedMatches = (await loadCachedMatches(userId, userId)).filter(
      (m) => m.status === 'matched'
    );
    const cachedBlocks = await loadCachedBlocks(userId, userId);
    const cachedBlockedIds = new Set<string>();
    cachedBlocks.forEach((b) => {
      cachedBlockedIds.add(b.blocker_id === userId ? b.blocked_id : b.blocker_id);
    });
    const cachedRows = cachedMatches.filter((m) => {
      const otherId = m.user_a === userId ? m.user_b : m.user_a;
      return !cachedBlockedIds.has(otherId);
    }) as unknown as MatchRow[];
    const hadCache = cachedRows.length > 0;

    let cachedPrivateKey: Uint8Array | null = null;
    if (hadCache) {
      try {
        cachedPrivateKey = await getLocalPrivateKey(userId);
      } catch (e) {
        log.warn('Не удалось прочитать локальный ключ для кеша диалогов:', e);
      }

      const cachedUnread = new Set(await loadCachedUnreadMatches(userId));
      const cachedOtherIds = Array.from(
        new Set(cachedRows.map((m) => (m.user_a === userId ? m.user_b : m.user_a)))
      );
      const [cachedCards, cachedLast, cachedKeys] = await Promise.all([
        loadCachedProfileCards(userId, cachedOtherIds),
        loadCachedLastMessages(userId, cachedRows.map((m) => m.id)),
        loadCachedPeerKeys(userId, cachedOtherIds),
      ]);

      const sortedCached = cachedRows.slice().sort((a, b) => {
        const at = a.last_message_at ?? '';
        const bt = b.last_message_at ?? '';
        if (at !== bt) {
          if (!at) return 1;
          if (!bt) return -1;
          return bt.localeCompare(at);
        }
        const am = a.matched_at ?? '';
        const bm = b.matched_at ?? '';
        return bm.localeCompare(am);
      });

      const cachedItems: MatchItem[] = await Promise.all(
        sortedCached.map(async (m) => {
          const otherId = m.user_a === userId ? m.user_b : m.user_a;
          const card = cardToProfileCard(cachedCards[otherId]);
          const hidden = card?.profile_hidden === true;
          const lastMessage = cachedLast[m.id];
          const fallbackPreview = m.last_message_preview ?? null;
          const preview = lastMessage
            ? await buildPreviewFromMessage(
                lastMessage,
                fallbackPreview,
                userId,
                cachedPrivateKey,
                cachedKeys[otherId] ?? null
              )
            : readableMessagePreview(fallbackPreview);
          return {
            matchId: m.id,
            otherUserId: otherId,
            otherName: hidden ? 'Скрытая анкета' : card?.display_name || 'Без имени',
            otherAge: hidden ? null : calcAge(card?.birth_date ?? null),
            otherPhoto: hidden ? null : card?.photo_url || null,
            matchedAt: m.matched_at ?? null,
            lastMessageAt: m.last_message_at ?? null,
            lastMessagePreview: preview ?? readableMessagePreview(fallbackPreview),
            hasUnread: cachedUnread.has(m.id),
          };
        })
      );

      setItems(cachedItems);
      setLoading(false);
      setLoadError(null);
    }

    // 2. Сеть поверх кеша.
    const { data, error } = await supabase
      .from('matches')
      .select('id, user_a, user_b, status, matched_at, last_message_at, last_message_preview')
      .eq('status', 'matched')
      .or(`user_a.eq.${userId},user_b.eq.${userId}`)
      // Порядок диалогов задаёт свежесть переписки, а не дата совпадения.
      // Раньше сортировали по matched_at, и чат с сегодняшним сообщением
      // оказывался ниже чата, который зародился месяц назад и давно молчит.
      // Сортировку делает база: клиенту тянуть всю переписку ради порядка
      // было бы слишком дорого, поэтому последнее сообщение держится
      // в matches триггером (миграция 20260926000006).
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .order('matched_at', { ascending: false });

    if (error) {
      setLoading(false);
      if (!hadCache) {
        setLoadError('Не удалось загрузить диалоги: ' + error.message);
      }
      log.warn('Ошибка загрузки совпадений:', error.message);
      return;
    }

    const fetchedRows = (data || []) as unknown as MatchRow[];
    void saveCachedMatches(
      userId,
      fetchedRows.map((m) => ({ ...m, status: m.status ?? 'matched' }))
    );

    // Заблокированные (в любую сторону) не должны оставаться видимыми в списке
    // диалогов, даже если совпадение когда-то было подтверждено.
    const { data: blocksData, error: blocksError } = await supabase
      .from('blocks')
      .select('id, blocker_id, blocked_id')
      .or(`blocker_id.eq.${userId},blocked_id.eq.${userId}`);

    let blocks = blocksData;
    if (blocksError || !blocksData) {
      blocks = cachedBlocks as unknown as typeof blocksData;
    } else {
      void saveCachedBlocks(
        userId,
        blocksData as { id: string; blocker_id: string; blocked_id: string }[]
      );
    }

    const blockedIds = new Set<string>();
    (blocks || []).forEach((b) => {
      blockedIds.add(b.blocker_id === userId ? b.blocked_id : b.blocker_id);
    });

    const rows = fetchedRows.filter((m) => {
      const otherId = m.user_a === userId ? m.user_b : m.user_a;
      return !blockedIds.has(otherId);
    });

    // Непрочитанные сообщения одним запросом, затем раскладываем по match_id.
    //
    // Запрос ограничен текущим списком диалогов. Раньше он шёл по всей
    // таблице messages и возвращал строку на каждое непрочитанное сообщение
    // вообще — чтобы построить из них Set. При тысяче непрочитанных это
    // тысяча строк, переданных по сети ради нескольких десятков идентификаторов.
    const matchIds = rows.map((m) => m.id);
    let unreadMatchIds = new Set<string>();
    if (matchIds.length > 0) {
      const { data: unreadRows, error: unreadError } = await supabase
        .from('messages')
        .select('match_id')
        .in('match_id', matchIds)
        .is('read_at', null)
        .neq('sender_id', userId);

      if (!unreadError) {
        unreadMatchIds = new Set((unreadRows || []).map((m) => m.match_id));
        void saveCachedUnreadMatches(userId, Array.from(unreadMatchIds));
      } else if (hadCache) {
        unreadMatchIds = new Set(await loadCachedUnreadMatches(userId));
      }
    }

    // Превью последнего сообщения: расшифровываем на клиенте.
    let privateKey: Uint8Array | null = null;
    if (rows.length > 0) {
      try {
        privateKey = await getLocalPrivateKey(userId);
      } catch (e) {
        log.warn('Не удалось прочитать локальный ключ для превью диалогов:', e);
      }
    }

    const otherIds = Array.from(
      new Set(rows.map((m) => (m.user_a === userId ? m.user_b : m.user_a)))
    );

    // Данные собеседников берём из profile_cards, а не из profiles: view уже
    // учитывает настройки приватности и не отдаёт скрытые фото/возраст.
    const otherProfiles = new Map<string, ProfileCard>();
    if (otherIds.length > 0) {
      const cachedCards = await loadCachedProfileCards(userId, otherIds);
      const { data: cardRows, error: cardsError } = await supabase
        .from('profile_cards')
        .select('id, display_name, photo_url, birth_date, profile_hidden')
        .in('id', otherIds);

      if (cardsError || !cardRows) {
        for (const [id, row] of Object.entries(cachedCards)) {
          const card = cardToProfileCard(row);
          if (card) otherProfiles.set(id, card);
        }
      } else {
        cardRows.forEach((row) => {
          const card = row as ProfileCard;
          otherProfiles.set(card.id, card);
        });
        if (cardRows.length > 0) {
          void saveCachedProfileCards(
            userId,
            cardRows as unknown as { id: string; [key: string]: unknown }[]
          );
        }
      }
    }

    // Публичные ключи собеседников одним запросом; при сбое сети — из кеша.
    const peerPublicKeys = new Map<string, string>();
    if (otherIds.length > 0) {
      const cachedKeys = await loadCachedPeerKeys(userId, otherIds);
      for (const [id, key] of Object.entries(cachedKeys)) {
        peerPublicKeys.set(id, key);
      }
      try {
        const { data: keyRows, error: keyError } = await supabase
          .from('profiles')
          .select('id, public_key')
          .in('id', otherIds);
        if (keyError) throw keyError;
        const fresh: Record<string, string> = {};
        (keyRows || []).forEach((row) => {
          const r = row as { id: string; public_key: string | null };
          if (r.public_key) {
            peerPublicKeys.set(r.id, r.public_key);
            fresh[r.id] = r.public_key;
          }
        });
        if (Object.keys(fresh).length > 0) {
          void saveCachedPeerKeys(userId, fresh);
        }
      } catch (e) {
        log.warn('Не удалось прочитать публичные ключи для превью диалогов:', e);
      }
    }

    const latestByMatch = new Map<string, LatestMessageResult>();
    await Promise.all(
      rows.map(async (m) => {
        latestByMatch.set(m.id, await fetchLastMessage(m.id));
      })
    );

    // Сообщение, скрытое пользователем «у себя», не расшифровываем и не
    // сохраняем: иначе оно всплыло бы в превью списка диалогов.
    const latestIds = rows
      .map((m) => latestByMatch.get(m.id)?.msg?.id)
      .filter((id): id is string => !!id);
    const hiddenLatest = await fetchHiddenMessageIds(userId, latestIds);
    if (hiddenLatest.size > 0) {
      void rememberCachedHiddenMessages(userId, Array.from(hiddenLatest));
    }
    for (const m of rows) {
      const latest = latestByMatch.get(m.id)?.msg;
      if (latest && !hiddenLatest.has(latest.id)) {
        // Последнее сообщение сохраняем в кеш: офлайн-список диалогов
        // построит превью из него, не ходя в сеть. В кеше только ciphertext.
        void saveCachedMessages(userId, [latest as unknown as CachedMessageRow]);
      }
    }

    const previewByMatch = new Map<string, string | null>();
    const cachedLastForNetwork = await loadCachedLastMessages(userId, matchIds);
    await Promise.all(
      rows.map(async (m) => {
        const otherId = m.user_a === userId ? m.user_b : m.user_a;
        const peerKey = peerPublicKeys.get(otherId) ?? null;
        const latest = latestByMatch.get(m.id);
        if (latest && !latest.unavailable) {
          const msg = latest.msg;
          if (!msg) {
            previewByMatch.set(m.id, readableMessagePreview(m.last_message_preview));
          } else if (hiddenLatest.has(msg.id)) {
            previewByMatch.set(m.id, readableMessagePreview(m.last_message_preview));
          } else {
            previewByMatch.set(
              m.id,
              await buildPreviewFromMessage(
                msg,
                m.last_message_preview,
                userId,
                privateKey,
                peerKey
              )
            );
          }
          return;
        }
        // Сеть недоступна — превью из последнего кешированного сообщения.
        const cachedMsg = cachedLastForNetwork[m.id];
        if (cachedMsg) {
          previewByMatch.set(
            m.id,
            await buildPreviewFromMessage(
              cachedMsg,
              m.last_message_preview,
              userId,
              privateKey,
              peerKey
            )
          );
        } else {
          previewByMatch.set(m.id, readableMessagePreview(m.last_message_preview));
        }
      })
    );

    const mapped: MatchItem[] = rows.map((m) => {
      const iAmUserA = m.user_a === userId;
      const otherId = iAmUserA ? m.user_b : m.user_a;
      const otherProfile = otherProfiles.get(otherId);
      const hidden = otherProfile?.profile_hidden === true;
      return {
        matchId: m.id,
        otherUserId: otherId,
        otherName: hidden ? 'Скрытая анкета' : otherProfile?.display_name || 'Без имени',
        otherAge: hidden ? null : calcAge(otherProfile?.birth_date ?? null),
        otherPhoto: hidden ? null : otherProfile?.photo_url || null,
        matchedAt: m.matched_at,
        lastMessageAt: m.last_message_at,
        lastMessagePreview:
          previewByMatch.get(m.id) ?? readableMessagePreview(m.last_message_preview),
        hasUnread: unreadMatchIds.has(m.id),
      };
    });

    setLoading(false);
    setItems(mapped);
  }, []);

  useFocusEffect(
    useCallback(() => {
      loadMatches();
    }, [loadMatches])
  );

  // Пока экран открыт, обновляем список при новом сообщении или отметке
  // "прочитано" — иначе не увидим новое сообщение, не выходя с экрана.
  //
  // Перезагрузка отложена: событие приходит на каждое сообщение, а loadMatches
  // тянет весь список целиком (совпадения с профилями, блокировки, непрочитанные).
  // При серии сообщений это десятки одинаковых перезагрузок подряд — сначала
  // подождём, пока поток уляжется, и перезагрузим один раз.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;

    const channel = supabase
      .channel('chatlist-messages-watcher')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'messages' }, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          loadMatches();
        }, 800);
      })
      .subscribe();

    return () => {
      if (timer) clearTimeout(timer);
      supabase.removeChannel(channel);
    };
  }, [loadMatches]);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    );
  }

  if (loadError) {
    return <LoadError message={loadError} onRetry={loadMatches} />;
  }

  if (items.length === 0) {
    return (
      <View style={styles.center}>
        <Text style={styles.emptyTitle}>Пока нет совпадений</Text>
        <Text style={styles.emptyBody}>
          Когда вы понравитесь друг другу взаимно, переписка появится здесь.
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {items.map((item) => (
        <TouchableOpacity
          key={item.matchId}
          style={styles.row}
          onPress={() =>
            navigation.navigate('Chat', {
              matchId: item.matchId,
              otherUserId: item.otherUserId,
              otherName: item.otherName,
              otherAge: item.otherAge,
            })
          }
        >
          {item.otherPhoto ? (
            <CachedPhoto userId={myId} url={item.otherPhoto} style={styles.avatar} />
          ) : (
            <View style={[styles.avatar, styles.avatarPlaceholder]}>
              <Text style={styles.avatarPlaceholderText}>
                {item.otherName.charAt(0).toUpperCase()}
              </Text>
            </View>
          )}
          <View style={styles.rowBody}>
            <View style={styles.rowTop}>
              <Text style={styles.name} numberOfLines={1}>
                {item.otherName}
                {item.otherAge ? `, ${item.otherAge}` : ''}
              </Text>
              {item.lastMessageAt && <Text style={styles.time}>{timeAgo(item.lastMessageAt)}</Text>}
            </View>
            <Text
              style={[styles.hint, item.hasUnread && styles.hintUnread]}
              numberOfLines={1}
            >
              {item.lastMessagePreview || 'Переписка ещё не началась'}
            </Text>
          </View>
          {item.hasUnread && <View style={styles.unreadDot} />}
        </TouchableOpacity>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, backgroundColor: colors.bg },
  emptyTitle: { fontSize: 18, fontWeight: '600', marginBottom: 8, color: colors.textPrimary },
  emptyBody: { fontSize: 14, color: colors.textSecondary, textAlign: 'center' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  avatar: { width: 52, height: 52, borderRadius: 26, marginRight: 12, backgroundColor: colors.border },
  avatarPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  avatarPlaceholderText: { fontSize: 18, fontWeight: '600', color: colors.textMuted },
  rowBody: { flex: 1 },
  rowTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  name: { fontSize: 16, fontWeight: '600', color: colors.textPrimary, flexShrink: 1 },
  time: { fontSize: 12, color: colors.textFaint },
  hint: { fontSize: 13, color: colors.textMuted, marginTop: 2 },
  hintUnread: { color: colors.textPrimary, fontWeight: '600' },
  unreadDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.accent, marginLeft: 8 },
});
