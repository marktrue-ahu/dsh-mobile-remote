package com.dsh.remote

/**
 * GitLab #190：系统识别失败的稳定投影（纯逻辑，不依赖 Android 运行时，可 JVM 单测）。
 *
 * 背景：3.3.2-alpha.1 实机验收时系统识别失败只显示「识别失败」，无法定位原因。
 * 这里把 `SpeechRecognizer.onError` 的 numeric code 保留下来，并给出：
 * - 稳定短码（沿用契约 §3.5 的 permission/audio/busy/no-match/network/system）；
 * - Android 常量名（仅用于日志与复制文本，便于用户/维护者搜索）；
 * - 一行字段摘要（**只含字段值**：绝不含音频、转写文本、路径、用户名或凭据）。
 *
 * 数值与 `android.speech.SpeechRecognizer` 的公开常量一致；此处用字面量是为了让
 * 纯 JVM 单测不依赖 android.jar 运行时。未知值一律回退到 "system"/"ERROR_CODE_n"。
 */
internal object SystemRecognitionError {
    const val MAX_SERVICE_CHARS = 128
    const val MAX_LOCALE_CHARS = 35
    const val MAX_REASON_CHARS = 24

    /** numeric code → 契约稳定短码（与旧 `systemErrorCode()` 完全一致）。 */
    fun reasonFor(error: Int): String = when (error) {
        9 -> "permission" // ERROR_INSUFFICIENT_PERMISSIONS
        6, 7 -> "no-match" // ERROR_SPEECH_TIMEOUT / ERROR_NO_MATCH
        1, 2, 4, 11 -> "network" // NETWORK_TIMEOUT / NETWORK / SERVER / SERVER_DISCONNECTED
        8, 10 -> "busy" // RECOGNIZER_BUSY / TOO_MANY_REQUESTS
        3, 5 -> "audio" // AUDIO / CLIENT
        else -> "system"
    }

    /** numeric code → Android 常量名（未知值给 `ERROR_CODE_<n>`，不猜语义）。 */
    fun constantNameFor(error: Int): String = when (error) {
        1 -> "ERROR_NETWORK_TIMEOUT"
        2 -> "ERROR_NETWORK"
        3 -> "ERROR_AUDIO"
        4 -> "ERROR_SERVER"
        5 -> "ERROR_CLIENT"
        6 -> "ERROR_SPEECH_TIMEOUT"
        7 -> "ERROR_NO_MATCH"
        8 -> "ERROR_RECOGNIZER_BUSY"
        9 -> "ERROR_INSUFFICIENT_PERMISSIONS"
        10 -> "ERROR_TOO_MANY_REQUESTS"
        11 -> "ERROR_SERVER_DISCONNECTED"
        12 -> "ERROR_LANGUAGE_NOT_SUPPORTED"
        13 -> "ERROR_LANGUAGE_UNAVAILABLE"
        14 -> "ERROR_CANNOT_CHECK_SUPPORT"
        else -> "ERROR_CODE_$error"
    }

    /**
     * 稳定诊断行（`Log.w("VoiceBridge", ...)` 与事件摘要共用）。
     *
     * 所有自由字段先经 [safe] 去掉空白/控制字符并截断，避免日志注入与超长行；
     * 字段集合固定，不包含音频、转写文本、路径、用户名、token。
     */
    fun diagnosticLine(
        reason: String,
        code: Int?,
        recognitionAvailable: Boolean,
        service: String,
        languageTag: String,
        deviceLocale: String,
        sdkInt: Int,
    ): String {
        val codeText = code?.toString() ?: "null"
        val name = code?.let(::constantNameFor) ?: "null"
        return "system-recognition error" +
            " reason=${safe(reason, MAX_REASON_CHARS)}" +
            " code=$codeText" +
            " name=$name" +
            " recognitionAvailable=$recognitionAvailable" +
            " service=${safe(service, MAX_SERVICE_CHARS)}" +
            " language=${safe(languageTag, MAX_LOCALE_CHARS)}" +
            " locale=${safe(deviceLocale, MAX_LOCALE_CHARS)}" +
            " sdk=$sdkInt"
    }

    /** 白名单化的单行字段：空白/控制字符 → `_`，超长截断。 */
    fun safe(value: String, max: Int): String {
        val cleaned = buildString {
            for (ch in value) {
                append(if (ch.isWhitespace() || ch.isISOControl()) '_' else ch)
            }
        }
        return if (cleaned.length <= max) cleaned else cleaned.substring(0, max)
    }
}
