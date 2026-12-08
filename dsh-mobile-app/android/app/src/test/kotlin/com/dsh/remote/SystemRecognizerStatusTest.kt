package com.dsh.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * GitLab #193：系统识别四态预检的纯函数单测（不依赖 Android 运行时）。
 *
 * 覆盖：正常（设置包已注册）/ TTS 指向（设置包未注册）/ 无 setting 回退 / 列表空 /
 * `package/component` 规范化 / 重复与空白包名 / `registered` 原始事实 / 麦克风权限不进判定。
 *
 * 「设置指向未注册包」只能在单测覆盖：真机 adb 无 `WRITE_SECURE_SETTINGS`，改不了该 setting。
 */
class SystemRecognizerStatusTest {
    private val googleSearch = "com.google.android.googlequicksearchbox"
    private val tts = "com.google.android.tts"

    @Test
    fun misconfiguredWhenSettingPointsAtTtsPackage() {
        val result = SystemRecognizerStatus.evaluate(
            settingPackage = tts,
            registeredPackages = listOf(googleSearch),
            microphoneGranted = true,
        )
        assertEquals(SystemRecognizerStatus.MISCONFIGURED, result.status)
        assertEquals("recognizer-misconfigured", result.status)
        assertEquals(tts, result.servicePackage)
        assertFalse(result.registered)
        assertFalse(result.usable)
    }

    @Test
    fun okWhenSettingPackageIsRegistered() {
        val result = SystemRecognizerStatus.evaluate(
            settingPackage = googleSearch,
            registeredPackages = listOf(googleSearch, tts),
            microphoneGranted = true,
        )
        assertEquals("recognizer-ok", result.status)
        assertTrue(result.registered)
        assertTrue(result.usable)
        assertEquals(googleSearch, result.servicePackage)
    }

    @Test
    fun unsetFallsBackToFirstRegisteredService() {
        val result = SystemRecognizerStatus.evaluate(
            settingPackage = "",
            registeredPackages = listOf(googleSearch, "com.example.other"),
            microphoneGranted = false,
        )
        assertEquals("recognizer-unset", result.status)
        // 回退不算异常：未配置但可用，也不是「已注册」。
        assertTrue(result.usable)
        assertFalse(result.registered)
        assertEquals(googleSearch, result.servicePackage)
    }

    @Test
    fun noRecognizerWhenRegisteredListEmpty() {
        val result = SystemRecognizerStatus.evaluate(
            settingPackage = tts,
            registeredPackages = emptyList(),
            microphoneGranted = true,
        )
        assertEquals("no-recognizer", result.status)
        assertFalse(result.registered)
        assertFalse(result.usable)
        // 设置里的包照实回显（诊断用），但状态是「设备没有识别服务」而不是「配置错」。
        assertEquals(tts, result.servicePackage)
    }

    @Test
    fun noRecognizerAlsoWhenBothEmpty() {
        val result = SystemRecognizerStatus.evaluate(
            settingPackage = "",
            registeredPackages = emptyList(),
            microphoneGranted = false,
        )
        assertEquals("no-recognizer", result.status)
        assertEquals("", result.servicePackage)
        assertFalse(result.usable)
    }

    @Test
    fun normalizesComponentAndWhitespaceWithoutChangingSemantics() {
        val result = SystemRecognizerStatus.evaluate(
            settingPackage = "  $googleSearch/com.google.android.speech.RecognitionService  ",
            registeredPackages = listOf(" $googleSearch\n", googleSearch),
            microphoneGranted = true,
        )
        assertEquals("recognizer-ok", result.status)
        assertEquals(googleSearch, result.servicePackage)
        assertEquals("pkg", SystemRecognizerStatus.normalizePackage("pkg/cls"))
        assertEquals("", SystemRecognizerStatus.normalizePackage("   "))
    }

    @Test
    fun blankAndDuplicateRegisteredPackagesDoNotFakeAvailability() {
        val result = SystemRecognizerStatus.evaluate(
            settingPackage = tts,
            registeredPackages = listOf("", "  ", tts, tts),
            microphoneGranted = true,
        )
        // 空串不会被当成「有识别服务」；列表非空只说明有包名，不代表设置指向的包可用。
        assertEquals("no-recognizer", SystemRecognizerStatus.evaluate(
            settingPackage = tts,
            registeredPackages = listOf("", "  "),
            microphoneGranted = true,
        ).status)
        // 重复项不影响判定；设置指向的 tts 一旦真的注册，就是 ok（不硬编码包名）。
        assertEquals("recognizer-ok", result.status)
        assertTrue(result.registered)
    }

    @Test
    fun microphonePermissionDoesNotChangeTheStatus() {
        val granted = SystemRecognizerStatus.evaluate(tts, listOf(googleSearch), true)
        val denied = SystemRecognizerStatus.evaluate(tts, listOf(googleSearch), false)
        assertEquals(granted.status, denied.status)
        assertEquals(granted.registered, denied.registered)
        assertEquals(granted.usable, denied.usable)
        // 权限只随快照带给归因/诊断，不参与四态。
        assertTrue(granted.microphoneGranted)
        assertFalse(denied.microphoneGranted)
    }

    @Test
    fun isUsableOnlyForOkAndUnset() {
        assertTrue(SystemRecognizerStatus.isUsable("recognizer-ok"))
        assertTrue(SystemRecognizerStatus.isUsable("recognizer-unset"))
        assertFalse(SystemRecognizerStatus.isUsable("recognizer-misconfigured"))
        assertFalse(SystemRecognizerStatus.isUsable("no-recognizer"))
        assertFalse(SystemRecognizerStatus.isUsable(""))
    }
}
