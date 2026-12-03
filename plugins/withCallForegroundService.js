// plugins/withCallForegroundService.js
//
// Пока идёт звонок, приложение должно оставаться живым при выключенном экране.
// Без foreground service Android вправе заморозить процесс (особенно на
// Xiaomi/Huawei/Samsung), и WebRTC-аудио обрывается вместе с ним.
//
// Плагин нужен потому, что android/ у проекта в .gitignore и генерируется
// заново: правки в сгенерированном нативном проекте потерялись бы. Здесь всё
// воспроизводимо при expo prebuild:
//   1. разрешения и <service> в AndroidManifest.xml;
//   2. Kotlin-исходники сервиса и React Native модуля;
//   3. регистрация пакета в MainApplication.kt.
//
// Ничего не делает на iOS: там фоновая аудиосессия настраивается отдельно.

const {
  withAndroidManifest,
  withDangerousMod,
  withMainApplication,
} = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');

// Разрешения намеренно добавляются здесь, а не в app.json: они нужны именно
// этому сервису, и рядом с ним их проще поддерживать.
const ANDROID_PERMISSIONS = [
  // Сам foreground service.
  'android.permission.FOREGROUND_SERVICE',
  // Тип microphone (Android 14+). Без него startForeground с этим типом
  // падает с SecurityException.
  'android.permission.FOREGROUND_SERVICE_MICROPHONE',
  // PARTIAL_WAKE_LOCK: не даём процессору и Wi-Fi заснуть во время звонка.
  'android.permission.WAKE_LOCK',
  // setMode(MODE_IN_COMMUNICATION) / setSpeakerphoneOn.
  'android.permission.MODIFY_AUDIO_SETTINGS',
  // Постоянное уведомление сервиса на Android 13+.
  'android.permission.POST_NOTIFICATIONS',
];

const SERVICE_NAME = '.CallForegroundService';
const KOTLIN_FILES = [
  'CallForegroundService.kt',
  'CallForegroundModule.kt',
  'CallForegroundPackage.kt',
];
const TEMPLATE_DIR = path.join(__dirname, 'call-foreground');

function addPermissions(androidManifest) {
  const manifest = androidManifest.manifest;
  if (!Array.isArray(manifest['uses-permission'])) {
    manifest['uses-permission'] = [];
  }
  const existing = new Set(
    manifest['uses-permission'].map((entry) => entry?.$?.['android:name'])
  );
  for (const name of ANDROID_PERMISSIONS) {
    if (!existing.has(name)) {
      manifest['uses-permission'].push({ $: { 'android:name': name } });
      existing.add(name);
    }
  }
  return androidManifest;
}

function addService(androidManifest) {
  const application = androidManifest.manifest.application?.[0];
  if (!application) {
    throw new Error('withCallForegroundService: в манифесте нет <application>');
  }
  if (!Array.isArray(application.service)) {
    application.service = [];
  }
  const exists = application.service.some(
    (service) => service?.$?.['android:name'] === SERVICE_NAME
  );
  if (!exists) {
    application.service.push({
      $: {
        'android:name': SERVICE_NAME,
        'android:foregroundServiceType': 'microphone',
        'android:exported': 'false',
        // Сервис не должен умирать вместе с задачей: звонок продолжается,
        // даже если пользователь смахнул приложение из недавних.
        'android:stopWithTask': 'false',
      },
    });
  }
  return androidManifest;
}

function withCallManifest(config) {
  return withAndroidManifest(config, (config) => {
    config.modResults = addPermissions(config.modResults);
    config.modResults = addService(config.modResults);
    return config;
  });
}

function withCallSources(config) {
  return withDangerousMod(config, [
    'android',
    async (config) => {
      const packageName = config.android?.package ?? 'com.addate.ADDate';
      const javaDir = path.join(
        config.modRequest.projectRoot,
        'android',
        'app',
        'src',
        'main',
        'java',
        ...packageName.split('.')
      );
      await fs.promises.mkdir(javaDir, { recursive: true });

      for (const file of KOTLIN_FILES) {
        const source = await fs.promises.readFile(
          path.join(TEMPLATE_DIR, file),
          'utf8'
        );
        await fs.promises.writeFile(
          path.join(javaDir, file),
          source.replace(/__PACKAGE__/g, packageName),
          'utf8'
        );
      }

      // Маленькая монохромная иконка для уведомления сервиса. Системная
      // ic_menu_call на части прошивок рисуется как белый квадрат.
      const drawableDir = path.join(
        config.modRequest.projectRoot,
        'android',
        'app',
        'src',
        'main',
        'res',
        'drawable'
      );
      await fs.promises.mkdir(drawableDir, { recursive: true });
      await fs.promises.copyFile(
        path.join(TEMPLATE_DIR, 'ic_call_notification.xml'),
        path.join(drawableDir, 'ic_call_notification.xml')
      );

      return config;
    },
  ]);
}

function withCallPackage(config) {
  return withMainApplication(config, (config) => {
    if (config.modResults.contents.includes('CallForegroundPackage')) {
      return config;
    }
    const marker = 'PackageList(this).packages.apply {';
    const index = config.modResults.contents.indexOf(marker);
    if (index === -1) {
      throw new Error(
        'withCallForegroundService: не найден PackageList(this).packages.apply { ' +
          'в MainApplication — шаблон Expo изменился, пакет не зарегистрирован.'
      );
    }
    const insertAt = index + marker.length;
    config.modResults.contents =
      config.modResults.contents.slice(0, insertAt) +
      '\n          add(CallForegroundPackage())' +
      config.modResults.contents.slice(insertAt);
    return config;
  });
}

module.exports = function withCallForegroundService(config) {
  config = withCallManifest(config);
  config = withCallSources(config);
  config = withCallPackage(config);
  return config;
};
