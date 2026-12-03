package __PACKAGE__

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log

/**
 * Foreground service на время звонка.
 *
 * Зачем: WebRTC-медиа живёт внутри процесса приложения. Когда экран гаснет,
 * Android может заморозить процесс, усыпить Wi-Fi и перестать пропускать
 * RTP-пакеты — звонок обрывается. Пока сервис запущен, система держит процесс
 * в foreground, а PARTIAL_WAKE_LOCK не даёт уснуть процессору и Wi-Fi.
 *
 * Дополнительно сервис запрашивает audio focus: без него звук звонка может
 * быть приглушён или вытеснен другим приложением.
 *
 * Тип сервиса — microphone (Android 14+): он честно сообщает системе, что
 * приложение использует микрофон, и разрешает доступ к нему из фона.
 */
class CallForegroundService : Service() {

  companion object {
    const val ACTION_START = "__PACKAGE__.call.START"
    const val ACTION_STOP = "__PACKAGE__.call.STOP"

    private const val TAG = "ADDateCall"
    private const val CHANNEL_ID = "call_ongoing"
    private const val NOTIFICATION_ID = 4201
    private const val LOCK_TAG = "ADDate:call"

    // Предохранитель: если stop() потеряется, wakelock всё равно отпустится
    // через два часа, а не будет держать батарею сутками.
    private const val WAKE_LOCK_TIMEOUT_MS = 2 * 60 * 60 * 1000L
  }

  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null
  private var audioManager: AudioManager? = null
  private var focusRequest: AudioFocusRequest? = null
  private var audioRequested = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      stopSelf()
      return START_NOT_STICKY
    }

    try {
      startInForeground()
    } catch (e: Exception) {
      // Например, пользователь запретил микрофон или прошивка не разрешила
      // foreground service. Звонок всё равно попробует продолжиться без него.
      Log.e(TAG, "не удалось перейти в foreground", e)
      stopSelf()
      return START_NOT_STICKY
    }

    acquireLocks()
    requestAudioFocus()
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    releaseAudioFocus()
    releaseLocks()
    super.onDestroy()
  }

  private fun startInForeground() {
    createChannel()
    val notification = buildNotification()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(
        NOTIFICATION_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      )
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return

    val channel = NotificationChannel(
      CHANNEL_ID,
      "Звонки",
      NotificationManager.IMPORTANCE_LOW
    ).apply {
      description = "Постоянное уведомление во время звонка"
      setShowBadge(false)
      enableVibration(false)
      setSound(null, null)
      lockscreenVisibility = Notification.VISIBILITY_PRIVATE
    }
    manager.createNotificationChannel(channel)
  }

  @Suppress("DEPRECATION")
  private fun buildNotification(): Notification {
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
    val pendingIntent = if (launchIntent != null) {
      PendingIntent.getActivity(
        this,
        0,
        launchIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    } else {
      null
    }

    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      Notification.Builder(this)
    }

    builder
      .setContentTitle("Идёт звонок")
      .setContentText("ADDate · соединение защищено")
      .setSmallIcon(R.drawable.ic_call_notification)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setCategory(Notification.CATEGORY_CALL)

    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      builder.setPriority(Notification.PRIORITY_LOW)
    }
    if (pendingIntent != null) {
      builder.setContentIntent(pendingIntent)
    }

    return builder.build()
  }

  @Suppress("DEPRECATION")
  private fun acquireLocks() {
    if (wakeLock == null) {
      val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
      wakeLock = powerManager
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, LOCK_TAG)
        .apply {
          setReferenceCounted(false)
          acquire(WAKE_LOCK_TIMEOUT_MS)
        }
    }

    if (wifiLock == null) {
      val wifiManager = applicationContext
        .getSystemService(Context.WIFI_SERVICE) as? WifiManager
      if (wifiManager != null) {
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          WifiManager.WIFI_MODE_FULL_LOW_LATENCY
        } else {
          WifiManager.WIFI_MODE_FULL_HIGH_PERF
        }
        wifiLock = wifiManager.createWifiLock(mode, LOCK_TAG).apply {
          setReferenceCounted(false)
          acquire()
        }
      }
    }
  }

  private fun releaseLocks() {
    wakeLock?.let { lock ->
      if (lock.isHeld) lock.release()
    }
    wakeLock = null

    wifiLock?.let { lock ->
      if (lock.isHeld) lock.release()
    }
    wifiLock = null
  }

  @Suppress("DEPRECATION")
  private fun requestAudioFocus() {
    if (audioRequested) return
    val manager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    audioManager = manager
    audioRequested = true

    val listener = AudioManager.OnAudioFocusChangeListener { }

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val attributes = AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
          .setAudioAttributes(attributes)
          .setAcceptsDelayedFocusGain(false)
          .setOnAudioFocusChangeListener(listener)
          .build()
        focusRequest = request
        manager.requestAudioFocus(request)
      } else {
        manager.requestAudioFocus(
          listener,
          AudioManager.STREAM_VOICE_CALL,
          AudioManager.AUDIOFOCUS_GAIN
        )
      }

      // WebRTC выставит режим сам, но сделать это заранее полезно: звук
      // сразу уходит в разговорный тракт, а не в медиа-канал.
      manager.mode = AudioManager.MODE_IN_COMMUNICATION
      manager.isSpeakerphoneOn = false
    } catch (e: Exception) {
      Log.w(TAG, "не удалось запросить audio focus", e)
    }
  }

  @Suppress("DEPRECATION")
  private fun releaseAudioFocus() {
    val manager = audioManager
    audioManager = null
    audioRequested = false
    if (manager == null) return

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        focusRequest?.let { manager.abandonAudioFocusRequest(it) }
      } else {
        manager.abandonAudioFocus(null)
      }
      if (manager.mode == AudioManager.MODE_IN_COMMUNICATION) {
        manager.mode = AudioManager.MODE_NORMAL
      }
    } catch (e: Exception) {
      Log.w(TAG, "не удалось отпустить audio focus", e)
    }
    focusRequest = null
  }
}
