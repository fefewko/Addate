package __PACKAGE__

import android.content.Intent
import android.os.Build
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * JS-мост к CallForegroundService.
 *
 * start() вызывается только когда приложение на переднем плане (пользователь
 * начал или принял звонок). Это важно для Android 14+: запускать
 * foreground service с типом microphone из фона нельзя.
 */
class CallForegroundModule(
  private val reactContext: ReactApplicationContext
) : ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "CallForeground"

  @ReactMethod
  fun start(promise: Promise) {
    try {
      val intent = Intent(reactContext, CallForegroundService::class.java).apply {
        action = CallForegroundService.ACTION_START
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        reactContext.startForegroundService(intent)
      } else {
        reactContext.startService(intent)
      }
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("E_CALL_FOREGROUND", e.message, e)
    }
  }

  @ReactMethod
  fun stop(promise: Promise) {
    try {
      val intent = Intent(reactContext, CallForegroundService::class.java)
      reactContext.stopService(intent)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("E_CALL_FOREGROUND", e.message, e)
    }
  }
}
