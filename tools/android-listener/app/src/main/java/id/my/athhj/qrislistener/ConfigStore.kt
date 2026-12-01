package id.my.athhj.qrislistener

import android.content.Context

class ConfigStore(context: Context) {
    private val prefs = context.getSharedPreferences("athhj_qris_cfg", Context.MODE_PRIVATE)

    var baseUrl: String
        get() = prefs.getString("base_url", "https://athhj.my.id")?.trim()?.trimEnd('/') ?: "https://athhj.my.id"
        set(value) = prefs.edit().putString("base_url", value.trim().trimEnd('/')).apply()

    var webhookSecret: String
        get() = prefs.getString("webhook_secret", "")?.trim() ?: ""
        set(value) = prefs.edit().putString("webhook_secret", value.trim()).apply()

    var deviceId: String
        get() = prefs.getString("device_id", "android-01")?.trim()?.ifEmpty { "android-01" } ?: "android-01"
        set(value) = prefs.edit().putString("device_id", value.trim().ifEmpty { "android-01" }).apply()

    var allowedPackagesCsv: String
        get() = prefs.getString("allowed_packages", DEFAULT_PACKAGES)?.trim()?.ifEmpty { DEFAULT_PACKAGES } ?: DEFAULT_PACKAGES
        set(value) = prefs.edit().putString("allowed_packages", value.trim().ifEmpty { DEFAULT_PACKAGES }).apply()

    var serviceEnabled: Boolean
        get() = prefs.getBoolean("service_enabled", true)
        set(value) = prefs.edit().putBoolean("service_enabled", value).apply()

    fun allowedPackages(): Set<String> =
        allowedPackagesCsv.split(',').map { it.trim() }.filter { it.isNotEmpty() }.toSet()

    fun notifyUrl(): String = "$baseUrl/api/payment/notify"
    fun heartbeatUrl(): String = "$baseUrl/api/payment/heartbeat"

    companion object {
        const val DEFAULT_PACKAGES = "id.dana,com.gojek.gopaymerchant,com.gojek.gobiz"
    }
}
