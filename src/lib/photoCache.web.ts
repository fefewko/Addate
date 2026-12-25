// src/lib/photoCache.web.ts
//
// На вебе локальной файловой системы для кеша фото нет: браузер сам кеширует
// изображения по HTTP, поэтому возвращаем исходный URL. Ключ пользователя
// учитываем только для совместимости сигнатуры и очистки.

export async function getCachedPhotoUri(
  _userId: string,
  url: string | null | undefined
): Promise<string | null> {
  return url ?? null;
}

export async function clearCachedPhotos(_userId: string): Promise<void> {
  // На вебе чистить нечего.
}
