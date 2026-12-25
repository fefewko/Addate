// src/lib/initialRoute.ts
import { supabase } from './supabase';
import { loadCachedMyProfile, saveCachedMyProfile } from './cache';

export type InitialRoute =
  | 'SignIn'
  | 'SignUp'
  | 'ProfileSetup'
  | 'ModerationPending'
  | 'Tabs';

// Куда отправлять пользователя после появления сессии. Вынесено отдельно,
// потому что логика нужна в двух местах: при старте приложения и после
// подтверждения email по ссылке из письма (AuthCallback).
export async function resolveInitialRoute(): Promise<InitialRoute> {
  const {
    data: { session },
    error: sessionError,
  } = await supabase.auth.getSession();

  if (sessionError) {
    throw new Error('Не удалось проверить сессию: ' + sessionError.message);
  }

  if (!session) {
    return 'SignIn';
  }

  const { data, error: profileError } = await supabase
    .rpc('my_profile')
    .maybeSingle();

  let profile = data as {
    display_name: string | null;
    moderation_status: string | null;
  } | null;

  if (profileError) {
    // Офлайн-старт: если своя анкета уже сохранена в кеше, пускаем в
    // приложение по ней, а не показываем экран ошибки.
    const cached = await loadCachedMyProfile(session.user.id);
    if (cached) {
      profile = cached as { display_name: string | null; moderation_status: string | null };
    } else {
      throw new Error('Не удалось загрузить анкету: ' + profileError.message);
    }
  } else if (profile) {
    void saveCachedMyProfile(session.user.id, profile as unknown as Record<string, unknown>);
  }

  if (!profile || !profile.display_name) {
    return 'ProfileSetup';
  }

  return profile.moderation_status === 'approved' ? 'Tabs' : 'ModerationPending';
}
