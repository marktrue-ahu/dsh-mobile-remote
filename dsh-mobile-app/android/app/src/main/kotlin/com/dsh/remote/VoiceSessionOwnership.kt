package com.dsh.remote

/**
 * GitLab #181：原生侧会话归属的**纯逻辑**（不依赖 Android/Robolectric，可单测）。
 *
 * 背景（并发 P1）：同一进程里可能有多个 `VoiceFlow` 实例（每个 ChatScreen 一个），
 * 每个实例的每一轮录音/系统识别都有一个会话 id（`<instance>:<generation>`）。
 * 任何「停止/取音频/取消」命令都必须先确认它属于哪个会话：
 *
 * - 请求不带 id（旧版客户端）：按原语义接受，保持向后兼容；
 * - 请求带 id：必须等于**当前录音会话**或**仍在内存里的缓冲归属**，否则视为
 *   旧轮次/另一个实例，调用方必须 no-op（不停别人采集、不交出别人的音频）。
 */
internal object VoiceSessionOwnership {
    fun matches(requested: String?, recording: String?, buffered: String?): Boolean =
        requested == null || requested == recording || requested == buffered
}
