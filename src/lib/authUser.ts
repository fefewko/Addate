// src/lib/authUser.ts
//
// Получение текущего пользователя с офлайн-фолбэком. supabase.auth.getUser()
// проверяет токен на сервере и без сети возвращает ошибку, из-за чего экраны
// показывали «Не удалось проверить сессию» вместо локального кеша. Если
// проверить пользователя через сервер не удалось, берём сохранённую сессию
// из локального хранилища (getSession читает её без сети).

import type { User } from '@supabase/supabase-js';
import { supabase } from './supabase';

export async function getAuthUser(): Promise<User | null> {
  try {
    const { data, error } = await supabase.auth.getUser();
    if (data.user) return data.user;
    if (!error) return null;
  } catch {
    // Сеть недоступна — пробуем локальную сессию.
  }

  try {
    const { data } = await supabase.auth.getSession();
    return data.session?.user ?? null;
  } catch {
    return null;
  }
}
