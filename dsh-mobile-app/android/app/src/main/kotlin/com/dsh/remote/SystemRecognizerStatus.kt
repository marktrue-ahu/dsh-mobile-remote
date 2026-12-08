package com.dsh.remote

/**
 * GitLab #193：系统识别预检（纯逻辑，不依赖 Android 运行时，可 JVM 单测）。
 *
 * 背景：`SpeechRecognizer.isRecognitionAvailable()` 只看系统里**存在**识别服务，
 * 不看 `Settings.Secure "voice_recognition_service"` 指向谁。实机（Android 16 / sdkInt 36）
 * 上该设置被指向 TTS 包 `com.google.android.tts`，`isRecognitionAvailable()` 仍返回 true，
 * 真正调用时才抛 `ERROR_INSUFFICIENT_PERMISSIONS(9)`，用户看起来像「权限问题」。
 *
 * 这里把「设置包 + 已注册的 `RecognitionService` 列表 + App 麦克风权限」收敛成一个
 * 四态稳定码（与 App/宿主无关，仅 App 本地使用）：
 *
 * | 稳定码 | 判定 |
 * |---|---|
 * | `recognizer-ok` | 设置里的包 ∈ 注册列表 |
 * | `recognizer-misconfigured` | 设置包非空但**不在**注册列表（TTS 包天然不注册识别服务，**不硬编码包名**） |
 * | `recognizer-unset` | 设置为空但列表非空 → 沿用现有回退（取第一个），不算异常，仅标记未配置 |
 * | `no-recognizer` | 注册列表为空（设备确实没有识别服务） |
 *
 * 计算时机由调用方决定：进程内缓存一次（App 启动）+ 用户手动重查；本对象无状态。
 * 返回值只含包名与布尔，绝不含组件名、路径、用户数据或音频。
 */
internal object SystemRecognizerStatus {
    const val OK = "recognizer-ok"
    const val MISCONFIGURED = "recognizer-misconfigured"
    const val UNSET = "recognizer-unset"
    const val NO_RECOGNIZER = "no-recognizer"

    /**
     * 一次预检的完整快照（白名单字段）。
     *
     * [registered] 是**原始事实**：设置包非空且已注册才为 true（`unset`/`no-recognizer` 均为 false，
     * 不给「回退到第一个」涂成已注册）。[usable] 才是「系统识别能否真的用」：
     * `ok`/`unset` 可用，`misconfigured`/`no-recognizer` 不可用。
     */
    data class Result(
        val status: String,
        val registered: Boolean,
        val servicePackage: String,
        val usable: Boolean,
        val microphoneGranted: Boolean,
    )

    /**
     * 判定四态。
     *
     * @param settingPackage `Settings.Secure "voice_recognition_service"` 的原始值
     *   （可能是 `package/component`，也允许带空白）。
     * @param registeredPackages `queryIntentServices(RecognitionService.SERVICE_INTERFACE)` 的包名列表。
     * @param microphoneGranted App 自身是否已授予 `RECORD_AUDIO`（不影响四态判定，
     *   只随快照带给归因/诊断；**不进入缓存**）。
     */
    fun evaluate(
        settingPackage: String,
        registeredPackages: List<String>,
        microphoneGranted: Boolean,
    ): Result {
        val setting = normalizePackage(settingPackage)
        val registered = registeredPackages
            .map(::normalizePackage)
            .filter { it.isNotEmpty() }
            .distinct()
        if (registered.isEmpty()) {
            // 设备确实没有识别服务：无论设置写了什么都用不了，也不谎报「指向了错误的包」。
            return Result(
                status = NO_RECOGNIZER,
                registered = false,
                servicePackage = setting,
                usable = false,
                microphoneGranted = microphoneGranted,
            )
        }
        if (setting.isEmpty()) {
            // 无该 setting 的旧系统/未配置：沿用现有回退（第一个注册服务），不算异常。
            return Result(
                status = UNSET,
                registered = false,
                servicePackage = registered.first(),
                usable = true,
                microphoneGranted = microphoneGranted,
            )
        }
        if (registered.contains(setting)) {
            return Result(
                status = OK,
                registered = true,
                servicePackage = setting,
                usable = true,
                microphoneGranted = microphoneGranted,
            )
        }
        // 设置指向了非识别包（典型：TTS 引擎）：不硬编码包名，只按「是否注册」判定。
        return Result(
            status = MISCONFIGURED,
            registered = false,
            servicePackage = setting,
            usable = false,
            microphoneGranted = microphoneGranted,
        )
    }

    /** `package/component` → `package`；去首尾空白；空串保持空串（不猜）。 */
    fun normalizePackage(raw: String): String = raw.substringBefore('/').trim()

    /** 稳定码是否对应「可用的识别服务」（`recognizerServiceAvailable` 的新语义）。 */
    fun isUsable(status: String): Boolean = status == OK || status == UNSET
}
