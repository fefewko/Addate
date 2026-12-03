// src/lib/callBackground.ts
//
// Мост к Android foreground service, который держит процесс и сеть живыми,
// пока идёт звонок. Без него при выключении экрана система может заморозить
// приложение, и WebRTC-аудио обрывается.
//
// Нативный модуль добавляется config-плагином plugins/withCallForegroundService.js.
// В Expo Go и в старой сборке без плагина модуля нет — тогда функции просто
// возвращают false, а звонок работает как раньше.

import { NativeModules, Platform } from 'react-native';
import { log } from './log';

type CallForegroundNative = {
  start(): Promise<boolean>;
  stop(): Promise<boolean>;
};

const nativeModule: CallForegroundNative | null =
  Platform.OS === 'android'
    ? ((NativeModules.CallForeground as CallForegroundNative | undefined) ?? null)
    : null;

export function isCallBackgroundAvailable(): boolean {
  return nativeModule !== null;
}

// true — сервис запущен (или уже был запущен). Ошибка не фатальна: звонок
// продолжается, просто без защиты от засыпания.
export async function startCallBackground(): Promise<boolean> {
  if (!nativeModule) return false;
  try {
    await nativeModule.start();
    return true;
  } catch (e) {
    log.warn('RTC-CALL: не удалось включить фоновый режим:', e);
    return false;
  }
}

export async function stopCallBackground(): Promise<void> {
  if (!nativeModule) return;
  try {
    await nativeModule.stop();
  } catch (e) {
    log.warn('RTC-CALL: не удалось выключить фоновый режим:', e);
  }
}
