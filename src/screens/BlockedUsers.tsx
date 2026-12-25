// src/screens/BlockedUsers.tsx
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { appAlert } from '../lib/alert';
import { useFocusEffect } from '@react-navigation/native';
import { supabase } from '../lib/supabase';
import { getAuthUser } from '../lib/authUser';
import {
  loadCachedBlocks,
  loadCachedProfileCards,
  removeCachedBlock,
  saveCachedBlocks,
  saveCachedProfileCards,
} from '../lib/cache';
import CachedPhoto from '../ui/CachedPhoto';
import LoadError from '../ui/LoadError';
import { colors } from '../lib/theme';

type BlockedItem = {
  blockId: string;
  userId: string;
  displayName: string;
  photoUrl: string | null;
};

function mapBlockedItem(
  blockId: string,
  userId: string,
  card:
    | {
        display_name?: string | null;
        photo_url?: string | null;
        profile_hidden?: boolean | null;
      }
    | undefined
): BlockedItem {
  const hidden = card?.profile_hidden === true;
  return {
    blockId,
    userId,
    displayName: hidden ? 'Скрытая анкета' : card?.display_name || 'Без имени',
    photoUrl: hidden ? null : card?.photo_url || null,
  };
}

export default function BlockedUsers() {
  const [items, setItems] = useState<BlockedItem[]>([]);
  const [myId, setMyId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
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

    // 1. Локальный кеш блокировок и анкет.
    const cachedBlocks = (await loadCachedBlocks(userId, userId)).filter(
      (b) => b.blocker_id === userId
    );
    const hadCache = cachedBlocks.length > 0;
    if (hadCache) {
      const cachedCards = await loadCachedProfileCards(
        userId,
        cachedBlocks.map((b) => b.blocked_id)
      );
      setItems(
        cachedBlocks.map((b) =>
          mapBlockedItem(
            b.id,
            b.blocked_id,
            cachedCards[b.blocked_id] as unknown as
              | {
                  display_name?: string | null;
                  photo_url?: string | null;
                  profile_hidden?: boolean | null;
                }
              | undefined
          )
        )
      );
      setLoading(false);
      setLoadError(null);
    }

    // 2. Сеть.
    const { data: blocks, error: blocksError } = await supabase
      .from('blocks')
      .select('id, blocker_id, blocked_id')
      .eq('blocker_id', userId);

    if (blocksError) {
      setLoading(false);
      if (!hadCache) {
        setLoadError('Не удалось загрузить блокировки: ' + blocksError.message);
      }
      return;
    }

    if (blocks) {
      void saveCachedBlocks(
        userId,
        blocks as { id: string; blocker_id: string; blocked_id: string }[]
      );
    }

    if (!blocks || blocks.length === 0) {
      setItems([]);
      setLoading(false);
      return;
    }

    const ids = blocks.map((b) => b.blocked_id);
    const { data: profiles, error: cardsError } = await supabase
      .from('profile_cards')
      .select('id, display_name, photo_url, profile_hidden')
      .in('id', ids);

    let profileMap: Map<string, {
      display_name: string | null;
      photo_url: string | null;
      profile_hidden: boolean | null;
    }>;

    if (cardsError || !profiles) {
      // Офлайн: названия/фото берём из локального кеша анкет.
      const cachedCards = await loadCachedProfileCards(userId, ids);
      profileMap = new Map(
        Object.entries(cachedCards).map(([id, card]) => [
          id,
          {
            display_name: (card.display_name as string | null) ?? null,
            photo_url: (card.photo_url as string | null) ?? null,
            profile_hidden: (card.profile_hidden as boolean | null) ?? null,
          },
        ])
      );
    } else {
      void saveCachedProfileCards(
        userId,
        profiles as unknown as { id: string; [key: string]: unknown }[]
      );
      profileMap = new Map(
        profiles.map((p) => [
          p.id,
          {
            display_name: p.display_name as string | null,
            photo_url: p.photo_url as string | null,
            profile_hidden: p.profile_hidden as boolean | null,
          },
        ])
      );
    }

    setItems(
      blocks.map((b) =>
        mapBlockedItem(b.id, b.blocked_id, profileMap.get(b.blocked_id))
      )
    );
    setLoading(false);
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load])
  );

  function handleUnblock(item: BlockedItem) {
    appAlert.alert('Разблокировать?', `${item.displayName} снова сможет видеть вашу анкету и писать вам.`, [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Разблокировать',
        onPress: async () => {
          const { error } = await supabase.from('blocks').delete().eq('id', item.blockId);
          if (error) {
            appAlert.alert('Ошибка', 'Не удалось разблокировать: ' + error.message);
            return;
          }
          setItems((prev) => prev.filter((i) => i.blockId !== item.blockId));
          if (myId) void removeCachedBlock(myId, item.blockId);
        },
      },
    ]);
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
        <Text style={styles.emptyText}>Заблокированных пользователей нет.</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {items.map((item) => (
        <View key={item.blockId} style={styles.row}>
          {item.photoUrl ? (
            <CachedPhoto userId={myId} url={item.photoUrl} style={styles.avatar} />
          ) : (
            <View style={[styles.avatar, styles.avatarPlaceholder]}>
              <Text style={styles.avatarPlaceholderText}>{item.displayName.charAt(0).toUpperCase()}</Text>
            </View>
          )}
          <Text style={styles.name}>{item.displayName}</Text>
          <TouchableOpacity style={styles.unblockButton} onPress={() => handleUnblock(item)}>
            <Text style={styles.unblockButtonText}>Разблокировать</Text>
          </TouchableOpacity>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, backgroundColor: colors.bg },
  emptyText: { color: colors.textSecondary, fontSize: 15, textAlign: 'center' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  avatar: { width: 44, height: 44, borderRadius: 22, marginRight: 12, backgroundColor: colors.surface },
  avatarPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  avatarPlaceholderText: { fontSize: 16, fontWeight: '600', color: colors.textMuted },
  name: { flex: 1, color: colors.textPrimary, fontSize: 15, fontWeight: '600' },
  unblockButton: { paddingVertical: 8, paddingHorizontal: 12 },
  unblockButtonText: { color: colors.accent, fontSize: 13, fontWeight: '600' },
});
