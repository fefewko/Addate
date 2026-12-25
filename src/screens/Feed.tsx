// src/screens/Feed.tsx
import React, { useEffect, useLayoutEffect, useState, useCallback } from 'react';
import type { RootNavigation } from '../lib/navigation';
import { log } from '../lib/log';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, ScrollView } from 'react-native';
import { appAlert } from '../lib/alert';
import { useNavigation } from '@react-navigation/native';
import * as Location from 'expo-location';
import Ionicons from '@expo/vector-icons/Ionicons';
import { supabase } from '../lib/supabase';
import { getAuthUser } from '../lib/authUser';
import {
  loadCachedFeed,
  removeCachedFeedItem,
  replaceCachedFeed,
  saveCachedMatches,
  saveCachedProfileCards,
  removeCachedMatch,
} from '../lib/cache';
import CachedPhoto from '../ui/CachedPhoto';
import { getMyCoordinates } from '../lib/location';
import { likeProfile } from '../lib/matches';
import { SOBRIETY_LABEL, SUBSTANCE_LABEL, SobrietyStatus, calcAge, formatDistance } from '../lib/profileDisplay';
import { colors } from '../lib/theme';

type Profile = {
  id: string;
  display_name: string | null;
  birth_date: string | null;
  city: string | null;
  bio: string | null;
  sobriety_status: SobrietyStatus;
  substance_type: string[] | null;
  photo_url: string | null;
  photos_visible: boolean;
  // null — пользователь скрыл онлайн-статус, точка not rendered.
  is_online: boolean | null;
  last_active_at: string | null;
  distanceKm?: number;
};

// Строка, которую возвращает feed_profiles: та же анкета, но с расстоянием
// от сервера вместо клиентского поля distanceKm.
type FeedRow = Omit<Profile, 'distanceKm'> & { distance_km: number | null };

function toProfile(row: FeedRow): Profile {
  return { ...row, distanceKm: row.distance_km ?? undefined };
}

function toFeedRow(profile: Profile): FeedRow {
  const { distanceKm, ...rest } = profile;
  return { ...rest, distance_km: distanceKm ?? null };
}

export default function Feed() {
  const navigation = useNavigation<RootNavigation>();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [loading, setLoading] = useState(true);
  const [actingOnId, setActingOnId] = useState<string | null>(null);
  const [myId, setMyId] = useState<string | null>(null);
  const [lastSkipped, setLastSkipped] = useState<{ matchId: string; profile: Profile } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const updateMyLocation = useCallback(async (userId: string) => {
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') return; // молча пропускаем — фича необязательная

      const position = await Location.getCurrentPositionAsync({});
      await supabase
        .from('profiles')
        .update({ latitude: position.coords.latitude, longitude: position.coords.longitude })
        .eq('id', userId);
    } catch (e) {
      log.warn('Не удалось получить геопозицию:', e);
    }
  }, []);

  // silent=true — фоновое обновление: список на экране не подменяем
  // спиннером, чтобы мигание каждые пару минут не раздражало.
  const loadFeed = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setLoadError(null);
      }

      const user = await getAuthUser();

      // Раньше здесь был просто `return`, из-за чего loading навсегда
      // оставался true и экран висел на спиннере при любом сбое сессии.
      if (!user) {
        setLoading(false);
        setLoadError('Не удалось проверить сессию.');
        return;
      }

      const userId = user.id;
      setMyId(userId);

      // Сначала показываем локальный кеш ленты: экран открывается сразу,
      // даже без сети. Сеть затем обновляет список в фоне.
      const cached = await loadCachedFeed(userId, 'feed');
      const hadCache = cached.length > 0;
      if (hadCache) {
        setProfiles(
          cached.map((entry) => toProfile(entry.payload as unknown as FeedRow))
        );
        setLoading(false);
        setLoadError(null);
      }

      await updateMyLocation(userId);

      // Кого я уже поставил лайк/скип, или кто уже совпал со мной (в любом направлении)
      const { data: actedData, error: actedError } = await supabase
        .from('matches')
        .select('id, user_a, user_b, status')
        .or(`user_a.eq.${userId},user_b.eq.${userId}`);

      if (!actedError && actedData) {
        void saveCachedMatches(
          userId,
          actedData as { id: string; user_a: string; user_b: string; status?: string | null }[]
        );
      }

      const actedIds = (actedData || []).map((m) => (m.user_a === userId ? m.user_b : m.user_a));

      // Анкеты запрашиваем одним вызовом feed_profiles. Список исключений
      // раньше уходил в URL через .not('id','in','(...)') и переставал
      // помещаться в запрос примерно после 200 рассмотренных анкет.
      // Аргументы RPC уходят в теле POST, поэтому такой границы нет.
      // Заблокированные и входящие лайки отфильтровывает сама функция.
      const myLocation = await getMyCoordinates();

      const { data, error } = await supabase.rpc('feed_profiles', {
        excluded_ids: [userId, ...actedIds],
        viewer_lat: myLocation?.latitude ?? null,
        viewer_lng: myLocation?.longitude ?? null,
        row_limit: 20,
        row_offset: 0,
      });

      if (error) {
        log.warn('Ошибка загрузки ленты:', error.message);
        setLoading(false);
        if (!hadCache) {
          setLoadError('Не удалось загрузить анкеты: ' + error.message);
        }
        return;
      }

      const loaded = (data || []) as FeedRow[];

      setLoading(false);
      setLoadError(null);
      setProfiles(loaded.map(toProfile));

      // Сохраняем в кеш: сами анкеты (для ProfileDetail) и порядок ленты.
      void saveCachedProfileCards(
        userId,
        loaded as unknown as { id: string; [key: string]: unknown }[]
      );
      void replaceCachedFeed(
        userId,
        'feed',
        loaded.map((row) => ({
          profileId: row.id,
          payload: row as unknown as { id: string; [key: string]: unknown },
        }))
      );
    },
    [updateMyLocation]
  );

  // Лента не перезагружалась никогда, кроме первого открытия: активной
  // перезагрузки и pull-to-refresh не было, и как только список заканчивался,
  // экран показывал «Анкет пока нет» даже когда анкеты в базе были.
  //
  // Автообновление по таймеру здесь было вредным по трём причинам: оно
  // подменяло карточку под пользователем, пока он её читает, и — главное —
  // каждый вызов loadFeed() дёргал updateMyLocation(), то есть заново просил
  // разрешение на геолокацию и брал GPS-фикс раз в минуту. Свежие анкеты и так
  // подтягиваются автоматически: когда очередь кончается, dropFromFeed()
  // зовёт loadFeed(true) за следующей пачкой.
  useEffect(() => {
    loadFeed();
  }, [loadFeed]);

  // Кнопка обновления в шапке. Эффект объявлен после loadFeed, чтобы в
  // зависимостях не оказалась переменная, которая ещё не инициализирована.
  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <View style={{ flexDirection: 'row' }}>
          <TouchableOpacity onPress={() => loadFeed(true)} style={{ paddingHorizontal: 10 }}>
            <Ionicons name="refresh" size={22} color={colors.textPrimary} />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => navigation.navigate('IncomingLikes')}
            style={{ paddingHorizontal: 12 }}
          >
            <Ionicons name="heart-outline" size={22} color={colors.textPrimary} />
          </TouchableOpacity>
        </View>
      ),
    });
  }, [navigation, loadFeed]);

  async function handleAction(target: Profile, action: 'like' | 'skip') {
    if (!myId) return;
    setActingOnId(target.id);

    // Если текущая анкера была последней в очереди, сразу берём следующую
    // пачку. Без этого пользователь, пролистав ленту до конца, упирался в
    // «Анкет пока нет» и был вынужден жать «Обновить» вручную.
    const dropFromFeed = () => {
      setProfiles((prev) => prev.filter((p) => p.id !== target.id));
      void removeCachedFeedItem(myId, 'feed', target.id);
      if (profiles.length <= 1) {
        loadFeed(true);
      }
    };

    if (action === 'skip') {
      const { data: inserted } = await supabase
        .from('matches')
        .insert({ user_a: myId, user_b: target.id, status: 'rejected' })
        .select('id')
        .single();

      if (inserted) {
        setLastSkipped({ matchId: inserted.id, profile: target });
        void saveCachedMatches(myId, [
          { id: inserted.id, user_a: myId, user_b: target.id, status: 'rejected' },
        ]);
      }
      dropFromFeed();
      setActingOnId(null);
      return;
    }

    setLastSkipped(null);

    const result = await likeProfile(myId, target.id);
    if (result.matchId) {
      void saveCachedMatches(myId, [
        {
          id: result.matchId,
          user_a: myId,
          user_b: target.id,
          status: result.matched ? 'matched' : 'pending',
          matched_at: result.matched ? new Date().toISOString() : null,
        },
      ]);
    }
    dropFromFeed();
    setActingOnId(null);

    if (result.matched) {
      const age = calcAge(target.birth_date);
      appAlert.alert('Это совпадение! 🎉', `Вы с ${target.display_name || 'этим человеком'} понравились друг другу.`, [
        {
          text: 'Написать сообщение',
          onPress: () =>
            navigation.navigate('Chat', {
              matchId: result.matchId,
              otherUserId: target.id,
              otherName: target.display_name,
              otherAge: age,
            }),
        },
        { text: 'Продолжить смотреть анкеты', style: 'cancel' },
      ]);
    }
  }

  async function handleUndoSkip() {
    if (!lastSkipped) return;
    const { matchId, profile } = lastSkipped;

    // Удаляем запись только если это всё ещё наш собственный скип.
    // Условие по status — не подстраховка, а требование политики
    // «Отмена своего скипа»: если человек успел поставить лайк в ответ,
    // likeProfile() перевёл пару в 'pending', и удаление уничтожило бы его лайк.
    const { data: removed, error } = await supabase
      .from('matches')
      .delete()
      .eq('id', matchId)
      .eq('status', 'rejected')
      .select('id');

    // Анкета в любом случае возвращается в ленту.
    setProfiles((prev) => [profile, ...prev]);
    setLastSkipped(null);

    if (myId) {
      const cached = await loadCachedFeed(myId, 'feed');
      if (!cached.some((entry) => entry.profileId === profile.id)) {
        void replaceCachedFeed(myId, 'feed', [
          {
            profileId: profile.id,
            payload: toFeedRow(profile) as unknown as { id: string; [key: string]: unknown },
          },
          ...cached,
        ]);
      }
    }

    if (error) {
      appAlert.alert('Ошибка', 'Не удалось вернуть анкету: ' + error.message);
      return;
    }

    if (removed && removed.length > 0 && myId) {
      void removeCachedMatch(myId, matchId);
    }

    if (!removed || removed.length === 0) {
      // Пара перекрыта лайком — вернуть в ленту можно, но пользователь
      // должен знать, что лайк уже учтён и совпадение может произойти сразу.
      appAlert.alert('Обратите внимание', 'Этот человек успел поставить вам лайк, пока вы его пропускали. Анкета возвращена в ленту — лайкните, чтобы создать совпадение.');
    }
  }

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    );
  }

  if (loadError) {
    return (
      <View style={styles.center}>
        <Text style={styles.emptyTitle}>Не удалось загрузить</Text>
        <Text style={styles.emptyBody}>{loadError}</Text>
        <TouchableOpacity style={styles.refreshButton} onPress={() => loadFeed()}>
          <Text style={styles.refreshButtonText}>Повторить</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (profiles.length === 0) {
    return (
      <View style={styles.center}>
        <Text style={styles.emptyTitle}>Анкет пока нет</Text>
        <Text style={styles.emptyBody}>
          Загляните позже — новые анкеты появляются по мере роста сообщества.
        </Text>
        <TouchableOpacity style={styles.refreshButton} onPress={() => loadFeed()}>
          <Text style={styles.refreshButtonText}>Обновить</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const current = profiles[0];
  const age = calcAge(current.birth_date);
  const busy = actingOnId === current.id;

  return (
    <View style={styles.container}>
      <TouchableOpacity
        activeOpacity={0.9}
        onPress={() => navigation.navigate('ProfileDetail', { profileId: current.id })}
      >
        {current.photo_url ? (
          <CachedPhoto userId={myId} url={current.photo_url} style={styles.photo} />
        ) : (
          <View style={[styles.photo, styles.photoPlaceholder]}>
            <Text style={styles.photoPlaceholderText}>
              {current.photos_visible ? 'Нет фото' : 'Фото скрыто'}
            </Text>
          </View>
        )}
      </TouchableOpacity>

      <ScrollView style={styles.infoScroll} contentContainerStyle={styles.infoContent}>
        <View style={styles.nameRow}>
          <Text style={styles.name}>
            {current.display_name || 'Без имени'}
            {age ? `, ${age}` : ''}
          </Text>
          {current.is_online !== null && (
            <View
              style={[
                styles.onlineDot,
                { backgroundColor: current.is_online ? colors.success : colors.offline },
              ]}
            />
          )}
        </View>
        {current.substance_type && current.substance_type.length > 0 && (
          <View style={styles.tagsRow}>
            {current.substance_type.map((s) => (
              <View key={s} style={styles.tag}>
                <Text style={styles.tagText}>{SUBSTANCE_LABEL[s] || s}</Text>
              </View>
            ))}
          </View>
        )}
        {current.city && <Text style={styles.city}>{current.city}</Text>}
        {formatDistance(current.distanceKm) && (
          <Text style={styles.distance}>{formatDistance(current.distanceKm)}</Text>
        )}
        <Text style={styles.sobriety}>{SOBRIETY_LABEL[current.sobriety_status]}</Text>
        {current.bio && <Text style={styles.bio}>{current.bio}</Text>}
      </ScrollView>

      {lastSkipped && (
        <TouchableOpacity style={styles.undoRow} onPress={handleUndoSkip}>
          <Ionicons name="arrow-undo" size={16} color={colors.accent} />
          <Text style={styles.undoText}>Вернуть {lastSkipped.profile.display_name || 'анкету'}</Text>
        </TouchableOpacity>
      )}

      <View style={styles.actionsRow}>
        <TouchableOpacity
          style={styles.skipButton}
          onPress={() => handleAction(current, 'skip')}
          disabled={busy}
        >
          <Ionicons name="close" size={28} color={colors.textSecondary} />
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.heartButton}
          onPress={() => handleAction(current, 'like')}
          disabled={busy}
        >
          {busy ? (
            <ActivityIndicator color={colors.white} size="small" />
          ) : (
            <Ionicons name="heart" size={28} color={colors.white} />
          )}
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, backgroundColor: colors.bg },
  emptyTitle: { fontSize: 18, fontWeight: '600', marginBottom: 8, color: colors.textPrimary },
  emptyBody: { fontSize: 14, color: colors.textSecondary, textAlign: 'center', marginBottom: 20 },
  refreshButton: { backgroundColor: colors.accent, borderRadius: 8, paddingVertical: 12, paddingHorizontal: 24 },
  refreshButtonText: { color: colors.white, fontWeight: '600' },
  container: { flex: 1, backgroundColor: colors.bg },
  photo: { width: '100%', height: 380, backgroundColor: colors.border },
  photoPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  photoPlaceholderText: { color: colors.textMuted },
  infoScroll: { flex: 1 },
  infoContent: { padding: 16 },
  name: { fontSize: 20, fontWeight: '700', marginBottom: 4, color: colors.textPrimary },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  onlineDot: { width: 9, height: 9, borderRadius: 5, marginBottom: 4 },
  city: { fontSize: 15, color: colors.textSecondary, marginBottom: 4 },
  tagsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  tag: { backgroundColor: colors.surface, borderRadius: 14, paddingVertical: 5, paddingHorizontal: 12 },
  tagText: { color: colors.textPrimary, fontSize: 13 },
  distance: { fontSize: 13, color: colors.textSecondary, marginBottom: 4, fontStyle: 'italic' },
  sobriety: { fontSize: 14, color: colors.accent, fontWeight: '600', marginBottom: 10 },
  bio: { fontSize: 15, color: colors.textPrimary, lineHeight: 21 },
  actionsRow: { flexDirection: 'row', gap: 12, padding: 16 },
  undoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 8,
  },
  undoText: { color: colors.accent, fontSize: 13, fontWeight: '600' },
  skipButton: {
    flex: 1,
    backgroundColor: colors.surface,
    borderRadius: 10,
    padding: 16,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.border,
  },
  heartButton: { flex: 1, backgroundColor: colors.accent, borderRadius: 10, padding: 16, alignItems: 'center' },
});
