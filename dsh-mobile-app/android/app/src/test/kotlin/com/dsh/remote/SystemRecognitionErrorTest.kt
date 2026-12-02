package com.dsh.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** GitLab #190：系统识别错误码映射与诊断行的纯函数单测。 */
class SystemRecognitionErrorTest {
    @Test
    fun mapsKnownCodesToStableReasons() {
        assertEquals("permission", SystemRecognitionError.reasonFor(9))
        assertEquals("no-match", SystemRecognitionError.reasonFor(6))
        assertEquals("no-match", SystemRecognitionError.reasonFor(7))
        for (code in intArrayOf(1, 2, 4, 11)) {
            assertEquals("network", SystemRecognitionError.reasonFor(code))
        }
        for (code in intArrayOf(8, 10)) {
            assertEquals("busy", SystemRecognitionError.reasonFor(code))
        }
        for (code in intArrayOf(3, 5)) {
            assertEquals("audio", SystemRecognitionError.reasonFor(code))
        }
        assertEquals("system", SystemRecognitionError.reasonFor(0))
        assertEquals("system", SystemRecognitionError.reasonFor(99))
    }

    @Test
    fun keepsNumericCodeAndAndroidConstantName() {
        assertEquals("ERROR_AUDIO", SystemRecognitionError.constantNameFor(3))
        assertEquals("ERROR_CLIENT", SystemRecognitionError.constantNameFor(5))
        assertEquals("ERROR_LANGUAGE_UNAVAILABLE", SystemRecognitionError.constantNameFor(13))
        assertEquals("ERROR_CODE_77", SystemRecognitionError.constantNameFor(77))
    }

    @Test
    fun diagnosticLineCarriesOnlyWhitelistedFields() {
        val line = SystemRecognitionError.diagnosticLine(
            reason = "audio",
            code = 5,
            recognitionAvailable = true,
            service = "com.google.android.googlequicksearchbox",
            languageTag = "zh-CN",
            deviceLocale = "zh-CN",
            sdkInt = 34,
        )
        assertTrue(line.contains("reason=audio"))
        assertTrue(line.contains("code=5"))
        assertTrue(line.contains("name=ERROR_CLIENT"))
        assertTrue(line.contains("recognitionAvailable=true"))
        assertTrue(line.contains("service=com.google.android.googlequicksearchbox"))
        assertTrue(line.contains("language=zh-CN"))
        assertTrue(line.contains("locale=zh-CN"))
        assertTrue(line.contains("sdk=34"))
        // 字段集合固定：不出现音频/转写/路径/凭据类键。
        for (forbidden in listOf("text=", "audio=", "path=", "token=", "user=", "base64=")) {
            assertFalse(line, line.contains(forbidden))
        }
    }

    @Test
    fun nullCodeIsRenderedExplicitly() {
        val line = SystemRecognitionError.diagnosticLine(
            reason = "audio",
            code = null,
            recognitionAvailable = false,
            service = "",
            languageTag = "",
            deviceLocale = "zh-CN",
            sdkInt = 33,
        )
        assertTrue(line.contains("code=null"))
        assertTrue(line.contains("name=null"))
    }

    @Test
    fun sanitizesWhitespaceAndTruncatesLongFields() {
        val longService = "a".repeat(SystemRecognitionError.MAX_SERVICE_CHARS + 20)
        val line = SystemRecognitionError.diagnosticLine(
            reason = "system",
            code = 0,
            recognitionAvailable = true,
            service = "$longService\ninjected=1",
            languageTag = "zh CN",
            deviceLocale = "zh-CN",
            sdkInt = 34,
        )
        assertFalse(line.contains("\n"))
        assertTrue(line.contains("language=zh_CN"))
        assertFalse(line.contains("injected=1"))
        val service = line.substringAfter("service=").substringBefore(" language=")
        assertEquals(SystemRecognitionError.MAX_SERVICE_CHARS, service.length)
    }
}
