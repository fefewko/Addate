// src/lib/photoCache.native.ts
//
// Кеш фотографий анкет на диске (только нативные платформы). Копии лежат в
// кеш-каталоге приложения в подпапке конкретного пользователя, поэтому при
// смене аккаунта чужой кеш не используется, а при выходе удаляется.
//
// Имя файла — хеш URL. Если сервер вернул новый URL (пользователь поменял
// фото), хеш меняется, и картинка скачивается заново; старый файл больше не
// используется и удаляется вместе с остальным кешем при выходе.

import { Directory, File, Paths } from 'expo-file-system';
import { log } from './log';

const ROOT_DIR = 'addate-photo-cache';

const inflight = new Map<string, Promise<string>>();
// Поколение кеша пользователя: увеличивается при очистке. Загрузка, начатая
// до выхода из аккаунта, увидит смену поколения и не запишет файл обратно.
const generations = new Map<string, number>();

function safeUser(userId: string): string {
  return userId.replace(/[^A-Za-z0-9_-]/g, '_');
}

// Быстрый детерминированный хеш (две FNV-подобные свёртки) — 16 hex-символов.
function hashUrl(url: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
  );
}

function extensionForUrl(url: string): string {
  const match = /\.(png|jpe?g|webp|gif|heic)(?:[?#]|$)/i.exec(url);
  if (!match) return 'jpg';
  const ext = match[1].toLowerCase();
  return ext === 'jpeg' ? 'jpg' : ext;
}

function userDirectory(userId: string): Directory {
  return new Directory(Paths.cache, ROOT_DIR, safeUser(userId));
}

function photoFile(userId: string, url: string): File {
  return new File(userDirectory(userId), `${hashUrl(url)}.${extensionForUrl(url)}`);
}

async function ensureDirectory(userId: string): Promise<void> {
  const dir = userDirectory(userId);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
}

export async function getCachedPhotoUri(
  userId: string,
  url: string | null | undefined
): Promise<string | null> {
  if (!url) return null;
  if (/^(file|data|blob|content):/i.test(url)) return url;

  const key = `${userId}|${url}`;
  const pending = inflight.get(key);
  if (pending) return pending;

  const file = photoFile(userId, url);
  try {
    if (file.exists) return file.uri;
  } catch {
    // Если проверить файл не удалось, просто попробуем скачать.
  }

  const generation = generations.get(userId) ?? 0;
  const task = (async (): Promise<string> => {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = await response.arrayBuffer();
      if ((generations.get(userId) ?? 0) !== generation) return url;
      await ensureDirectory(userId);
      if ((generations.get(userId) ?? 0) !== generation) return url;
      file.create({ overwrite: true, intermediates: true });
      file.write(new Uint8Array(buffer));
      return file.uri;
    } catch (e) {
      log.debug('Кеш фото: не удалось сохранить копию, используем URL:', e);
      return url;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, task);
  return task;
}

export async function clearCachedPhotos(userId: string): Promise<void> {
  generations.set(userId, (generations.get(userId) ?? 0) + 1);
  const prefix = `${userId}|`;
  for (const key of Array.from(inflight.keys())) {
    if (key.startsWith(prefix)) inflight.delete(key);
  }
  try {
    const dir = userDirectory(userId);
    if (dir.exists) dir.delete();
  } catch (e) {
    log.warn('Кеш фото: не удалось очистить:', e);
  }
}
