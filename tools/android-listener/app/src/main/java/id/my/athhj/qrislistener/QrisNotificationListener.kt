package id.my.athhj.qrislistener

import android.app.Notification
import android.content.ComponentName
import android.os.Build
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

class QrisNotificationListener : NotificationListenerService() {
    private lateinit var cfg: ConfigStore
    private lateinit var client: WebhookClient

    override fun onCreate() {
        super.onCreate()
        cfg = ConfigStore(applicationContext)
        client = WebhookClient(applicationContext)
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        if (cfg.serviceEnabled && cfg.webhookSecret.isNotEmpty()) {
            GatewayForegroundService.start(applicationContext)
        }
    }

    override fun onListenerDisconnected() {
        super.onListenerDisconnected()
        if (cfg.serviceEnabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                requestRebind(ComponentName(this, QrisNotificationListener::class.java))
            } catch (_: Throwable) {
            }
        }
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        try {
            if (sbn == null) return
            if (!cfg.serviceEnabled) return
            val pkg = sbn.packageName ?: return
            // Whitelist keras & read-only: tidak pernah memodifikasi/menghapus notifikasi lain.
            if (!cfg.allowedPackages().contains(pkg)) return

            val notif = sbn.notification ?: return
            if ((notif.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return
            if ((notif.flags and Notification.FLAG_ONGOING_EVENT) != 0) return

            val extras = notif.extras ?: return
            val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
            val text = (extras.getCharSequence(Notification.EXTRA_BIG_TEXT)
                ?: extras.getCharSequence(Notification.EXTRA_TEXT))?.toString()?.trim().orEmpty()
            if (title.isEmpty() && text.isEmpty()) return

            if ((pkg == "com.gojek.gopaymerchant" || pkg == "com.gojek.gobiz") &&
                !title.contains("Pembayaran QRIS", ignoreCase = true)
            ) {
                EventLog.add("Diabaikan [$pkg]: $title")
                return
            }

            EventLog.add("Terbaca QRIS: $text")
            val notifId = "${sbn.key}:${sbn.postTime}"
            client.sendNotificationAsync(pkg, title, text, sbn.postTime, notifId)
        } catch (_: Throwable) {
            // Jangan biarkan exception di listener mengganggu sistem notifikasi Android.
        }
    }
}
