package pipaya.push

import android.annotation.TargetApi
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Handler
import android.os.Looper
import java.io.File

/** Only the system installer gets the explicit, mutable result PendingIntent. */
class UpdateReceiver : BroadcastReceiver() {
    companion object {
        private val main = Handler(Looper.getMainLooper())
        private val callbacks = mutableMapOf<Int, (Boolean) -> Unit>() // main thread only

        /** Stage on a worker. A setup failure before commit can still use the old APK viewer. */
        @TargetApi(31)
        fun install(context: Context, file: File, fallback: () -> Unit, complete: (Boolean) -> Unit) {
            val installer = context.packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                setAppPackageName(context.packageName)
                setSize(file.length())
                setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            }
            var id = -1
            try {
                id = installer.createSession(params)
                installer.openSession(id).use { session ->
                    session.openWrite("base.apk", 0, file.length()).use { output ->
                        file.inputStream().use { it.copyTo(output) }
                        session.fsync(output)
                    }
                    val result = PendingIntent.getBroadcast(context, id,
                        Intent(context, UpdateReceiver::class.java), PendingIntent.FLAG_MUTABLE)
                    main.post {
                        callbacks[id] = complete
                        // Don't leave the update button locked indefinitely on a missing OEM callback.
                        main.postDelayed({ callbacks.remove(id)?.invoke(false) }, 5 * 60_000L)
                    }
                    session.commit(result.intentSender)
                }
            } catch (e: Exception) {
                if (id >= 0) runCatching { installer.abandonSession(id) }
                main.post { callbacks.remove(id); fallback() }
            }
        }
    }

    @Suppress("DEPRECATION")
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
        val complete = callbacks[id] ?: return
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val prompt = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                if (prompt != null && runCatching {
                    context.startActivity(prompt.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }.isSuccess) return
                runCatching { context.packageManager.packageInstaller.abandonSession(id) }
                callbacks.remove(id)
                complete(false)
            }
            else -> {
                callbacks.remove(id)
                val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
                complete(status == PackageInstaller.STATUS_SUCCESS || status == PackageInstaller.STATUS_FAILURE_ABORTED)
            }
        }
    }
}
