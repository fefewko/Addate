// src/screens/AllUsers.tsx
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RootNavigation } from '../lib/navigation';
import { log } from '../lib/log';
import { View, Text, Image, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator, ScrollView, Modal, PanResponder, FlatList, KeyboardAvoidingView, Platform } from 'react-native';
import { appAlert } from '../lib/alert';
import { useNavigation } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import * as ImagePicker from 'expo-image-picker';
import { uploadEncryptedChatImage, writeDecryptedImage } from '../lib/chatImages';
import { likeProfile } from '../lib/matches';
import { supabase } from '../lib/supabase';
import { getMyCoordinates } from '../lib/location';
import { encryptText, prepareSendSession } from '../lib/e2ee';
import { offerKeyReset } from '../lib/e2eeReset';
import {
  deleteMessageForEveryone,
  deleteMessageForMe,
  sendEncryptedMessage,
} from '../lib/messageApi';
import { useChatMessages, type ChatMessage } from '../lib/useChatMessages';
import LoadError from '../ui/LoadError';
import CachedPhoto from '../ui/CachedPhoto';
import { getAuthUser } from '../lib/authUser';
import {
  appendCachedFeed,
  loadCachedFeed,
  loadCachedMatches,
  loadCachedPeerId,
  replaceCachedFeed,
  saveCachedMatches,
  saveCachedProfileCards,
} from '../lib/cache';
import { SOBRIETY_LABEL, SOBRIETY_OPTIONS, SUBSTANCE_OPTIONS, SobrietyStatus, calcAge, formatDistance } from '../lib/profileDisplay';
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
  is_online: boolean | null;
  last_active_at: string | null;
  distanceKm?: number;
};

// Строка от feed_profiles: та же анкета, но расстояние приходит отдельной
// колонкой от сервера, а не собирается клиентом через nearby_profiles.
type FeedRow = Omit<Profile, 'distanceKm'> & { distance_km: number | null };

type MatchInfo = { matchId: string; status: 'pending' | 'matched' | 'rejected' };

function toProfile(row: FeedRow): Profile {
  return { ...row, distanceKm: row.distance_km ?? undefined };
}

function buildMatchMap(
  userId: string,
  rows: { id: string; user_a: string; user_b: string; status?: string | null }[]
): Map<string, MatchInfo> {
  const map = new Map<string, MatchInfo>();
  rows.forEach((m) => {
    const status =
      m.status === 'matched' || m.status === 'rejected' ? m.status : 'pending';
    const otherId = m.user_a === userId ? m.user_b : m.user_a;
    map.set(otherId, { matchId: m.id, status });
  });
  return map;
}

const SOBRIETY_FILTER_OPTIONS: { value: SobrietyStatus | 'any'; label: string }[] = [
  { value: 'any', label: 'Любой' },
  ...SOBRIETY_OPTIONS,
];

const DISTANCE_OPTIONS: { value: 'any' | '5'; label: string }[] = [
  { value: 'any', label: 'Не важно' },
  { value: '5', label: 'Рядом (до 5 км)' },
];

type Filters = {
  city: string;
  ageMin: number;
  ageMax: number;
  distance: 'any' | '5';
  substances: string[];
  sobriety: SobrietyStatus | 'any';
};

const DEFAULT_FILTERS: Filters = {
  city: '',
  ageMin: 18,
  ageMax: 90,
  distance: 'any',
  substances: [],
  sobriety: 'any',
};

const AGE_MIN = 18;
const AGE_MAX = 90;
const THUMB_SIZE = 24;

// Значок статуса на карточке. Раньше ставилась тернарная цепочка
// `matched ? checkmark-done : match ? checkmark : close`, из-за чего
// status='rejected' рисовался как checkmark — то есть визуально «лайк
// отправлен», хотя на самом деле анкета была пропущена.
function badgeIcon(match: MatchInfo | undefined): keyof typeof Ionicons.glyphMap {
  switch (match?.status) {
    case 'matched':
      return 'checkmark-done';
    case 'pending':
      return 'checkmark';
    case 'rejected':
      // Стрелка предлагает повторить лайк по нажатию.
      return 'refresh';
    default:
      return 'close';
  }
}

// Один слайдер с двумя бегунками для диапазона возраста.
// Готовой библиотеки для range-слайдера в проекте нет — собран вручную на
// PanResponder (встроен в React Native), чтобы не тянуть лишнюю зависимость.
function AgeRangeSlider({
  valueMin,
  valueMax,
  onChange,
}: {
  valueMin: number;
  valueMax: number;
  onChange: (min: number, max: number) => void;
}) {
  const [trackWidth, setTrackWidth] = useState(0);
  const minValRef = useRef(valueMin);
  const maxValRef = useRef(valueMax);
  const startPos = useRef(0);

  useEffect(() => {
    minValRef.current = valueMin;
    maxValRef.current = valueMax;
  }, [valueMin, valueMax]);

  const usableWidth = Math.max(trackWidth - THUMB_SIZE, 1);

  function valueToPosition(value: number) {
    return ((value - AGE_MIN) / (AGE_MAX - AGE_MIN)) * usableWidth;
  }
  function positionToValue(pos: number) {
    const clamped = Math.max(0, Math.min(pos, usableWidth));
    const raw = AGE_MIN + (clamped / usableWidth) * (AGE_MAX - AGE_MIN);
    return Math.round(raw);
  }

  const minResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        startPos.current = valueToPosition(minValRef.current);
      },
      onPanResponderMove: (_evt, gesture) => {
        let newVal = positionToValue(startPos.current + gesture.dx);
        newVal = Math.min(newVal, maxValRef.current - 1);
        if (newVal !== minValRef.current) {
          minValRef.current = newVal;
          onChange(newVal, maxValRef.current);
        }
      },
    })
  ).current;

  const maxResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        startPos.current = valueToPosition(maxValRef.current);
      },
      onPanResponderMove: (_evt, gesture) => {
        let newVal = positionToValue(startPos.current + gesture.dx);
        newVal = Math.max(newVal, minValRef.current + 1);
        if (newVal !== maxValRef.current) {
          maxValRef.current = newVal;
          onChange(minValRef.current, newVal);
        }
      },
    })
  ).current;

  const minPos = valueToPosition(valueMin);
  const maxPos = valueToPosition(valueMax);

  return (
    <View
      style={sliderStyles.track}
      onLayout={(e) => setTrackWidth(e.nativeEvent.layout.width)}
    >
      <View style={sliderStyles.rail} />
      {trackWidth > 0 && (
        <>
          <View
            style={[
              sliderStyles.fill,
              { left: minPos + THUMB_SIZE / 2, width: Math.max(maxPos - minPos, 0) },
            ]}
          />
          <View
            {...minResponder.panHandlers}
            style={[sliderStyles.thumb, { left: minPos }]}
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          />
          <View
            {...maxResponder.panHandlers}
            style={[sliderStyles.thumb, { left: maxPos }]}
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          />
        </>
      )}
    </View>
  );
}

const sliderStyles = StyleSheet.create({
  track: { height: THUMB_SIZE, justifyContent: 'center', marginTop: 8, marginBottom: 4 },
  rail: { position: 'absolute', left: 0, right: 0, height: 4, borderRadius: 2, backgroundColor: colors.border },
  fill: { position: 'absolute', height: 4, borderRadius: 2, backgroundColor: colors.accent },
  thumb: {
    position: 'absolute',
    width: THUMB_SIZE,
    height: THUMB_SIZE,
    borderRadius: THUMB_SIZE / 2,
    backgroundColor: colors.accent,
    borderWidth: 2,
    borderColor: colors.textPrimary,
  },
});

type Message = ChatMessage;

// Компактный чат прямо во всплывающем окне — чтобы можно было ответить
// человеку, не покидая вкладку "Все" и не переходя в "Сообщения".
function QuickChatModal({
  visible,
  matchId,
  otherName,
  myId,
  onClose,
}: {
  visible: boolean;
  matchId: string | null;
  otherName: string | null;
  myId: string | null;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<RootNavigation>();

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [recipientId, setRecipientId] = useState<string | null>(null);
  const listRef = useRef<FlatList>(null);
  const sendingRef = useRef(false);
  const stickToBottomRef = useRef(true);

  const {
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
    keyWarning,
    acceptPeerKey,
    invalidateKeys,
  } = useChatMessages({ active: visible && !!matchId, matchId, myId, peerId: recipientId });

  // Получатель нужен для ключа расшифровки и отправки. История при этом
  // грузится хуком сразу по matchId и не запрашивается заново, когда id придёт.
  useEffect(() => {
    if (!visible || !matchId || !myId) {
      setRecipientId(null);
      return;
    }

    let cancelled = false;
    setRecipientId(null);
    (async () => {
      const { data: matchData, error } = await supabase
        .from('matches')
        .select('user_a, user_b')
        .eq('id', matchId)
        .maybeSingle();
      if (cancelled) return;
      if (error || !matchData) {
        const cachedPeer = await loadCachedPeerId(myId, matchId);
        if (!cancelled && cachedPeer) setRecipientId(cachedPeer);
        return;
      }
      setRecipientId(matchData.user_a === myId ? matchData.user_b : matchData.user_a);
    })();

    return () => {
      cancelled = true;
    };
  }, [visible, matchId, myId]);

  useEffect(() => {
    if (visible && matchId) stickToBottomRef.current = true;
  }, [visible, matchId]);

  async function resolveRecipientId(): Promise<string | null> {
    if (!myId || !matchId) return null;
    const { data: matchData, error } = await supabase
      .from('matches')
      .select('user_a, user_b')
      .eq('id', matchId)
      .maybeSingle();
    if (error || !matchData) {
      return loadCachedPeerId(myId, matchId);
    }
    return matchData.user_a === myId ? matchData.user_b : matchData.user_a;
  }

  async function removeMessageForMe(item: Message) {
    try {
      await deleteMessageForMe(item.id);
      removeMessageLocally(item.id);
    } catch (e: any) {
      appAlert.alert('Ошибка', 'Не удалось удалить сообщение: ' + (e?.message ?? ''));
    }
  }

  function confirmRemoveForEveryone(item: Message) {
    appAlert.alert(
      'Удалить у обоих?',
      'Сообщение исчезнет у вас и у собеседника. Восстановить его нельзя.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Удалить',
          style: 'destructive',
          onPress: async () => {
            try {
              await deleteMessageForEveryone(item.id, item.image_path);
              markMessageDeletedLocally(item.id);
            } catch (e: any) {
              appAlert.alert('Ошибка', 'Не удалось удалить сообщение: ' + (e?.message ?? ''));
            }
          },
        },
      ]
    );
  }

  function handleMessageActions(item: Message) {
    if (item.deleted_at) return;
    const isMine = item.sender_id === myId;

    appAlert.alert('Сообщение', 'Что сделать с сообщением?', [
      ...(isMine
        ? [
            {
              text: 'Удалить у обоих',
              style: 'destructive' as const,
              onPress: () => confirmRemoveForEveryone(item),
            },
          ]
        : []),
      {
        text: 'Удалить у себя',
        style: 'destructive' as const,
        onPress: () => removeMessageForMe(item),
      },
      { text: 'Отмена', style: 'cancel' as const },
    ]);
  }

  async function handleSend() {
    if (!text.trim() || !myId || !matchId || sendingRef.current) return;

    if (keyWarning) {
      appAlert.alert(
        'Ключ собеседника изменился',
        `Новый отпечаток: ${keyWarning.fingerprint}.\n\nЕсли собеседник переустанавливал приложение — это ожидаемо. Сверьте отпечаток по другому каналу связи. Пока ключ не подтверждён, отправка заблокирована.`,
        [
          { text: 'Отмена', style: 'cancel' },
          { text: 'Принять ключ', onPress: () => acceptPeerKey() },
        ]
      );
      return;
    }

    sendingRef.current = true;
    setSending(true);
    const content = text.trim();
    setText('');

    try {
      const rid = await resolveRecipientId();

      const session = await prepareSendSession(myId, rid);
      if (!session.ok) {
        setText(content);
        log.warn('E2EE: не удалось подготовить сессию шифрования:', session.cause ?? session.message);
        if (session.needsKeyReset) {
          offerKeyReset(myId, session.message, () => {
            invalidateKeys();
            return handleSend();
          });
        } else {
          appAlert.alert(session.title, session.message);
        }
        return;
      }
      const payload = await encryptText(session.privateKey, session.peerPublicKeyB64, content);
      const result = await sendEncryptedMessage({
        matchId,
        senderId: myId,
        payload,
      });
      if (!result.ok) {
        appAlert.alert('Ошибка', 'Не удалось отправить сообщение.');
        setText(content);
      } else {
        stickToBottomRef.current = true;
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  async function handlePickImage() {
    if (!myId || !matchId || uploadingImage) return;

    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      appAlert.alert('Нужен доступ', 'Разрешите доступ к галерее, чтобы отправить фото.');
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.6,
    });

    if (result.canceled || !result.assets?.[0]?.uri) return;

    await sendImage(result.assets[0].uri);
  }

  // Вынесено из handlePickImage: после замены ключа повторяем отправку уже
  // выбранного фото, а не просим выбрать его заново.
  async function sendImage(uri: string) {
    if (!myId || !matchId) return;
    setUploadingImage(true);
    try {
      const rid = await resolveRecipientId();

      const session = await prepareSendSession(myId, rid);
      if (!session.ok) {
        log.warn('E2EE: не удалось подготовить сессию шифрования:', session.cause ?? session.message);
        if (session.needsKeyReset) {
          setUploadingImage(false);
          offerKeyReset(myId, session.message, () => {
            invalidateKeys();
            return sendImage(uri);
          });
          return;
        }
        throw new Error(session.message);
      }
      const { path, payload, bytes, format } = await uploadEncryptedChatImage(
        matchId,
        uri,
        session.privateKey,
        session.peerPublicKeyB64
      );
      const result = await sendEncryptedMessage({
        matchId,
        senderId: myId,
        payload,
        imagePath: path,
      });
      if (!result.ok) throw new Error(result.error);
      stickToBottomRef.current = true;
      const displayUri = await writeDecryptedImage(bytes, format.mimeType, path);
      rememberDecryptedImage(path, displayUri);
    } catch (e: any) {
      appAlert.alert('Ошибка', 'Не удалось отправить фото: ' + e.message);
    }
    setUploadingImage(false);
  }

  async function handleLoadOlder() {
    stickToBottomRef.current = false;
    await loadOlder();
  }

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.quickChatContainer}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <View style={styles.quickChatHeader}>
          <Text style={styles.quickChatTitle}>{otherName || 'Чат'}</Text>
          <View style={styles.quickChatHeaderActions}>
            {/* Кнопка E2EE-звонка: открывает CallScreen с outgoing=true. */}
            <TouchableOpacity
              onPress={() => {
                if (!myId || !matchId || !recipientId) return;
                navigation.navigate('Call', { matchId, peerId: recipientId, peerName: otherName || null, outgoing: true });
              }}
              style={{ padding: 4 }}
              accessibilityRole="button"
              accessibilityLabel="Позвонить"
            >
              <Ionicons name="call-outline" size={24} color={colors.accent} />
            </TouchableOpacity>
            <TouchableOpacity onPress={onClose} style={{ padding: 4 }}>
              <Ionicons name="close" size={26} color={colors.textPrimary} />
            </TouchableOpacity>
          </View>
        </View>

        {keyWarning && (
          <View style={styles.keyWarning}>
            <Text style={styles.keyWarningTitle}>Ключ собеседника изменился</Text>
            <Text style={styles.keyWarningText}>
              Новый отпечаток: {keyWarning.fingerprint}. Сверьте его по другому каналу связи.
            </Text>
            <TouchableOpacity onPress={acceptPeerKey} style={styles.keyWarningButton}>
              <Text style={styles.keyWarningButtonText}>Принять новый ключ</Text>
            </TouchableOpacity>
          </View>
        )}

        {loading ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={colors.accent} />
          </View>
        ) : (
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.quickChatList}
            maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
            scrollEventThrottle={100}
            onScroll={(event) => {
              const { layoutMeasurement, contentOffset, contentSize } = event.nativeEvent;
              const distance = contentSize.height - (contentOffset.y + layoutMeasurement.height);
              stickToBottomRef.current = distance < 120;
            }}
            onContentSizeChange={() => {
              if (stickToBottomRef.current) {
                listRef.current?.scrollToEnd({ animated: false });
              }
            }}
            ListHeaderComponent={
              hasMore ? (
                <TouchableOpacity
                  onPress={handleLoadOlder}
                  disabled={loadingOlder}
                  accessibilityRole="button"
                  accessibilityLabel="Загрузить более ранние сообщения"
                  style={styles.quickChatLoadOlder}
                >
                  {loadingOlder ? (
                    <ActivityIndicator size="small" color={colors.accent} />
                  ) : (
                    <Text style={styles.quickChatLoadOlderText}>Загрузить ещё</Text>
                  )}
                </TouchableOpacity>
              ) : null
            }
            renderItem={({ item }) => {
              const isMine = item.sender_id === myId;
              const deleted = !!item.deleted_at;

              // Стили пузыря — на самом TouchableOpacity. Вложенный View без
              // собственной ширины ломает maxWidth: '78%', и текст переносится
              // по одной-две буквы.
              if (item.image_path && !deleted) {
                const path = item.image_path;
                const url =
                  decryptedImages[path] ?? (item.decrypting ? null : imageUrls[path]) ?? null;
                return (
                  <TouchableOpacity
                    activeOpacity={0.85}
                    delayLongPress={350}
                    onLongPress={() => handleMessageActions(item)}
                    onPress={() => {
                      if (url) setPreviewUrl(url);
                    }}
                    style={[styles.bubble, styles.imageBubble, isMine ? styles.bubbleMine : styles.bubbleTheirs]}
                  >
                    {url ? (
                      <Image
                        source={{ uri: url }}
                        style={styles.chatImage}
                        onError={() => refreshImage(path)}
                      />
                    ) : (
                      <View style={[styles.chatImage, styles.chatImageLoading]}>
                        <ActivityIndicator color={colors.white} />
                      </View>
                    )}
                  </TouchableOpacity>
                );
              }

              return (
                <TouchableOpacity
                  activeOpacity={0.85}
                  disabled={deleted}
                  delayLongPress={350}
                  onLongPress={() => handleMessageActions(item)}
                  style={[styles.bubble, isMine ? styles.bubbleMine : styles.bubbleTheirs]}
                >
                  <Text
                    style={
                      deleted
                        ? styles.deletedText
                        : isMine
                          ? styles.bubbleTextMine
                          : styles.bubbleTextTheirs
                    }
                  >
                    {deleted
                      ? 'Сообщение удалено'
                      : item.decrypting
                        ? 'Расшифровка…'
                        : typeof item.content === 'string'
                          ? item.content
                          : ''}
                  </Text>
                </TouchableOpacity>
              );
            }}
          />
        )}

        <View style={[styles.quickChatInputRow, { paddingBottom: Math.max(insets.bottom, 10) }]}>
          <TouchableOpacity style={styles.attachButton} onPress={handlePickImage} disabled={uploadingImage}>
            {uploadingImage ? (
              <ActivityIndicator color={colors.textFaint} size="small" />
            ) : (
              <Ionicons name="image-outline" size={24} color={colors.textFaint} />
            )}
          </TouchableOpacity>
          <TextInput
            style={styles.quickChatInput}
            placeholder="Сообщение..."
            placeholderTextColor={colors.textFaint}
            value={text}
            onChangeText={setText}
            multiline
          />
          <TouchableOpacity
            style={[styles.quickChatSend, (!text.trim() || sending) && styles.buttonDisabledOpacity]}
            onPress={handleSend}
            disabled={!text.trim() || sending}
          >
            <Text style={styles.quickChatSendText}>Отправить</Text>
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>

      <Modal visible={!!previewUrl} transparent animationType="fade" onRequestClose={() => setPreviewUrl(null)}>
        <View style={styles.previewOverlay}>
          <TouchableOpacity style={styles.previewClose} onPress={() => setPreviewUrl(null)}>
            <Ionicons name="close" size={30} color={colors.white} />
          </TouchableOpacity>
          {previewUrl && <Image source={{ uri: previewUrl }} style={styles.previewImage} resizeMode="contain" />}
        </View>
      </Modal>
    </Modal>
  );
}

export default function AllUsers() {
  const navigation = useNavigation<RootNavigation>();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [loading, setLoading] = useState(true);
  const [myId, setMyId] = useState<string | null>(null);
  const [matchMap, setMatchMap] = useState<Map<string, MatchInfo>>(new Map());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [filtersVisible, setFiltersVisible] = useState(false);
  const [quickChat, setQuickChat] = useState<{ matchId: string; otherName: string | null } | null>(null);
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [draftFilters, setDraftFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exhausted, setExhausted] = useState(false);

  // Постраничная загрузка вместо «загрузить всех». Раньше страница тянула
  // ScrollView с .map() по всем одобренным анкетам: без виртуализации и без
  // ограничения выборки, что начинало ощутимо тормозить на заметном числе
  // пользователей.
  const PAGE_SIZE = 24;

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setExhausted(false);

    const user = await getAuthUser();
    if (!user) {
      setLoading(false);
      setLoadError('Не удалось проверить сессию.');
      return;
    }
    const userId = user.id;
    setMyId(userId);

    const cached = await loadCachedFeed(userId, 'all');
    const hadCache = cached.length > 0;
    if (hadCache) {
      setProfiles(
        cached.map((entry) => toProfile(entry.payload as unknown as FeedRow))
      );
      setExhausted(cached.length < PAGE_SIZE);
      setLoading(false);
      setLoadError(null);
    }

    const cachedMatches = await loadCachedMatches(userId, userId);
    if (cachedMatches.length > 0) {
      setMatchMap(buildMatchMap(userId, cachedMatches));
    }

    // Смотрим совпадения в ОБЕ стороны, а не только те, что я сам инициировал —
    // иначе не увидим статус "matched", если встречный лайк пришёл первым от собеседника.
    const { data: myMatches, error: matchesError } = await supabase
      .from('matches')
      .select('id, user_a, user_b, status')
      .or(`user_a.eq.${userId},user_b.eq.${userId}`);

    if (!matchesError && myMatches) {
      const rows = myMatches as {
        id: string;
        user_a: string;
        user_b: string;
        status?: string | null;
      }[];
      setMatchMap(buildMatchMap(userId, rows));
      void saveCachedMatches(userId, rows);
    }

    // Исключения уходят аргументом RPC, а не в URL: список заблокированных
    // рос без ограничений и примерно после 200 записей переставал помещаться
    // в запрос. Плюс заблокированных отфильтровывает сама функция.
    const myLocation = await getMyCoordinates();

    const { data, error } = await supabase.rpc('feed_profiles', {
      excluded_ids: [userId],
      viewer_lat: myLocation?.latitude ?? null,
      viewer_lng: myLocation?.longitude ?? null,
      row_limit: PAGE_SIZE,
      row_offset: 0,
    });

    if (error) {
      setLoading(false);
      if (!hadCache) {
        setLoadError('Не удалось загрузить анкеты: ' + error.message);
      }
      log.warn('Ошибка загрузки списка пользователей:', error.message);
      return;
    }

    const loaded = (data || []) as FeedRow[];

    setLoading(false);
    setLoadError(null);
    setExhausted(loaded.length < PAGE_SIZE);
    setProfiles(loaded.map(toProfile));

    void saveCachedProfileCards(
      userId,
      loaded as unknown as { id: string; [key: string]: unknown }[]
    );
    void replaceCachedFeed(
      userId,
      'all',
      loaded.map((row) => ({
        profileId: row.id,
        payload: row as unknown as { id: string; [key: string]: unknown },
      }))
    );
  }, []);

  // Догрузка следующей страницы при прокрутке до конца списка.
  const loadMore = useCallback(async () => {
    if (loadingMore || exhausted || loading || loadError || !myId) return;

    setLoadingMore(true);
    try {
      const myLocation = await getMyCoordinates();
      const { data, error } = await supabase.rpc('feed_profiles', {
        excluded_ids: [myId],
        viewer_lat: myLocation?.latitude ?? null,
        viewer_lng: myLocation?.longitude ?? null,
        row_limit: PAGE_SIZE,
        row_offset: profiles.length,
      });

      if (error) {
        log.warn('Не удалось догрузить анкеты:', error.message);
        return;
      }

      const startPosition = profiles.length;
      const loaded = (data || []) as FeedRow[];
      if (loaded.length < PAGE_SIZE) {
        setExhausted(true);
      }
      if (loaded.length > 0) {
        setProfiles((prev) => [...prev, ...loaded.map(toProfile)]);
        void appendCachedFeed(
          myId,
          'all',
          startPosition,
          loaded.map((row) => ({
            profileId: row.id,
            payload: row as unknown as { id: string; [key: string]: unknown },
          }))
        );
        void saveCachedProfileCards(
          myId,
          loaded as unknown as { id: string; [key: string]: unknown }[]
        );
      }
    } finally {
      setLoadingMore(false);
    }
  }, [exhausted, loadError, loading, loadingMore, myId, profiles.length]);

  // Автообновление по таймеру здесь было ошибкой: loadAll() заменяет список
  // первой страницей, поэтому раз в минуту накопленные страницы исчезали и
  // пользователя отбрасывало в начало списка. Данные обновляются кнопкой в
  // шапке (она зовёт тот же loadAll) и при первом открытии экрана.
  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <View style={{ flexDirection: 'row' }}>
          <TouchableOpacity onPress={loadAll} style={{ paddingHorizontal: 10 }}>
            <Ionicons name="refresh" size={22} color={colors.textPrimary} />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => {
              setDraftFilters(filters);
              setFiltersVisible(true);
            }}
            style={{ paddingHorizontal: 10 }}
          >
            <Ionicons name="filter" size={22} color={colors.textPrimary} />
          </TouchableOpacity>
        </View>
      ),
    });
  }, [navigation, loadAll, filters]);

  // relike=true для анкет, которые мы ранее пропустили. Раньше повторный лайк
  // был невозможен в принципе: guard `matchMap.has(target.id)` отсекал любую
  // пару, а бейдж при status='rejected' выглядел как «лайк отправлен»
  // (синяя галочка) и при нажатии ничего не делал. Итог: пропущенного
  // в ленте человека нельзя было лайкнуть из вкладки «Все» вообще.
  async function handleLike(target: Profile, relike = false) {
    if (!myId) return;

    const existing = matchMap.get(target.id);
    if (existing && !relike) return;

    setBusyId(target.id);

    const result = await likeProfile(myId, target.id);
    setBusyId(null);

    if (result.matchId) {
      const status = result.matched ? 'matched' : 'pending';
      setMatchMap((prev) =>
        new Map(prev).set(target.id, {
          matchId: result.matchId as string,
          status,
        })
      );
      void saveCachedMatches(myId, [
        {
          id: result.matchId,
          user_a: myId,
          user_b: target.id,
          status,
          matched_at: result.matched ? new Date().toISOString() : null,
        },
      ]);
    }

    if (result.matched) {
      appAlert.alert('Это совпадение! 🎉', `Вы с ${target.display_name || 'этим человеком'} понравились друг другу.`, [
        {
          text: 'Написать сообщение',
          onPress: () => setQuickChat({ matchId: result.matchId, otherName: target.display_name }),
        },
        { text: 'Продолжить', style: 'cancel' },
      ]);
    }
  }

  function toggleDraftSubstance(value: string) {
    setDraftFilters((prev) => ({
      ...prev,
      substances: prev.substances.includes(value)
        ? prev.substances.filter((s) => s !== value)
        : [...prev.substances, value],
    }));
  }

  function applyFilters() {
    setFilters(draftFilters);
    setFiltersVisible(false);
  }

  function resetFilters() {
    setDraftFilters(DEFAULT_FILTERS);
    setFilters(DEFAULT_FILTERS);
    setFiltersVisible(false);
  }

  const visibleProfiles = profiles.filter((p) => {
    if (filters.city.trim() && !(p.city || '').toLowerCase().includes(filters.city.trim().toLowerCase())) {
      return false;
    }

    const age = calcAge(p.birth_date);
    const ageFilterActive =
      filters.ageMin !== DEFAULT_FILTERS.ageMin || filters.ageMax !== DEFAULT_FILTERS.ageMax;
    if (ageFilterActive) {
      // Если возраст скрыт настройками приватности, он не может участвовать
      // в фильтре: такие анкеты не показываем, иначе фильтр по возрасту
      // выдавал бы людей, чей возраст неизвестен.
      if (age === null || age < filters.ageMin || age > filters.ageMax) return false;
    } else if (age !== null && (age < filters.ageMin || age > filters.ageMax)) {
      return false;
    }

    if (filters.distance !== 'any') {
      const threshold = parseInt(filters.distance, 10);
      if (p.distanceKm === undefined || p.distanceKm > threshold) return false;
    }

    if (filters.substances.length > 0) {
      const has = (p.substance_type || []).some((s) => filters.substances.includes(s));
      if (!has) return false;
    }

    if (filters.sobriety !== 'any' && p.sobriety_status !== filters.sobriety) return false;

    return true;
  });

  const activeFilterCount =
    (filters.city.trim() ? 1 : 0) +
    (filters.ageMin !== DEFAULT_FILTERS.ageMin || filters.ageMax !== DEFAULT_FILTERS.ageMax ? 1 : 0) +
    (filters.distance !== 'any' ? 1 : 0) +
    (filters.substances.length > 0 ? 1 : 0) +
    (filters.sobriety !== 'any' ? 1 : 0);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    );
  }

  if (loadError) {
    return <LoadError message={loadError} onRetry={loadAll} />;
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      {activeFilterCount > 0 && (
        <View style={styles.filterBar}>
          <Text style={styles.filterBarText}>Фильтры применены ({activeFilterCount})</Text>
          <TouchableOpacity onPress={resetFilters}>
            <Text style={styles.filterBarReset}>Сбросить</Text>
          </TouchableOpacity>
        </View>
      )}

      {visibleProfiles.length === 0 ? (
        <View style={styles.center}>
          <Text style={styles.emptyTitle}>Никого не нашлось</Text>
          <Text style={styles.emptyBody}>Попробуйте изменить фильтры или загляните позже.</Text>
          <TouchableOpacity style={styles.refreshButton} onPress={loadAll}>
            <Text style={styles.refreshButtonText}>Обновить</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <FlatList
          data={visibleProfiles}
          keyExtractor={(item) => item.id}
          numColumns={2}
          columnWrapperStyle={styles.column}
          contentContainerStyle={styles.list}
          onEndReached={loadMore}
          onEndReachedThreshold={0.4}
          ListFooterComponent={
            loadingMore ? (
              <View style={styles.footer}>
                <ActivityIndicator color={colors.accent} />
              </View>
            ) : null
          }
          renderItem={({ item: profile }) => {
            const age = calcAge(profile.birth_date);
            const match = matchMap.get(profile.id);
            const busy = busyId === profile.id;

            return (
              <View style={styles.card}>
                <TouchableOpacity
                  activeOpacity={0.85}
                  onPress={() => navigation.navigate('ProfileDetail', { profileId: profile.id })}
                >
                  <View style={styles.photoWrap}>
                    {profile.photo_url ? (
                      <CachedPhoto userId={myId} url={profile.photo_url} style={styles.photo} />
                    ) : (
                      <View style={[styles.photo, styles.photoPlaceholder]}>
                        <Text style={styles.photoPlaceholderText}>
                          {profile.photos_visible ? 'Нет фото' : 'Фото скрыто'}
                        </Text>
                      </View>
                    )}

                    <TouchableOpacity
                      style={[
                        styles.statusBadge,
                        match?.status === 'matched'
                          ? styles.statusBadgeMatched
                          : match?.status === 'rejected'
                          ? styles.statusBadgeNone
                          : match
                          ? styles.statusBadgeSent
                          : styles.statusBadgeNone,
                      ]}
                      onPress={() => {
                        if (match?.status === 'matched') {
                          setQuickChat({ matchId: match.matchId, otherName: profile.display_name });
                        } else if (!match || match.status === 'rejected') {
                          handleLike(profile, match?.status === 'rejected');
                        }
                      }}
                      disabled={busy || match?.status === 'pending'}
                    >
                      {busy ? (
                        <ActivityIndicator color={colors.white} size="small" />
                      ) : (
                        <Ionicons name={badgeIcon(match)} size={16} color={colors.white} />
                      )}
                    </TouchableOpacity>
                  </View>

                  <View style={styles.cardBody}>
                    <View style={styles.nameRow}>
                      <Text style={styles.name} numberOfLines={1}>
                        {profile.display_name || 'Без имени'}
                        {age ? `, ${age}` : ''}
                      </Text>
                      {profile.is_online !== null && (
                        <View
                          style={[
                            styles.onlineDot,
                            {
                              backgroundColor: profile.is_online
                                ? colors.success
                                : colors.offline,
                            },
                          ]}
                        />
                      )}
                    </View>
                    {profile.city && (
                      <Text style={styles.city} numberOfLines={1}>
                        {profile.city}
                      </Text>
                    )}
                    {formatDistance(profile.distanceKm) && (
                      <Text style={styles.distance} numberOfLines={1}>
                        {formatDistance(profile.distanceKm)}
                      </Text>
                    )}
                    <Text style={styles.sobriety} numberOfLines={1}>
                      {SOBRIETY_LABEL[profile.sobriety_status]}
                    </Text>
                    {profile.bio && (
                      <Text style={styles.bio} numberOfLines={2}>
                        {profile.bio}
                      </Text>
                    )}
                  </View>
                </TouchableOpacity>
              </View>
            );
          }}
        />
      )}

      <Modal visible={filtersVisible} animationType="slide" transparent onRequestClose={() => setFiltersVisible(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalSheet}>
            <ScrollView contentContainerStyle={styles.modalContent}>
              <Text style={styles.modalTitle}>Фильтры</Text>

              <Text style={styles.filterLabel}>Город</Text>
              <TextInput
                style={styles.cityInput}
                placeholder="Например, Москва"
                placeholderTextColor={colors.textFaint}
                value={draftFilters.city}
                onChangeText={(v) => setDraftFilters((p) => ({ ...p, city: v }))}
              />

              <Text style={styles.filterLabel}>
                Возраст: {draftFilters.ageMin} – {draftFilters.ageMax}
              </Text>
              <AgeRangeSlider
                valueMin={draftFilters.ageMin}
                valueMax={draftFilters.ageMax}
                onChange={(min, max) => setDraftFilters((p) => ({ ...p, ageMin: min, ageMax: max }))}
              />

              <Text style={styles.filterLabel}>Расстояние</Text>
              {DISTANCE_OPTIONS.map((opt) => (
                <TouchableOpacity
                  key={opt.value}
                  style={styles.optionRow}
                  onPress={() => setDraftFilters((p) => ({ ...p, distance: opt.value }))}
                >
                  <View style={[styles.radio, draftFilters.distance === opt.value && styles.radioSelected]} />
                  <Text style={styles.optionLabel}>{opt.label}</Text>
                </TouchableOpacity>
              ))}

              <Text style={styles.filterLabel}>Зависимости</Text>
              {SUBSTANCE_OPTIONS.map((opt) => (
                <TouchableOpacity key={opt.value} style={styles.optionRow} onPress={() => toggleDraftSubstance(opt.value)}>
                  <View
                    style={[styles.checkbox, draftFilters.substances.includes(opt.value) && styles.checkboxChecked]}
                  >
                    {draftFilters.substances.includes(opt.value) && <Text style={styles.checkboxMark}>✓</Text>}
                  </View>
                  <Text style={styles.optionLabel}>{opt.label}</Text>
                </TouchableOpacity>
              ))}

              <Text style={styles.filterLabel}>Чистота</Text>
              {SOBRIETY_FILTER_OPTIONS.map((opt) => (
                <TouchableOpacity
                  key={opt.value}
                  style={styles.optionRow}
                  onPress={() => setDraftFilters((p) => ({ ...p, sobriety: opt.value }))}
                >
                  <View style={[styles.radio, draftFilters.sobriety === opt.value && styles.radioSelected]} />
                  <Text style={styles.optionLabel}>{opt.label}</Text>
                </TouchableOpacity>
              ))}

              <TouchableOpacity style={styles.applyButton} onPress={applyFilters}>
                <Text style={styles.applyButtonText}>Показать анкеты</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.resetLink} onPress={resetFilters}>
                <Text style={styles.resetLinkText}>Сбросить всё</Text>
              </TouchableOpacity>
            </ScrollView>
          </View>
        </View>
      </Modal>

      <QuickChatModal
        visible={!!quickChat}
        matchId={quickChat?.matchId || null}
        otherName={quickChat?.otherName || null}
        myId={myId}
        onClose={() => setQuickChat(null)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, backgroundColor: colors.bg },
  emptyTitle: { fontSize: 18, fontWeight: '600', marginBottom: 8, color: colors.textPrimary },
  emptyBody: { fontSize: 14, color: colors.textSecondary, marginBottom: 16, textAlign: 'center' },
  refreshButton: { backgroundColor: colors.accent, borderRadius: 8, paddingVertical: 12, paddingHorizontal: 24 },
  refreshButtonText: { color: colors.white, fontWeight: '600' },
  filterBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: colors.surface,
  },
  filterBarText: { color: colors.textSecondary, fontSize: 13 },
  filterBarReset: { color: colors.accent, fontSize: 13, fontWeight: '600' },
  list: { padding: 12, backgroundColor: colors.bg },
  column: { gap: 12, justifyContent: 'space-between' },
  footer: { paddingVertical: 16, alignItems: 'center' },
  card: {
    flex: 1,
    maxWidth: '48.5%',
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    marginBottom: 12,
    overflow: 'hidden',
  },
  photo: { width: '100%', height: 140, backgroundColor: colors.surface },
  photoWrap: { position: 'relative' },
  photoPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  photoPlaceholderText: { color: colors.textFaint, fontSize: 12 },
  statusBadge: {
    position: 'absolute',
    top: 8,
    right: 8,
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusBadgeNone: { backgroundColor: 'rgba(90,90,94,0.85)' },
  statusBadgeSent: { backgroundColor: 'rgba(59,130,246,0.9)' },
  statusBadgeMatched: { backgroundColor: 'rgba(34,197,94,0.9)' },
  cardBody: { padding: 10 },
  name: { fontSize: 14, fontWeight: '600', marginBottom: 2, color: colors.textPrimary },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  onlineDot: { width: 7, height: 7, borderRadius: 4, marginBottom: 2 },
  city: { fontSize: 12, color: colors.textSecondary, marginBottom: 2 },
  distance: { fontSize: 11, color: colors.textSecondary, marginBottom: 2, fontStyle: 'italic' },
  sobriety: { fontSize: 11, color: colors.accent, fontWeight: '600', marginBottom: 4 },
  bio: { fontSize: 12, color: colors.textPrimary, lineHeight: 16 },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  modalSheet: { backgroundColor: colors.bg, borderTopLeftRadius: 20, borderTopRightRadius: 20, maxHeight: '85%' },
  modalContent: { padding: 20, paddingBottom: 40 },
  modalTitle: { fontSize: 20, fontWeight: '700', color: colors.textPrimary, marginBottom: 16 },
  filterLabel: { fontSize: 14, fontWeight: '600', color: colors.textPrimary, marginTop: 18, marginBottom: 8 },
  cityInput: {
    backgroundColor: colors.surface,
    color: colors.textPrimary,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    padding: 12,
    fontSize: 15,
  },
  optionRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 1.5, borderColor: colors.textMuted, marginRight: 10 },
  radioSelected: { borderColor: colors.accent, backgroundColor: colors.accent },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: colors.textMuted,
    marginRight: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxChecked: { backgroundColor: colors.accent, borderColor: colors.accent },
  checkboxMark: { color: colors.white, fontSize: 12, fontWeight: '700' },
  optionLabel: { fontSize: 15, color: colors.textPrimary },
  applyButton: { backgroundColor: colors.accent, borderRadius: 10, padding: 16, alignItems: 'center', marginTop: 24 },
  applyButtonText: { color: colors.white, fontSize: 16, fontWeight: '600' },
  resetLink: { padding: 14, alignItems: 'center' },
  resetLinkText: { color: colors.textSecondary, fontSize: 14 },
  quickChatContainer: { flex: 1, backgroundColor: colors.bg },
  quickChatHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 16,
    paddingTop: 50,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  quickChatHeaderActions: { flexDirection: 'row', alignItems: 'center' },
  quickChatTitle: { fontSize: 18, fontWeight: '700', color: colors.textPrimary },
  quickChatList: { padding: 14, flexGrow: 1 },
  quickChatLoadOlder: {
    alignSelf: 'center',
    paddingVertical: 8,
    paddingHorizontal: 14,
    marginBottom: 8,
  },
  quickChatLoadOlderText: { color: colors.accent, fontSize: 13, fontWeight: '600' },
  bubble: { maxWidth: '78%', borderRadius: 14, paddingVertical: 10, paddingHorizontal: 14, marginBottom: 8 },
  bubbleMine: { backgroundColor: colors.accent, alignSelf: 'flex-end' },
  bubbleTheirs: { backgroundColor: colors.border, alignSelf: 'flex-start' },
  bubbleTextMine: { color: colors.white, fontSize: 15 },
  bubbleTextTheirs: { color: colors.textPrimary, fontSize: 15 },
  deletedText: { color: colors.textMuted, fontSize: 15, fontStyle: 'italic' },
  keyWarning: {
    margin: 10,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.danger,
    backgroundColor: 'rgba(255, 59, 48, 0.08)',
  },
  keyWarningTitle: { color: colors.danger, fontWeight: '700', fontSize: 14, marginBottom: 6 },
  keyWarningText: { color: colors.textSecondary, fontSize: 13, lineHeight: 18 },
  keyWarningButton: { alignSelf: 'flex-start', marginTop: 10, paddingVertical: 6 },
  keyWarningButtonText: { color: colors.accent, fontWeight: '600', fontSize: 14 },
  quickChatInputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    padding: 10,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  quickChatInput: {
    flex: 1,
    backgroundColor: colors.surface,
    color: colors.textPrimary,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 18,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginRight: 8,
    maxHeight: 100,
    fontSize: 15,
  },
  quickChatSend: { backgroundColor: colors.accent, borderRadius: 18, paddingHorizontal: 16, paddingVertical: 10 },
  quickChatSendText: { color: colors.white, fontWeight: '600' },
  buttonDisabledOpacity: { opacity: 0.5 },
  imageBubble: { padding: 4 },
  chatImage: { width: 200, height: 200, borderRadius: 10, backgroundColor: colors.surface },
  chatImageLoading: { alignItems: 'center', justifyContent: 'center' },
  attachButton: { padding: 8, marginRight: 4, marginBottom: 2 },
  previewOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.9)', justifyContent: 'center', alignItems: 'center' },
  previewClose: {
    position: 'absolute',
    top: 50,
    right: 20,
    zIndex: 10,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(255,255,255,0.15)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewImage: { width: '100%', height: '80%' },
});
