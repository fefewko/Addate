// src/ui/CachedPhoto.tsx
//
// Фото анкеты с локальным кешем: сначала показывается по исходному URL (или
// сразу локальной копией, если она уже есть), затем подменяется локальным
// файлом из photoCache. При изменении URL ключ кеша меняется, и картинка
// скачивается заново.

import React, { useEffect, useState } from 'react';
import { Image, type ImageProps, type ImageStyle, type StyleProp } from 'react-native';
import { getCachedPhotoUri } from '../lib/photoCache';

export function useCachedPhotoUri(
  userId: string | null | undefined,
  url: string | null | undefined
): string | null {
  const key = `${userId ?? ''}|${url ?? ''}`;
  const [resolved, setResolved] = useState<{ key: string; uri: string | null }>({
    key,
    uri: url ?? null,
  });

  useEffect(() => {
    let cancelled = false;
    if (!url) {
      setResolved({ key, uri: null });
      return;
    }

    // Сразу отдаём то, что можно показать без ожидания: если локальная копия
    // уже есть, getCachedPhotoUri вернёт её почти мгновенно; иначе — URL.
    setResolved({ key, uri: url });
    if (!userId) return;

    getCachedPhotoUri(userId, url)
      .then((local) => {
        if (!cancelled && local) setResolved({ key, uri: local });
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [key, userId, url]);

  // При смене URL не показываем на кадр старую картинку.
  return resolved.key === key ? resolved.uri : url ?? null;
}

type CachedPhotoProps = {
  userId?: string | null;
  url?: string | null;
  style?: StyleProp<ImageStyle>;
  resizeMode?: ImageProps['resizeMode'];
};

export default function CachedPhoto({ userId, url, style, resizeMode }: CachedPhotoProps) {
  const uri = useCachedPhotoUri(userId, url);
  if (!uri) return null;
  return <Image source={{ uri }} style={style} resizeMode={resizeMode} />;
}
