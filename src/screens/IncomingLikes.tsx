// src/screens/IncomingLikes.tsx
import React, { useCallback, useState } from 'react';
import type { RootNavigation } from '../lib/navigation';
import { log } from '../lib/log';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, ScrollView } from 'react-native';
import { appAlert } from '../lib/alert';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { supabase } from '../lib/supabase';
import { getAuthUser } from '../lib/authUser';
import {
  loadCachedBlocks,
  loadCachedIncomingLikes,
  loadCachedProfileCards,
  removeCachedIncomingLike,
  saveCachedBlocks,
  saveCachedIncomingLikes,
  saveCachedMatches,
  saveCachedProfileCards,
} from '../lib/cache';
import CachedPhoto from '../ui/CachedPhoto';
import LoadError from '../ui/LoadError';
import { likeProfile } from '../lib/matches';
import { colors } from '../lib/theme';
import { SOBRIETY_LABEL, SobrietyStatus, calcAge } from '../lib/profileDisplay';

type IncomingLike = {
  matchId: string;
  userId: string;
  displayName: string | null;
  birthDate: string | null;
  city: string | null;
  bio: string | null;
  sobrietyStatus: SobrietyStatus;
  photoUrl: string | null;
  photosVisible: boolean;
  profileHidden: boolean;
};

type ProfileCard = {
  id: string;
  display_name: string | null;
  birth_date: string | null;
  city: string | null;
  bio: string | null;
  sobriety_status: SobrietyStatus | null;
  photo_url: string | null;
  photos_visible: boolean;
  profile_hidden: boolean;
};

function mapIncomingLike(
  matchId: string,
  userId: string,
  card: Partial<ProfileCard> | undefined
): IncomingLike {
  const hidden = card?.profile_hidden === true;
  return {
    matchId,
    userId,
    displayName: hidden ? 'Скрытая анкета' : card?.display_name ?? null,
    birthDate: hidden ? null : card?.birth_date ?? null,
    city: hidden ? null : card?.city ?? null,
    bio: hidden ? null : card?.bio ?? null,
    sobrietyStatus: hidden
      ? 'ne_ukazano'
      : ((card?.sobriety_status as SobrietyStatus | null) ?? 'ne_ukazano'),
    photoUrl: hidden ? null : card?.photo_url ?? null,
    photosVisible: hidden ? false : card?.photos_visible ?? false,
    profileHidden: hidden,
  };
}

export default function IncomingLikes() {
  const navigation = useNavigation<RootNavigation>();
  const [items, setItems] = useState<IncomingLike[]>([]);
  const [loading, setLoading] = useState(true);
  const [myId, setMyId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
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

    // 1. Локальный кеш лайков + анкет лайкнувших.
    const cachedLikes = await loadCachedIncomingLikes(userId);
    const hadCache = cachedLikes.length > 0;
    if (hadCache) {
      const cachedCards = await loadCachedProfileCards(
        userId,
        cachedLikes.map((l) => l.userId)
      );
      setItems(
        cachedLikes.map((l) =>
          mapIncomingLike(
            l.matchId,
            l.userId,
            cachedCards[l.userId] as unknown as Partial<ProfileCard> | undefined
          )
        )
      );
      setLoading(false);
      setLoadError(null);
    }

    // 2. Сеть.
    const { data: blocksData, error: blocksError } = await supabase
      .from('blocks')
      .select('id, blocker_id, blocked_id')
      .or(`blocker_id.eq.${userId},blocked_id.eq.${userId}`);

    let blocks = blocksData;
    if (blocksError || !blocksData) {
      blocks = (await loadCachedBlocks(userId, userId)) as unknown as typeof blocksData;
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

    const { data, error } = await supabase
      .from('matches')
      .select('id, user_a, created_at')
      .eq('user_b', userId)
      .eq('status', 'pending')
      .order('created_at', { ascending: false });

    setLoading(false);

    if (error) {
      if (!hadCache) {
        setLoadError('Не удалось загрузить лайки: ' + error.message);
      }
      log.warn('Ошибка загрузки лайков:', error.message);
      return;
    }

    const rows = (
      (data as { id: string; user_a: string; created_at?: string | null }[]) || []
    ).filter((m) => !blockedIds.has(m.user_a));

    void saveCachedIncomingLikes(
      userId,
      rows.map((m) => ({ matchId: m.id, userId: m.user_a, createdAt: m.created_at ?? null }))
    );

    // Анкеты лайкнувших читаем из profile_cards: сервер уже применил их
    // настройки приватности и не отдаст скрытые поля.
    const cards = new Map<string, ProfileCard>();
    const likerIds = Array.from(new Set(rows.map((m) => m.user_a)));
    if (likerIds.length > 0) {
      const { data: cardRows } = await supabase
        .from('profile_cards')
        .select(
          'id, display_name, birth_date, city, bio, sobriety_status, photo_url, photos_visible, profile_hidden'
        )
        .in('id', likerIds);

      (cardRows || []).forEach((row) => {
        const card = row as ProfileCard;
        cards.set(card.id, card);
      });
      if (cardRows && cardRows.length > 0) {
        void saveCachedProfileCards(
          userId,
          cardRows as unknown as { id: string; [key: string]: unknown }[]
        );
      }
    }

    const mapped: IncomingLike[] = rows.map((m) =>
      mapIncomingLike(m.id, m.user_a, cards.get(m.user_a))
    );

    setItems(mapped);
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load])
  );

  async function handleLikeBack(item: IncomingLike) {
    if (!myId) return;
    setBusyId(item.userId);

    const result = await likeProfile(myId, item.userId);
    setItems((prev) => prev.filter((i) => i.matchId !== item.matchId));
    void removeCachedIncomingLike(myId, item.matchId);
    if (result.matchId) {
      void saveCachedMatches(myId, [
        {
          id: result.matchId,
          user_a: myId,
          user_b: item.userId,
          status: result.matched ? 'matched' : 'pending',
          matched_at: result.matched ? new Date().toISOString() : null,
        },
      ]);
    }
    setBusyId(null);

    if (result.matched) {
      const age = calcAge(item.birthDate);
      appAlert.alert('Это совпадение! 🎉', `Вы с ${item.displayName || 'этим человеком'} понравились друг другу.`, [
        {
          text: 'Написать сообщение',
          onPress: () =>
            navigation.navigate('Chat', {
              matchId: result.matchId,
              otherUserId: item.userId,
              otherName: item.displayName,
              otherAge: age,
            }),
        },
        { text: 'Продолжить', style: 'cancel' },
      ]);
    }
  }

  async function handleSkip(item: IncomingLike) {
    setBusyId(item.userId);
    await supabase.from('matches').update({ status: 'rejected' }).eq('id', item.matchId);
    setItems((prev) => prev.filter((i) => i.matchId !== item.matchId));
    if (myId) {
      void removeCachedIncomingLike(myId, item.matchId);
      void saveCachedMatches(myId, [
        {
          id: item.matchId,
          user_a: item.userId,
          user_b: myId,
          status: 'rejected',
        },
      ]);
    }
    setBusyId(null);
  }

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    );
  }

  if (loadError) {
    return <LoadError message={loadError} onRetry={load} />;
  }

  if (items.length === 0) {
    return (
      <View style={styles.center}>
        <Text style={styles.emptyTitle}>Пока никто не лайкнул</Text>
        <Text style={styles.emptyBody}>Как только кто-то отметит вашу анкету — она появится здесь.</Text>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.list}>
      {items.map((item) => {
        const age = calcAge(item.birthDate);
        const busy = busyId === item.userId;

        return (
          <View key={item.matchId} style={styles.card}>
            {item.photoUrl ? (
              <CachedPhoto userId={myId} url={item.photoUrl} style={styles.photo} />
            ) : (
              <View style={[styles.photo, styles.photoPlaceholder]}>
                <Text style={styles.photoPlaceholderText}>
                  {item.photosVisible ? 'Нет фото' : 'Фото скрыто'}
                </Text>
              </View>
            )}

            <View style={styles.cardBody}>
              <Text style={styles.name}>
                {item.displayName || 'Без имени'}
                {age ? `, ${age}` : ''}
              </Text>
              {item.city && <Text style={styles.city}>{item.city}</Text>}
              {!item.profileHidden && (
                <Text style={styles.sobriety}>{SOBRIETY_LABEL[item.sobrietyStatus]}</Text>
              )}
              {item.bio && <Text style={styles.bio}>{item.bio}</Text>}
            </View>

            <View style={styles.actionsRow}>
              <TouchableOpacity style={styles.skipButton} onPress={() => handleSkip(item)} disabled={busy}>
                <Ionicons name="close" size={26} color={colors.textSecondary} />
              </TouchableOpacity>
              <TouchableOpacity style={styles.heartButton} onPress={() => handleLikeBack(item)} disabled={busy}>
                {busy ? <ActivityIndicator color={colors.white} size="small" /> : <Ionicons name="heart" size={26} color={colors.white} />}
              </TouchableOpacity>
            </View>
          </View>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, backgroundColor: colors.bg },
  emptyTitle: { fontSize: 18, fontWeight: '600', marginBottom: 8, color: colors.textPrimary },
  emptyBody: { fontSize: 14, color: colors.textSecondary, textAlign: 'center' },
  list: { padding: 16, backgroundColor: colors.bg },
  card: { borderWidth: 1, borderColor: colors.border, borderRadius: 12, marginBottom: 16, overflow: 'hidden' },
  photo: { width: '100%', height: 240, backgroundColor: colors.surface },
  photoPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  photoPlaceholderText: { color: colors.textFaint },
  cardBody: { padding: 14 },
  name: { fontSize: 18, fontWeight: '600', marginBottom: 4, color: colors.textPrimary },
  city: { fontSize: 14, color: colors.textSecondary, marginBottom: 4 },
  sobriety: { fontSize: 13, color: colors.accent, fontWeight: '600', marginBottom: 8 },
  bio: { fontSize: 14, color: colors.textPrimary, lineHeight: 20 },
  actionsRow: { flexDirection: 'row', gap: 12, padding: 14, paddingTop: 0 },
  skipButton: {
    flex: 1,
    backgroundColor: colors.surface,
    borderRadius: 10,
    padding: 14,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.border,
  },
  heartButton: { flex: 1, backgroundColor: colors.accent, borderRadius: 10, padding: 14, alignItems: 'center' },
});
