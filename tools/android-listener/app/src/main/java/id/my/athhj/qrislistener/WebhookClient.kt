package id.my.athhj.qrislistener

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

object EventLog {
    private val items = CopyOnWriteArrayList<String>()
    private val fmt = SimpleDateFormat("HH:mm:ss", Locale.US)

    fun add(msg: String) {
        val line = "[${fmt.format(Date())}] $msg"
        items.add(0, line)
        while (items.size > 40) items.removeAt(items.size - 1)
    }

    fun dump(): String = if (items.isEmpty()) "(Belum ada log)" else items.joinToString("\n")
}

class WebhookClient(private val context: Context) {
    private val cfg = ConfigStore(context)
    private val queueFile = File(context.filesDir, "queue.json")
    private val executor = Executors.newSingleThreadExecutor()

    fun sendNotificationAsync(packageName: String, title: String, text: String, postedAt: Long, notifId: String) {
        val payload = JSONObject().apply {
            put("source", "android-apk")
            put("package_name", packageName)
            put("title", title)
            put("text", text)
            put("posted_at", postedAt)
            put("notif_id", notifId)
        }.toString()

        executor.execute {
            val res = postSigned(cfg.notifyUrl(), payload)
            if (res.first) {
                EventLog.add("Notif terkirim: $text (${res.second})")
            } else {
                EventLog.add("Gagal kirim (${res.second}), masuk antrean")
                enqueue(cfg.notifyUrl(), payload)
            }
        }
    }

    fun sendHeartbeatAsync(batteryPct: Int?, onResult: ((Boolean, String) -> Unit)? = null) {
        val payload = JSONObject().apply {
            put("source", "android-apk")
            if (batteryPct != null) put("battery_pct", batteryPct)
            put("app_version", "apk-1.0.0")
        }.toString()

        executor.execute {
            val res = postSigned(cfg.heartbeatUrl(), payload)
            EventLog.add(if (res.first) "Heartbeat OK (${batteryPct ?: "-"}%)" else "Heartbeat gagal: ${res.second}")
            onResult?.invoke(res.first, res.second)
        }
    }

    fun flushQueueAsync() {
        executor.execute {
            val list = loadQueue()
            if (list.length() == 0) return@execute
            val remaining = JSONArray()
            val cutoff = System.currentTimeMillis() - 6L * 3600L * 1000L
            for (i in 0 until list.length()) {
                val obj = list.optJSONObject(i) ?: continue
                if (obj.optLong("queued_at", 0L) < cutoff) continue
                val url = obj.optString("url", cfg.notifyUrl())
                val body = obj.optString("body", "")
                if (body.isEmpty()) continue
                val res = postSigned(url, body)
                if (res.first) {
                    EventLog.add("Retry antrean sukses")
                } else {
                    remaining.put(obj)
                }
            }
            saveQueue(remaining)
        }
    }

    private fun postSigned(urlStr: String, rawBody: String): Pair<Boolean, String> {
        val secret = cfg.webhookSecret
        if (secret.isEmpty()) return Pair(false, "Webhook secret belum diisi")
        var lastErr = "network_error"
        for (attempt in 1..2) {
            val res = postSignedOnce(urlStr, secret, rawBody)
            if (res.first) return res
            lastErr = res.second
            if (attempt == 1) {
                try {
                    Thread.sleep(800L)
                } catch (_: InterruptedException) {
                    break
                }
            }
        }
        return Pair(false, lastErr)
    }

    private fun postSignedOnce(urlStr: String, secret: String, rawBody: String): Pair<Boolean, String> {
        var conn: HttpURLConnection? = null
        return try {
            val ts = System.currentTimeMillis().toString()
            val nonce = UUID.randomUUID().toString().replace("-", "")
            val sig = HmacSigner.sign(secret, cfg.deviceId, ts, nonce, rawBody)

            conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 15000
                readTimeout = 25000
                doOutput = true
                useCaches = false
                setRequestProperty("Connection", "close")
                setRequestProperty("User-Agent", "AthhjQrisListener/1.1")
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setRequestProperty("X-Device-Id", cfg.deviceId)
                setRequestProperty("X-Timestamp", ts)
                setRequestProperty("X-Nonce", nonce)
                setRequestProperty("X-Signature", sig)
            }
            conn.outputStream.use { it.write(rawBody.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val resp = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: "HTTP $code"
            Pair(code in 200..299, resp)
        } catch (e: Exception) {
            Pair(false, e.message ?: "network_error")
        } finally {
            try {
                conn?.disconnect()
            } catch (_: Throwable) {
            }
        }
    }

    @Synchronized
    private fun enqueue(url: String, body: String) {
        val arr = loadQueue()
        arr.put(JSONObject().apply {
            put("url", url)
            put("body", body)
            put("queued_at", System.currentTimeMillis())
        })
        saveQueue(arr)
    }

    @Synchronized
    private fun loadQueue(): JSONArray {
        return try {
            if (!queueFile.exists()) JSONArray()
            else JSONArray(queueFile.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            JSONArray()
        }
    }

    @Synchronized
    private fun saveQueue(arr: JSONArray) {
        try {
            queueFile.writeText(arr.toString(), Charsets.UTF_8)
        } catch (_: Exception) {
        }
    }
}
