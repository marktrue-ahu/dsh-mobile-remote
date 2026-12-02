package com.dsh.remote

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** #181 并发 P1：会话归属判定（纯逻辑，不依赖 Robolectric / 真机）。 */
class VoiceSessionOwnershipTest {
    @Test
    fun `旧客户端不带 id 时按原语义接受`() {
        assertTrue(VoiceSessionOwnership.matches(null, "vf1:1", "vf1:1"))
        assertTrue(VoiceSessionOwnership.matches(null, null, null))
    }

    @Test
    fun `本轮 id 命中当前录音或缓冲归属`() {
        assertTrue(VoiceSessionOwnership.matches("vf1:1", "vf1:1", null))
        // 触顶/后台停采后 recording 已清，但缓冲仍归本轮。
        assertTrue(VoiceSessionOwnership.matches("vf1:1", null, "vf1:1"))
    }

    @Test
    fun `旧轮次或另一个实例必须 no-op`() {
        assertFalse(VoiceSessionOwnership.matches("vf1:1", "vf2:3", "vf2:3"))
        assertFalse(VoiceSessionOwnership.matches("vf1:1", null, "vf2:3"))
        assertFalse(VoiceSessionOwnership.matches("vf1:1", null, null))
    }

    @Test
    fun `录音与缓冲同时存在时任一命中即可`() {
        assertTrue(VoiceSessionOwnership.matches("vf1:1", "vf1:1", "vf1:1"))
        assertFalse(VoiceSessionOwnership.matches("vf1:2", "vf1:1", "vf1:1"))
    }
}
