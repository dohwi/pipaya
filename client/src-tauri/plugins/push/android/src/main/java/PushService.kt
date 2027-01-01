package pipaya.push

import android.app.NotificationManager
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/** FCM's notification payload is displayed by Android while the process is stopped.
 * Refreshing getToken() on resume registers token rotations with the server. */
class PushService : FirebaseMessagingService() {
    override fun onCreate() {
        super.onCreate()
        PushPlugin.createChannel(this) // the channel must exist before the first push, which can arrive with the app never opened
    }
    override fun onNewToken(token: String) {
        getSharedPreferences("pipaya-push", MODE_PRIVATE).edit().putString("token", token).apply()
    }
    /**
     * A data-only clear may arrive after a new notification has replaced the old one under the same tag.
     * FCM sets Notification.when from the server's eventTimestamp. Legacy senders omit the cutoff.
     */
    override fun onMessageReceived(message: RemoteMessage) {
        if (message.data["type"] != "clear") return
        val sessionId = message.data["sessionId"]
        if (sessionId.isNullOrEmpty()) return
        val cutoff = message.data["through"]
        if (cutoff != null) {
            val through = cutoff.toLongOrNull() ?: return
            val manager = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
            val current = manager.activeNotifications.firstOrNull { it.id == 0 && it.tag == sessionId } ?: return
            if (current.notification.`when` > through) return
        }
        PushPlugin.clearSession(this, sessionId)
    }
}
