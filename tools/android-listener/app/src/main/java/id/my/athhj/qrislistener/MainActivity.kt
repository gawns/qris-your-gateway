package id.my.athhj.qrislistener

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.text.InputType
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast

class MainActivity : Activity() {
    private lateinit var cfg: ConfigStore
    private lateinit var client: WebhookClient
    private lateinit var statusText: TextView
    private lateinit var logText: TextView
    private lateinit var baseUrlInput: EditText
    private lateinit var deviceIdInput: EditText
    private lateinit var secretInput: EditText
    private lateinit var pkgsInput: EditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        cfg = ConfigStore(this)
        client = WebhookClient(this)

        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 100)
        }

        val pad = (16 * resources.displayMetrics.density).toInt()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }

        fun addLabel(text: String) {
            root.addView(TextView(this).apply {
                this.text = text
                textSize = 13f
                setPadding(0, pad / 2, 0, 4)
            })
        }

        root.addView(TextView(this).apply {
            text = "Athhj QRIS Listener (Private)"
            textSize = 20f
        })
        statusText = TextView(this).apply {
            textSize = 13f
            setPadding(0, 8, 0, pad / 2)
        }
        root.addView(statusText)

        addLabel("Base URL Worker")
        baseUrlInput = EditText(this).apply { setText(cfg.baseUrl) }
        root.addView(baseUrlInput)

        addLabel("Device ID")
        deviceIdInput = EditText(this).apply { setText(cfg.deviceId) }
        root.addView(deviceIdInput)

        addLabel("PAYMENT_WEBHOOK_SECRET")
        secretInput = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setText(cfg.webhookSecret)
        }
        root.addView(secretInput)

        addLabel("Package Whitelist (pisah koma)")
        pkgsInput = EditText(this).apply { setText(cfg.allowedPackagesCsv) }
        root.addView(pkgsInput)

        root.addView(Button(this).apply {
            text = "Simpan Konfigurasi & Mulai Service"
            setOnClickListener {
                cfg.baseUrl = baseUrlInput.text.toString()
                cfg.deviceId = deviceIdInput.text.toString()
                cfg.webhookSecret = secretInput.text.toString()
                cfg.allowedPackagesCsv = pkgsInput.text.toString()
                cfg.serviceEnabled = true
                GatewayForegroundService.start(this@MainActivity)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    try {
                        NotificationListenerService.requestRebind(
                            ComponentName(this@MainActivity, QrisNotificationListener::class.java)
                        )
                    } catch (_: Throwable) {
                    }
                }
                EventLog.add("QRIS Listener diaktifkan")
                refreshStatus()
                Toast.makeText(this@MainActivity, "Tersimpan & Service aktif", Toast.LENGTH_SHORT).show()
            }
        })

        root.addView(Button(this).apply {
            text = "Matikan QRIS Listener"
            setTextColor(Color.parseColor("#B91C1C"))
            setOnClickListener {
                cfg.serviceEnabled = false
                GatewayForegroundService.stop(this@MainActivity)
                EventLog.add("QRIS Listener dimatikan")
                refreshStatus()
                Toast.makeText(this@MainActivity, "QRIS Listener dimatikan", Toast.LENGTH_SHORT).show()
            }
        })

        root.addView(Button(this).apply {
            text = "Buka Pengaturan Notification Access"
            setOnClickListener {
                startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
            }
        })

        root.addView(Button(this).apply {
            text = "Matikan Penghemat Baterai"
            setOnClickListener {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                        data = Uri.parse("package:$packageName")
                    }
                    startActivity(intent)
                }
            }
        })

        root.addView(Button(this).apply {
            text = "Tes Koneksi (Heartbeat)"
            setOnClickListener {
                val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
                val pct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY).takeIf { it in 0..100 }
                client.sendHeartbeatAsync(pct) { ok, msg ->
                    runOnUiThread {
                        refreshStatus()
                        Toast.makeText(
                            this@MainActivity,
                            if (ok) "Koneksi OK!" else "Gagal: $msg",
                            Toast.LENGTH_LONG
                        ).show()
                    }
                }
            }
        })

        addLabel("Log Aktivitas Terbaru")
        logText = TextView(this).apply { textSize = 12f }
        root.addView(logText)

        setContentView(ScrollView(this).apply { addView(root) })
        if (cfg.serviceEnabled && cfg.webhookSecret.isNotEmpty()) {
            GatewayForegroundService.start(this)
        }
        refreshStatus()
    }

    override fun onResume() {
        super.onResume()
        refreshStatus()
    }

    private fun isNotifAccessGranted(): Boolean {
        val cn = ComponentName(this, QrisNotificationListener::class.java).flattenToString()
        val flat = Settings.Secure.getString(contentResolver, "enabled_notification_listeners") ?: ""
        return flat.split(':').any { it.equals(cn, ignoreCase = true) }
    }

    private fun isBatteryIgnored(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        return pm.isIgnoringBatteryOptimizations(packageName)
    }

    private fun refreshStatus() {
        val svcOk = if (cfg.serviceEnabled) "AKTIF (Background)" else "MATI"
        val notifOk = if (isNotifAccessGranted()) "AKTIF" else "BELUM AKTIF"
        val batOk = if (isBatteryIgnored()) "Bebas" else "Terbatas"
        statusText.text = "Service: $svcOk\nNotification Access: $notifOk | Baterai: $batOk"
        logText.text = EventLog.dump()
    }
}
