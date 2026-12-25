// src/screens/Chat.tsx
import React, { useEffect, useRef, useState } from 'react';
import type { RootNavigation } from '../lib/navigation';
import { log } from '../lib/log';
import { View, Text, TextInput, TouchableOpacity, FlatList, Image, Modal, ActivityIndicator, StyleSheet, KeyboardAvoidingView, Platform, ActionSheetIOS } from 'react-native';
import { appAlert } from '../lib/alert';
import { useNavigation, useRoute } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as ImagePicker from 'expo-image-picker';
import Ionicons from '@expo/vector-icons/Ionicons';
import { supabase } from '../lib/supabase';
import { uploadEncryptedChatImage, writeDecryptedImage } from '../lib/chatImages';
import { colors } from '../lib/theme';
import { encryptText, prepareSendSession } from '../lib/e2ee';
import { offerKeyReset } from '../lib/e2eeReset';
import {
  deleteMessageForEveryone,
  deleteMessageForMe,
  sendEncryptedMessage,
} from '../lib/messageApi';
import { useChatMessages, type ChatMessage } from '../lib/useChatMessages';
import { getAuthUser } from '../lib/authUser';
import {
  loadCachedPeerId,
  loadCachedProfileCard,
  saveCachedBlocks,
  saveCachedProfileCards,
} from '../lib/cache';
import CachedPhoto from '../ui/CachedPhoto';

type Message = ChatMessage;

const REPORT_CATEGORIES: { value: string; label: string }[] = [
  { value: 'harassment', label: 'Домогательства или оскорбления' },
  { value: 'spam_or_ads', label: 'Спам или реклама веществ' },
  { value: 'fake_profile', label: 'Фейковый профиль' },
  { value: 'scam', label: 'Мошенничество' },
  { value: 'other', label: 'Другое' },
];

export default function Chat() {
  const navigation = useNavigation<RootNavigation>();
  const route = useRoute<any>();
  // params может не быть вовсе, если адрес пришёл без matchId (/chat/):
  // без значения по умолчанию обращение к route.params падало бы при рендере
  // и оставляло пустую страницу.
  const { matchId, otherUserId, otherName, otherAge } = route.params ?? {};
  const insets = useSafeAreaInsets();

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [myId, setMyId] = useState<string | null>(null);
  const [peerId, setPeerId] = useState<string | null>(otherUserId ?? null);
  const [peerName, setPeerName] = useState<string | null>(null);
  const [peerPhoto, setPeerPhoto] = useState<string | null>(null);
  const [isSupport, setIsSupport] = useState(false);
  const [sending, setSending] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const listRef = useRef<FlatList>(null);
  // Синхронный флаг против двойного тапа: setSending обновляется асинхронно, и
  // второй вызов успевает проскочить до перерисовки.
  const sendingRef = useRef(false);
  // Автопрокрутка в низ только если пользователь и так у нижнего края: иначе
  // догрузка старых сообщений или расшифровка не должны дёргать позицию.
  const stickToBottomRef = useRef(true);

  const {
    messages,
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
  } = useChatMessages({ active: true, matchId, myId, peerId });

  useEffect(() => {
    stickToBottomRef.current = true;
  }, [matchId]);

  useEffect(() => {
    let cancelled = false;
    getAuthUser()
      .then((user) => {
        if (!cancelled && user) setMyId(user.id);
      })
      .catch((e) => log.warn('Не удалось проверить сессию:', e));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const name = peerName || otherName;
    const title = otherAge ? `${name || 'Чат'}, ${otherAge}` : name || 'Чат';

    // Переход в анкету собеседника прямо из переписки: тап по аватарке в шапке.
    // peerId может прийти позже (при открытии по ссылке chat/:matchId), поэтому
    // эффект зависит от него. У чата поддержки анкеты нет — аватарку не показываем.
    const peerProfileId = isSupport ? null : peerId ?? otherUserId ?? null;
    navigation.setOptions({
      title,
      headerRight: peerProfileId
        ? () => (
            <View style={styles.headerActions}>
              {/* Кнопка E2EE-звонка: открывает CallScreen с outgoing=true,
                  который через EncryptedCall.start() инициирует offer. */}
              <TouchableOpacity
                onPress={() => {
                  if (!peerId) return;
                  navigation.navigate('Call', {
                    matchId,
                    peerId,
                    peerName: peerName || otherName || null,
                    outgoing: true,
                  });
                }}
                accessibilityRole="button"
                accessibilityLabel="Позвонить"
                style={styles.headerButton}
              >
                <Ionicons name="call-outline" size={22} color={colors.accent} />
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() =>
                  navigation.navigate('ProfileDetail', { profileId: peerProfileId, fromChat: true })
                }
                accessibilityRole="button"
                accessibilityLabel="Открыть анкету"
                style={{ paddingHorizontal: 12, paddingVertical: 4 }}
              >
                {peerPhoto ? (
                  <CachedPhoto userId={myId} url={peerPhoto} style={styles.headerAvatar} />
                ) : (
                  <Ionicons name="person-circle-outline" size={26} color={colors.textPrimary} />
                )}
              </TouchableOpacity>
            </View>
          )
        : undefined,
    });
  }, [navigation, otherName, otherAge, peerId, otherUserId, isSupport, peerName, peerPhoto, myId]);

  useEffect(() => {
    // Аватар и имя собеседника. Нужны и при открытии по ссылке chat/:matchId,
    // когда в параметрах есть только matchId: раньше здесь был безусловный
    // запрос с .eq('id', undefined), который PostgREST отклонял ошибкой.
    if (!peerId) {
      setIsSupport(false);
      setPeerName(null);
      setPeerPhoto(null);
      return;
    }

    let cancelled = false;
    const applyCard = (data: {
      display_name?: string | null;
      photo_url?: string | null;
      is_admin?: boolean | null;
      profile_hidden?: boolean | null;
    } | null) => {
      const hidden = data?.profile_hidden === true;
      setIsSupport(!!data?.is_admin);
      setPeerName(hidden ? 'Скрытая анкета' : data?.display_name ?? null);
      setPeerPhoto(hidden ? null : data?.photo_url ?? null);
    };

    (async () => {
      const user = await getAuthUser();
      const { data, error } = await supabase
        .from('profile_cards')
        .select('id, display_name, photo_url, is_admin, profile_hidden')
        .eq('id', peerId)
        .maybeSingle();
      if (cancelled) return;

      if (error || !data) {
        // Офлайн: берём сохранённую копию анкеты.
        if (user) {
          const cached = await loadCachedProfileCard(user.id, peerId);
          if (!cancelled && cached) {
            applyCard(cached as unknown as Parameters<typeof applyCard>[0]);
          }
        }
        return;
      }

      applyCard(data);
      if (user && data) {
        void saveCachedProfileCards(user.id, [
          data as unknown as { id: string; [key: string]: unknown },
        ]);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [peerId]);

  // При входе по ссылке chat/:matchId в параметрах есть только matchId, без
  // otherUserId. Раньше в этом случае собеседник оставался неизвестным, и
  // отправка сообщений всегда падала с «сессия шифрования не готова»: не у
  // кого было запросить публичный ключ. Достаём второго участника из matches.
  useEffect(() => {
    if (otherUserId) {
      setPeerId(otherUserId);
      return;
    }

    let cancelled = false;
    (async () => {
      const user = await getAuthUser();
      if (!user || cancelled) return;

      const { data, error } = await supabase
        .from('matches')
        .select('user_a, user_b')
        .eq('id', matchId)
        .maybeSingle();
      if (cancelled) return;
      if (error || !data) {
        const cachedPeer = await loadCachedPeerId(user.id, matchId);
        if (!cancelled && cachedPeer) setPeerId(cachedPeer);
        return;
      }

      setPeerId(data.user_a === user.id ? data.user_b : data.user_a);
    })();

    return () => {
      cancelled = true;
    };
  }, [otherUserId, matchId]);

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
    if (!text.trim() || !myId || sendingRef.current) return;

    if (keyWarning) {
      appAlert.alert(
        'Ключ собеседника изменился',
        `Новый отпечаток: ${keyWarning.fingerprint}.\n\nЕсли собеседник переустановил приложение или вышел и вошёл заново — это ожидаемо. Сверьте отпечаток по другому каналу связи. Пока ключ не подтверждён, отправка заблокирована.`,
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
      const session = await prepareSendSession(myId, peerId);
      if (!session.ok) {
        setText(content);
        log.warn('E2EE: не удалось подготовить сессию шифрования:', session.cause ?? session.message);
        if (session.needsKeyReset) {
          // Ключ остался от старой установки: предлагаем заменить и повторить
          // отправку. Текст уже возвращён в поле, поэтому handleSend() заново
          // возьмёт то же содержимое.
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
        setText(content); // возвращаем текст в поле, чтобы не потерять
      } else {
        stickToBottomRef.current = true;
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  async function handlePickImage() {
    if (!myId || uploadingImage) return;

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

  // Вынесено из handlePickImage, чтобы после замены ключа можно было повторить
  // отправку уже выбранного фото, а не заставлять пользователя выбирать его
  // заново.
  async function sendImage(uri: string) {
    if (!myId) return;
    setUploadingImage(true);
    try {
      const session = await prepareSendSession(myId, peerId);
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

  async function handleBlock() {
    appAlert.alert(
      'Заблокировать пользователя?',
      `${otherName || 'Этот человек'} больше не сможет вам писать, и вы не увидите его(её) анкету.`,
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Заблокировать',
          style: 'destructive',
          onPress: async () => {
            if (!myId) return;
            const { data: inserted, error } = await supabase
              .from('blocks')
              .insert({
                blocker_id: myId,
                blocked_id: otherUserId,
              })
              .select('id, blocker_id, blocked_id, created_at')
              .single();
            if (error) {
              if (error.message.includes('Нельзя заблокировать поддержку')) {
                appAlert.alert('Нельзя заблокировать', 'Аккаунт поддержки заблокировать нельзя.');
              } else {
                appAlert.alert('Ошибка', 'Не удалось заблокировать пользователя.');
              }
              return;
            }
            if (inserted) {
              void saveCachedBlocks(myId, [
                inserted as { id: string; blocker_id: string; blocked_id: string },
              ]);
            }
            // ChatList — вкладка нижней навигации, а не экран корневого
            // стека, поэтому идём через Tabs с указанием вложенного экрана.
            navigation.navigate('Tabs', { screen: 'ChatList' });
          },
        },
      ]
    );
  }

  function handleReport() {
    // Простой выбор категории через нативный action sheet (iOS) или Alert (Android)
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: [...REPORT_CATEGORIES.map((c) => c.label), 'Отмена'],
          cancelButtonIndex: REPORT_CATEGORIES.length,
        },
        (index) => {
          if (index < REPORT_CATEGORIES.length) {
            submitReport(REPORT_CATEGORIES[index].value);
          }
        }
      );
    } else {
      appAlert.alert(
        'Пожаловаться',
        'Выберите причину',
        [
          ...REPORT_CATEGORIES.map((c) => ({
            text: c.label,
            onPress: () => submitReport(c.value),
          })),
          { text: 'Отмена', style: 'cancel' as const },
        ]
      );
    }
  }

  async function submitReport(category: string) {
    if (!myId) return;
    const { error } = await supabase.from('reports').insert({
      reporter_id: myId,
      reported_id: otherUserId,
      category,
    });

    if (error) {
      appAlert.alert('Ошибка', 'Не удалось отправить жалобу.');
      return;
    }
    appAlert.alert('Спасибо', 'Жалоба отправлена на рассмотрение модератору.');
  }

  async function handleLoadOlder() {
    // Догрузка идёт в начало списка: не утягиваем пользователя вниз, когда
    // сообщения догрузятся и расшифруются.
    stickToBottomRef.current = false;
    await loadOlder();
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={90}
    >
      <View style={styles.header}>
        {!isSupport && peerFingerprint && (
          <TouchableOpacity
            onPress={() =>
              appAlert.alert(
                'Проверка ключа',
                `Отпечаток ключа собеседника:\n${peerFingerprint}\n\nЕсли он совпадает с тем, что собеседник видит у себя, ключ не подменяли. Смена отпечатка означает переустановку приложения или новое устройство.`
              )
            }
            style={styles.headerButton}
          >
            <Text style={styles.headerButtonText}>Ключ</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity onPress={handleReport} style={styles.headerButton}>
          <Text style={styles.headerButtonText}>Пожаловаться</Text>
        </TouchableOpacity>
        {!isSupport && (
          <TouchableOpacity onPress={handleBlock} style={styles.headerButton}>
            <Text style={[styles.headerButtonText, styles.blockText]}>Заблокировать</Text>
          </TouchableOpacity>
        )}
      </View>

      {keyWarning && (
        <View style={styles.keyWarning}>
          <Text style={styles.keyWarningTitle}>Ключ собеседника изменился</Text>
          <Text style={styles.keyWarningText}>
            Новый отпечаток: {keyWarning.fingerprint}. Старые сообщения этим ключом не
            расшифровываются. Если собеседник переустанавливал приложение или выходил из
            аккаунта — это ожидаемо. Сверьте отпечаток по другому каналу связи.
          </Text>
          <TouchableOpacity onPress={acceptPeerKey} style={styles.keyWarningButton}>
            <Text style={styles.keyWarningButtonText}>Принять новый ключ</Text>
          </TouchableOpacity>
        </View>
      )}

      <FlatList
        ref={listRef}
        data={messages}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.messageList}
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
              style={styles.loadOlderButton}
            >
              {loadingOlder ? (
                <ActivityIndicator size="small" color={colors.accent} />
              ) : (
                <Text style={styles.loadOlderButtonText}>Загрузить ещё</Text>
              )}
            </TouchableOpacity>
          ) : null
        }
        renderItem={({ item, index }) => {
          const isMine = item.sender_id === myId;

          // Аватар собеседника — только у последнего сообщения серии, иначе он
          // повторялся бы у каждого пузыря подряд.
          const next = messages[index + 1];
          const showAvatar = !isMine && (!next || next.sender_id !== item.sender_id);

          const avatar = showAvatar ? (
            peerPhoto ? (
              <CachedPhoto userId={myId} url={peerPhoto} style={styles.messageAvatar} />
            ) : (
              <View style={[styles.messageAvatar, styles.messageAvatarPlaceholder]}>
                <Text style={styles.messageAvatarLetter}>
                  {(peerName || otherName || '?').charAt(0).toUpperCase()}
                </Text>
              </View>
            )
          ) : null;

          const deleted = !!item.deleted_at;

          // Стили пузыря вешаем на сам TouchableOpacity, а не на вложенный View:
          // maxWidth: '78%' должен считаться от ширины строки сообщения. Внутри
          // обёртки без собственной ширины процент разрешается от её содержимого,
          // и текст схлопывается в одну-две буквы на строку.
          const bubbleStyle = [
            styles.bubble,
            isMine ? styles.bubbleMine : styles.bubbleTheirs,
          ];

          if (item.image_path && !deleted) {
            const path = item.image_path;
            const url =
              decryptedImages[path] ?? (item.decrypting ? null : imageUrls[path]) ?? null;
            return (
              <View style={[styles.messageRow, isMine && styles.messageRowMine]}>
                {!isMine && (avatar ?? <View style={styles.messageAvatarSpacer} />)}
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
              </View>
            );
          }

          return (
            <View style={[styles.messageRow, isMine && styles.messageRowMine]}>
              {!isMine && (avatar ?? <View style={styles.messageAvatarSpacer} />)}
              <TouchableOpacity
                activeOpacity={0.85}
                disabled={deleted}
                delayLongPress={350}
                onLongPress={() => handleMessageActions(item)}
                style={bubbleStyle}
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
                  {/* content — колонка text, но после сбоя расшифровки или
                      неожиданного ответа сервера там может оказаться не
                      строка. <Text> с объектом роняет дерево React, и вся
                      страница становится пустой. */}
                  {deleted
                    ? 'Сообщение удалено'
                    : item.decrypting
                      ? 'Расшифровка…'
                      : typeof item.content === 'string'
                        ? item.content
                        : ''}
                </Text>
              </TouchableOpacity>
            </View>
          );
        }}
      />

      <View style={[styles.inputRow, { paddingBottom: Math.max(insets.bottom, 10) }]}>
        <TouchableOpacity style={styles.attachButton} onPress={handlePickImage} disabled={uploadingImage}>
          {uploadingImage ? (
            <ActivityIndicator color={colors.textFaint} size="small" />
          ) : (
            <Ionicons name="image-outline" size={24} color={colors.textFaint} />
          )}
        </TouchableOpacity>
        <TextInput
          style={styles.input}
          placeholderTextColor={colors.textFaint}
          placeholder="Сообщение..."
          value={text}
          onChangeText={setText}
          multiline
        />
        <TouchableOpacity
          style={[styles.sendButton, (!text.trim() || sending) && styles.sendButtonDisabled]}
          onPress={handleSend}
          disabled={!text.trim() || sending}
        >
          <Text style={styles.sendButtonText}>Отправить</Text>
        </TouchableOpacity>
      </View>

      <Modal visible={!!previewUrl} transparent animationType="fade" onRequestClose={() => setPreviewUrl(null)}>
        <View style={styles.previewOverlay}>
          <TouchableOpacity style={styles.previewClose} onPress={() => setPreviewUrl(null)}>
            <Ionicons name="close" size={30} color={colors.white} />
          </TouchableOpacity>
          {previewUrl && (
            <Image source={{ uri: previewUrl }} style={styles.previewImage} resizeMode="contain" />
          )}
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  header: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    padding: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerButton: { marginLeft: 16 },
  headerActions: { flexDirection: 'row', alignItems: 'center' },
  headerButtonText: { fontSize: 13, color: colors.textSecondary },
  blockText: { color: colors.danger },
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
  deletedText: { color: colors.textMuted, fontSize: 15, fontStyle: 'italic' },
  messageList: { padding: 14, flexGrow: 1 },
  loadOlderButton: {
    alignSelf: 'center',
    paddingVertical: 8,
    paddingHorizontal: 14,
    marginBottom: 8,
  },
  loadOlderButtonText: { color: colors.accent, fontSize: 13, fontWeight: '600' },
  messageRow: { flexDirection: 'row', alignItems: 'flex-end', marginBottom: 8 },
  messageRowMine: { justifyContent: 'flex-end' },
  messageAvatar: { width: 30, height: 30, borderRadius: 15, marginRight: 8, backgroundColor: colors.border },
  messageAvatarPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  messageAvatarLetter: { color: colors.textMuted, fontSize: 13, fontWeight: '600' },
  messageAvatarSpacer: { width: 38 },
  headerAvatar: { width: 30, height: 30, borderRadius: 15, backgroundColor: colors.border },
  bubble: { maxWidth: '78%', borderRadius: 14, paddingVertical: 10, paddingHorizontal: 14 },
  imageBubble: { padding: 4 },
  bubbleMine: { backgroundColor: colors.accent },
  bubbleTheirs: { backgroundColor: colors.border },
  bubbleTextMine: { color: colors.white, fontSize: 15 },
  bubbleTextTheirs: { color: colors.textPrimary, fontSize: 15 },
  chatImage: { width: 200, height: 200, borderRadius: 10, backgroundColor: colors.surface },
  chatImageLoading: { alignItems: 'center', justifyContent: 'center' },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    padding: 10,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  attachButton: { padding: 8, marginRight: 4, marginBottom: 2 },
  input: {
    backgroundColor: colors.surface,
    color: colors.textPrimary,
    flex: 1,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 18,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginRight: 8,
    maxHeight: 100,
    fontSize: 15,
  },
  sendButton: { backgroundColor: colors.accent, borderRadius: 18, paddingHorizontal: 16, paddingVertical: 10 },
  sendButtonDisabled: { opacity: 0.5 },
  sendButtonText: { color: colors.white, fontWeight: '600' },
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
