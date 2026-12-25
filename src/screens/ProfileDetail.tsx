// src/screens/ProfileDetail.tsx
import React, { useCallback, useEffect, useState } from 'react';
import type { RootNavigation, RootParamList } from '../lib/navigation';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Dimensions,
} from 'react-native';
import { useNavigation, useRoute } from '@react-navigation/native';
import type { RouteProp } from '@react-navigation/native';
import { supabase } from '../lib/supabase';
import { getAuthUser } from '../lib/authUser';
import {
  loadCachedMatches,
  loadCachedProfileCard,
  saveCachedMatches,
  saveCachedProfileCards,
} from '../lib/cache';
import CachedPhoto from '../ui/CachedPhoto';
import LoadError from '../ui/LoadError';
import { getMyCoordinates } from '../lib/location';
import { SOBRIETY_LABEL, SUBSTANCE_LABEL, SobrietyStatus, calcAge, formatDate, formatLastActive } from '../lib/profileDisplay';
import { colors } from '../lib/theme';

type FullProfile = {
  id: string;
  is_own: boolean;
  display_name: string | null;
  birth_date: string | null;
  city: string | null;
  bio: string | null;
  height_cm: number | null;
  weight_kg: number | null;
  sobriety_status: SobrietyStatus;
  sobriety_since: string | null;
  substance_type: string[] | null;
  photo_url: string | null;
  additional_photos: string[] | null;
  is_online: boolean | null;
  last_active_at: string | null;
  photos_visible: boolean;
  profile_hidden: boolean;
};

const screenWidth = Dimensions.get('window').width;

export default function ProfileDetail() {
  const navigation = useNavigation<RootNavigation>();
  const route = useRoute<RouteProp<RootParamList, 'ProfileDetail'>>();
  const { profileId, fromChat } = route.params;

  const [profile, setProfile] = useState<FullProfile | null>(null);
  const [myId, setMyId] = useState<string | null>(null);
  const [distanceKm, setDistanceKm] = useState<number | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [matchInfo, setMatchInfo] = useState<{ matchId: string; status: 'pending' | 'matched' | 'rejected' } | null>(
    null
  );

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

    // 1. Локальный кеш: анкета и статус совпадения показываются сразу.
    const cached = await loadCachedProfileCard(userId, profileId);
    const hadCache = !!cached;
    if (cached) {
      setProfile(cached as unknown as FullProfile);
      setLoading(false);
      setLoadError(null);
    }

    const cachedMatches = await loadCachedMatches(userId, userId);
    const cachedMatch = cachedMatches.find(
      (m) =>
        (m.user_a === userId && m.user_b === profileId) ||
        (m.user_a === profileId && m.user_b === userId)
    );
    if (cachedMatch) {
      const status =
        cachedMatch.status === 'pending' ||
        cachedMatch.status === 'matched' ||
        cachedMatch.status === 'rejected'
          ? cachedMatch.status
          : 'pending';
      setMatchInfo({ matchId: cachedMatch.id, status });
    }

    // 2. Сеть поверх кеша.
    const { data, error } = await supabase
      .from('profile_cards')
      .select(
        'id, is_own, display_name, birth_date, city, bio, height_cm, weight_kg, sobriety_status, sobriety_since, substance_type, photo_url, additional_photos, is_online, last_active_at, photos_visible, profile_hidden'
      )
      .eq('id', profileId)
      .maybeSingle();

    if (error) {
      setLoading(false);
      if (!hadCache) {
        setLoadError('Не удалось загрузить анкету: ' + error.message);
      }
      return;
    }

    if (data) {
      setProfile(data as FullProfile);
      void saveCachedProfileCards(userId, [
        data as unknown as { id: string; [key: string]: unknown },
      ]);
    }

    // Проверяем совпадение в ОБЕ стороны — иначе не узнаем про matched,
    // если собеседник лайкнул первым.
    const { data: existingMatch, error: matchError } = await supabase
      .from('matches')
      .select('id, status, user_a, user_b')
      .or(`and(user_a.eq.${userId},user_b.eq.${profileId}),and(user_a.eq.${profileId},user_b.eq.${userId})`)
      .maybeSingle();
    if (!matchError) {
      setMatchInfo(
        existingMatch
          ? {
              matchId: existingMatch.id,
              status: existingMatch.status as 'pending' | 'matched' | 'rejected',
            }
          : null
      );
      if (existingMatch) {
        void saveCachedMatches(userId, [
          existingMatch as {
            id: string;
            user_a: string;
            user_b: string;
            status: string | null;
          },
        ]);
      }
    }

    const myLocation = await getMyCoordinates();
    if (myLocation) {
      const { data: distances } = await supabase.rpc('nearby_profiles', {
        viewer_lat: myLocation.latitude,
        viewer_lng: myLocation.longitude,
      });
      const match = (distances || []).find((d: { profile_id: string }) => d.profile_id === profileId);
      if (match) setDistanceKm(match.distance_km);
    }

    setLoading(false);
  }, [profileId]);

  useEffect(() => {
    load();
  }, [load]);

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

  if (!profile) {
    return (
      <View style={styles.center}>
        <Text style={styles.emptyText}>Анкета не найдена</Text>
      </View>
    );
  }

  const hidden = profile.profile_hidden && !profile.is_own;
  const age = hidden ? null : calcAge(profile.birth_date);
  const online = hidden ? null : profile.is_online;
  const lastActive = hidden ? null : formatLastActive(profile.last_active_at);
  const sobrietySince = hidden ? null : formatDate(profile.sobriety_since);
  const allPhotos = hidden
    ? []
    : ([profile.photo_url, ...(profile.additional_photos || [])].filter(Boolean) as string[]);
  const photosVisible = !hidden && profile.photos_visible;

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.contentContainer}>
      {allPhotos.length > 0 ? (
        <ScrollView horizontal pagingEnabled showsHorizontalScrollIndicator={false}>
          {allPhotos.map((url, i) => (
            <CachedPhoto
              key={i}
              userId={myId}
              url={url}
              style={[styles.mainPhoto, { width: screenWidth }]}
            />
          ))}
        </ScrollView>
      ) : (
        <View style={[styles.mainPhoto, styles.photoPlaceholder, { width: screenWidth }]}>
          <Text style={styles.photoPlaceholderText}>
            {photosVisible ? 'Нет фото' : 'Фото скрыто'}
          </Text>
        </View>
      )}

      <View style={styles.body}>
        <View style={styles.nameRow}>
          <Text style={styles.name}>
            {hidden ? 'Скрытая анкета' : profile.display_name || 'Без имени'}
            {age ? `, ${age}` : ''}
          </Text>
          {!hidden && online !== null && (
            <View style={styles.onlineBadge}>
              <View style={[styles.onlineDot, { backgroundColor: online ? colors.success : colors.textFaint }]} />
              <Text style={styles.onlineText}>{online ? 'В сети' : 'Не в сети'}</Text>
            </View>
          )}
        </View>

        {!hidden && profile.city && <Text style={styles.infoLine}>{profile.city}</Text>}
        {!hidden && distanceKm !== undefined && (
          <Text style={styles.infoLine}>
            {distanceKm < 1 ? 'Меньше 1 км от вас' : `~${Math.round(distanceKm)} км от вас`}
          </Text>
        )}

        {!hidden && (profile.height_cm || profile.weight_kg) && (
          <Text style={styles.infoLine}>
            {profile.height_cm ? `${profile.height_cm} см` : ''}
            {profile.height_cm && profile.weight_kg ? ' · ' : ''}
            {profile.weight_kg ? `${profile.weight_kg} кг` : ''}
          </Text>
        )}

        {!hidden && <Text style={styles.sobriety}>{SOBRIETY_LABEL[profile.sobriety_status]}</Text>}

        {sobrietySince && (
          <Text style={styles.infoLine}>В трезвости с {sobrietySince}</Text>
        )}

        {!hidden && profile.substance_type && profile.substance_type.length > 0 && (
          <View style={styles.tagsRow}>
            {profile.substance_type.map((s) => (
              <View key={s} style={styles.tag}>
                <Text style={styles.tagText}>{SUBSTANCE_LABEL[s] || s}</Text>
              </View>
            ))}
          </View>
        )}

        {!hidden && profile.bio && <Text style={styles.bio}>{profile.bio}</Text>}

        {lastActive && (
          <Text style={styles.lastActive}>Последняя активность: {lastActive}</Text>
        )}

        {hidden && (
          <Text style={styles.hiddenNotice}>
            Пользователь полностью скрыл свою анкету. Видны только имя чата и
            переписка, которую вы уже начали.
          </Text>
        )}

        {matchInfo?.status === 'matched' && (
          <TouchableOpacity
            style={styles.messageButton}
            onPress={() => {
              // Анкета открыта из переписки: Chat уже лежит в стеке под ней.
              // В React Navigation 7 navigate('Chat') не возвращает к уже
              // открытому чату, а кладёт второй Chat поверх анкеты — на Android
              // такой переход из-под headerRight ронял приложение. Поэтому
              // просто возвращаемся назад, к тому же самому диалогу.
              if (fromChat && navigation.canGoBack()) {
                navigation.goBack();
                return;
              }

              navigation.navigate('Chat', {
                matchId: matchInfo.matchId,
                otherUserId: profile.id,
                otherName: profile.display_name,
                otherAge: age,
              });
            }}
          >
            <Text style={styles.likeButtonText}>Написать сообщение</Text>
          </TouchableOpacity>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  contentContainer: { paddingBottom: 40 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.bg },
  emptyText: { color: colors.textSecondary, fontSize: 15 },
  mainPhoto: { height: 420, backgroundColor: colors.surface },
  photoPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  photoPlaceholderText: { color: colors.textFaint },
  body: { padding: 20 },
  nameRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  name: { fontSize: 22, fontWeight: '700', color: colors.textPrimary, flexShrink: 1 },
  onlineBadge: { flexDirection: 'row', alignItems: 'center' },
  onlineDot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
  onlineText: { fontSize: 12, color: colors.textSecondary },
  infoLine: { fontSize: 14, color: colors.textSecondary, marginBottom: 4 },
  sobriety: { fontSize: 14, color: colors.accent, fontWeight: '600', marginTop: 8, marginBottom: 10 },
  tagsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 14 },
  tag: { backgroundColor: colors.surface, borderRadius: 14, paddingVertical: 6, paddingHorizontal: 12 },
  tagText: { color: colors.textPrimary, fontSize: 13 },
  bio: { fontSize: 15, color: colors.textPrimary, lineHeight: 22, marginBottom: 24 },
  lastActive: { fontSize: 12, color: colors.textFaint, marginBottom: 20 },
  hiddenNotice: {
    fontSize: 14,
    color: colors.textSecondary,
    lineHeight: 20,
    marginTop: 8,
    marginBottom: 24,
  },
  likeButtonText: { color: colors.white, fontSize: 16, fontWeight: '600' },
  messageButton: { backgroundColor: colors.success, borderRadius: 10, padding: 16, alignItems: 'center' },
});
