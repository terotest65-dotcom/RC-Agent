package com.acme.rc.device

import android.app.admin.DevicePolicyManager
import android.content.Context
import android.provider.Settings

/** The credential type the keyguard is currently showing. */
enum class LockType {
    PIN,
    PATTERN,
    PASSWORD,
    UNKNOWN;

    companion object {
        fun fromName(value: String?): LockType =
            values().firstOrNull { it.name == value } ?: UNKNOWN
    }
}

/**
 * Caches the last lock type seen on the keyguard. Android has no public API for
 * the credential type, so the accessibility service infers it while the bouncer
 * is visible and the enrollment screen reads the cached value.
 */
object LockTypeStore {
    private const val PREFS = "rc_lock_type"
    private const val KEY = "type"

    fun get(context: Context): LockType =
        LockType.fromName(prefs(context).getString(KEY, null))

    fun set(context: Context, type: LockType) {
        if (type == LockType.UNKNOWN) return
        prefs(context).edit().putString(KEY, type.name).apply()
    }

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}

data class LockTypeDetection(
    val type: LockType,
    /**
     * Short, non-sensitive source label for the UI: lock_screen, settings,
     * device_policy, or none.
     */
    val source: String
)

/**
 * Best-effort lock type detection for the enrollment screen.
 *
 * Android has no public API for the active unlock credential type. The
 * accessibility service's cached type is authoritative because it observes the
 * real bouncer. Settings.Secure and DevicePolicyManager are fallbacks for
 * devices where the bouncer has not yet been observed; both can return
 * UNKNOWN or reflect policy rather than the user's chosen credential.
 */
object LockTypeDetector {
    const val SOURCE_LOCK_SCREEN = "lock_screen"
    const val SOURCE_SETTINGS = "settings"
    const val SOURCE_DEVICE_POLICY = "device_policy"
    const val SOURCE_NONE = "none"

    fun detect(context: Context): LockType = detectDetailed(context).type

    fun detectDetailed(context: Context): LockTypeDetection {
        val cached = LockTypeStore.get(context)
        if (cached != LockType.UNKNOWN) {
            return LockTypeDetection(cached, SOURCE_LOCK_SCREEN)
        }

        val fromSetting = fromSecureSetting(context)
        if (fromSetting != LockType.UNKNOWN) {
            return LockTypeDetection(fromSetting, SOURCE_SETTINGS)
        }

        val fromPolicy = fromDevicePolicy(context)
        if (fromPolicy != LockType.UNKNOWN) {
            return LockTypeDetection(fromPolicy, SOURCE_DEVICE_POLICY)
        }

        return LockTypeDetection(LockType.UNKNOWN, SOURCE_NONE)
    }

    private fun fromSecureSetting(context: Context): LockType {
        val resolver = context.contentResolver
        // Modern Android usually stores this in the lock_settings provider,
        // not Settings.Secure, but some OEM builds mirror it here.
        val primary = readIntSetting(resolver, "lockscreen.password_type")
        if (primary >= 0) {
            val type = qualityToType(primary)
            if (type != LockType.UNKNOWN) return type
        }
        val alternate = readIntSetting(resolver, "lockscreen.password_type_alternate")
        return qualityToType(alternate)
    }

    private fun readIntSetting(
        resolver: android.content.ContentResolver,
        key: String
    ): Int {
        return try {
            val raw = Settings.Secure.getString(resolver, key)
            raw?.trim()?.toLongOrNull()?.toInt() ?: -1
        } catch (_: Throwable) {
            -1
        }
    }

    private fun fromDevicePolicy(context: Context): LockType {
        val dpm = context.getSystemService(DevicePolicyManager::class.java) ?: return LockType.UNKNOWN
        val candidates = mutableListOf<Int>()
        try {
            candidates += dpm.getPasswordQuality(null)
        } catch (_: Throwable) {
            // Policy service can be unavailable during boot.
        }
        try {
            dpm.activeAdmins?.forEach { admin ->
                try {
                    candidates += dpm.getPasswordQuality(admin)
                } catch (_: Throwable) {
                    // Ignore stale admin entries.
                }
            }
        } catch (_: Throwable) {
            // activeAdmins requires a permission on some builds.
        }
        // Prefer the strongest policy quality among the candidates.
        val qualities = candidates
            .map { qualityToType(it) }
            .filter { it != LockType.UNKNOWN }
        return when {
            !qualities.contains(LockType.PASSWORD) &&
                !qualities.contains(LockType.PIN) &&
                qualities.contains(LockType.PATTERN) -> LockType.PATTERN
            qualities.contains(LockType.PASSWORD) -> LockType.PASSWORD
            qualities.contains(LockType.PIN) -> LockType.PIN
            else -> LockType.UNKNOWN
        }
    }

    private fun qualityToType(quality: Int): LockType = when (quality) {
        DevicePolicyManager.PASSWORD_QUALITY_SOMETHING -> LockType.PATTERN
        DevicePolicyManager.PASSWORD_QUALITY_NUMERIC,
        DevicePolicyManager.PASSWORD_QUALITY_NUMERIC_COMPLEX -> LockType.PIN
        DevicePolicyManager.PASSWORD_QUALITY_ALPHABETIC,
        DevicePolicyManager.PASSWORD_QUALITY_ALPHANUMERIC,
        DevicePolicyManager.PASSWORD_QUALITY_COMPLEX -> LockType.PASSWORD
        else -> LockType.UNKNOWN
    }
}
