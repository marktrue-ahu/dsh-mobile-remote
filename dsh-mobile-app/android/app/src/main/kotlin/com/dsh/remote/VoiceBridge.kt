package com.dsh.remote

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import io.flutter.embedding.android.FlutterActivity
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.ByteArrayOutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import kotlin.math.sqrt

/**
 * GitLab #181：语音输入原生桥（契约 docs/history/181-voice-contract-20261201.md §3）。
 *
 * 命令：`MethodChannel("dsh/voice")`；事件：`EventChannel("dsh/voice_events")`（单订阅）。
 *
 * 硬约束：
 * - 录音只回**裸 PCM16LE 单声道 16 kHz**；WAV 头只在 Dart 侧 `CanonicalWav.build` 生成。
 * - 不写任何文件（不落临时 WAV、不进 App 目录、不进 MediaStore）。
 * - 无前台服务：只在前台录音；切后台/来电停采集，已采字节留给 Dart 决定（识别或丢弃）。
 * - 错误只回稳定码（`voice-permission` / `voice-recorder-busy` / `voice-unavailable` 等），
 *   不透传系统原文、路径或用户内容。
 */
class VoiceBridge(
    private val activity: FlutterActivity,
    messenger: BinaryMessenger,
) : MethodChannel.MethodCallHandler, EventChannel.StreamHandler {

    companion object {
        const val METHOD_CHANNEL = "dsh/voice"
        const val EVENT_CHANNEL = "dsh/voice_events"
        private const val PERMISSION_REQUEST = 2002
        private const val SAMPLE_RATE = 16000
        private const val CHANNELS = 1
        private const val BYTES_PER_SAMPLE = 2
        private const val PERMISSION_PREFS = "dsh_voice"
        private const val PERMISSION_ASKED = "record_audio_asked"
        private const val MAX_SECONDS_LIMIT = 300
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val methodChannel = MethodChannel(messenger, METHOD_CHANNEL)
    private val eventChannel = EventChannel(messenger, EVENT_CHANNEL)

    private var eventSink: EventChannel.EventSink? = null
    private var pendingPermission: MethodChannel.Result? = null

    // ── 录音（AudioRecord，裸 PCM16LE） ──────────────────────────────
    private val recordExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private var audioRecord: AudioRecord? = null
    private var recordFuture: Future<*>? = null
    private var recordThread: Thread? = null
    @Volatile private var recording = false
    private var recordBuffer: ByteArrayOutputStream? = null
    private var recordMaxBytes = 0

    /** 本轮录音的会话 id（Dart 侧 `instance:generation`）；null = 旧版客户端。 */
    @Volatile private var recordingSessionId: String? = null

    // ── 系统识别（SpeechRecognizer） ───────────────────────────────
    private var recognizer: SpeechRecognizer? = null
    private var recognizerSession = 0

    /** 本轮系统识别的会话 id；null = 旧版客户端。录音与系统识别互斥，至多一个活跃。 */
    @Volatile private var recognizerSessionId: String? = null

    // ── 音频焦点 ──────────────────────────────────────────────────
    private var focusRequest: AudioFocusRequest? = null
    private val audioFocusListener = AudioManager.OnAudioFocusChangeListener { change ->
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            if (recording) {
                // 来电/其它 App 抢焦点：停止采集但保留已采字节，交 Dart 决定识别或丢弃。
                emit(mapOf("type" to "interrupted", "cause" to "audio-focus"))
                stopCapture(keepBuffer = true)
            }
            abandonAudioFocus()
        }
    }

    init {
        methodChannel.setMethodCallHandler(this)
        eventChannel.setStreamHandler(this)
    }

    // ── EventChannel ──────────────────────────────────────────────

    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
        eventSink = events
    }

    override fun onCancel(arguments: Any?) {
        eventSink = null
    }

    /**
     * 只在主线程投递事件；sink 已解绑时静默丢弃。
     *
     * 会话 id 在 **post 之前**捕获（= 事件发生那一刻的归属），因此迟到的旧会话事件
     * 带着旧 id，Dart 侧可以丢弃它、不会误伤新一轮/另一个 VoiceFlow 实例（#181 P1）。
     * 旧版客户端不传 id → 事件不带 `sessionId`，Dart 侧按原语义接受（向后兼容）。
     */
    private fun emit(
        event: Map<String, Any?>,
        occurredSessionId: String? = currentSessionId(),
    ) {
        val payload = if (occurredSessionId == null) {
            event
        } else {
            event + ("sessionId" to occurredSessionId)
        }
        mainHandler.post { eventSink?.success(payload) }
    }

    /** 事件发生那一刻的会话归属：录音/系统识别互斥，至多一个活跃。 */
    private fun currentSessionId(): String? = recognizerSessionId ?: recordingSessionId

    // ── MethodChannel ─────────────────────────────────────────────

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "capability" -> result.success(capabilityMap())
            "requestPermission" -> requestPermission(result)
            "openAppSettings" -> result.success(openAppSettings())
            "startRecording" -> startRecording(call, result)
            "stopRecording" -> stopRecording(result)
            "abortRecording" -> {
                val sessionId = call.argument<String>("sessionId")
                if (sessionId != null && sessionId != recordingSessionId) {
                    // 不属于本会话（旧轮/另一个 VoiceFlow 实例）：no-op，且不动别人的会话。
                    result.success(true)
                } else {
                    stopCapture(keepBuffer = false)
                    result.success(true)
                }
            }
            "startSystemRecognition" -> startSystemRecognition(call, result)
            "stopSystemRecognition" -> {
                val sr = recognizer
                if (sr == null) {
                    result.success(true)
                } else {
                    try {
                        sr.stopListening()
                    } catch (e: Exception) {
                        // 已销毁/未就绪：交给 Dart 侧超时兜底。
                    }
                    result.success(true)
                }
            }
            "cancelSystemRecognition" -> {
                val sessionId = call.argument<String>("sessionId")
                if (sessionId != null && sessionId != recognizerSessionId) {
                    result.success(true)
                } else {
                    destroyRecognizer()
                    result.success(true)
                }
            }
            else -> result.notImplemented()
        }
    }

    private fun capabilityMap(): Map<String, Any?> {
        val recognitionAvailable = try {
            SpeechRecognizer.isRecognitionAvailable(activity)
        } catch (e: Exception) {
            false
        }
        val onDevice = if (Build.VERSION.SDK_INT >= 31) {
            try {
                SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)
            } catch (e: Exception) {
                false
            }
        } else {
            false
        }
        return mapOf(
            "platformAvailable" to true,
            "recognizerServiceAvailable" to recognitionAvailable,
            "onDeviceAvailable" to onDevice,
            "microphoneGranted" to hasPermission(),
            "sdkInt" to Build.VERSION.SDK_INT,
        )
    }

    private fun hasPermission(): Boolean = ContextCompat.checkSelfPermission(
        activity,
        Manifest.permission.RECORD_AUDIO,
    ) == PackageManager.PERMISSION_GRANTED

    /**
     * 麦克风权限三态（契约 §3.1）：
     * - 用户第一次点麦克风时申请；
     * - 拒绝后仍可再申请（denied）；
     * - 已有拒绝记录且系统不再弹窗（shouldShowRequestPermissionRationale=false）→ permanentlyDenied，
     *   此时只能去系统设置。
     */
    private fun requestPermission(result: MethodChannel.Result) {
        if (hasPermission()) {
            result.success("granted")
            return
        }
        if (pendingPermission != null) {
            result.error("voice-permission-busy", "permission request in flight", null)
            return
        }
        val prefs = activity.getSharedPreferences(PERMISSION_PREFS, Context.MODE_PRIVATE)
        val askedBefore = prefs.getBoolean(PERMISSION_ASKED, false)
        val canAsk = activity.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)
        if (askedBefore && !canAsk) {
            // 系统不再弹窗：直接给「去设置」结论，不发一次必然被吞的请求。
            result.success("permanentlyDenied")
            return
        }
        prefs.edit().putBoolean(PERMISSION_ASKED, true).apply()
        pendingPermission = result
        activity.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), PERMISSION_REQUEST)
    }

    /** MainActivity 转发系统权限回调；返回 true 表示本桥已消费。 */
    fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ): Boolean {
        if (requestCode != PERMISSION_REQUEST) return false
        val result = pendingPermission ?: return true
        pendingPermission = null
        val granted = grantResults.isNotEmpty() &&
            grantResults[0] == PackageManager.PERMISSION_GRANTED
        val status = when {
            granted -> "granted"
            activity.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) -> "denied"
            else -> "permanentlyDenied"
        }
        result.success(status)
        return true
    }

    private fun openAppSettings(): Boolean = try {
        activity.startActivity(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                .setData(Uri.parse("package:${activity.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        true
    } catch (e: Exception) {
        false
    }

    // ── 录音 ─────────────────────────────────────────────────────

    private fun startRecording(call: MethodCall, result: MethodChannel.Result) {
        val sessionId = call.argument<String>("sessionId")
        if (recording) {
            result.error("voice-recorder-busy", "recorder already running", null)
            return
        }
        if (recognizer != null) {
            // 同一时刻只允许一路麦克风（Android 并发采集不可依赖，契约 §3.10）。
            result.error("voice-recorder-busy", "system recognition active", null)
            return
        }
        if (!hasPermission()) {
            result.error("voice-permission", "record audio permission missing", null)
            return
        }
        val maxSeconds = ((call.argument<Int>("maxSeconds") ?: 120)
            .coerceIn(1, MAX_SECONDS_LIMIT))
        val minBuffer = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            android.media.AudioFormat.CHANNEL_IN_MONO,
            android.media.AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuffer <= 0) {
            result.error("voice-recorder-failed", "audio record unavailable", null)
            return
        }
        val record = try {
            AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                SAMPLE_RATE,
                android.media.AudioFormat.CHANNEL_IN_MONO,
                android.media.AudioFormat.ENCODING_PCM_16BIT,
                minBuffer * 2,
            )
        } catch (e: Exception) {
            result.error("voice-recorder-failed", "audio record init failed", null)
            return
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            try {
                record.release()
            } catch (e: Exception) {
            }
            result.error("voice-recorder-failed", "audio record not initialized", null)
            return
        }
        requestAudioFocus()
        try {
            record.startRecording()
        } catch (e: Exception) {
            abandonAudioFocus()
            try {
                record.release()
            } catch (e2: Exception) {
            }
            result.error("voice-recorder-failed", "audio record start failed", null)
            return
        }
        audioRecord = record
        recordBuffer = ByteArrayOutputStream()
        recordMaxBytes = SAMPLE_RATE * BYTES_PER_SAMPLE * maxSeconds
        recording = true
        recordingSessionId = sessionId
        val bufferSize = minBuffer * 2
        recordFuture = recordExecutor.submit {
            recordThread = Thread.currentThread()
            try {
                readLoop(record, bufferSize)
            } finally {
                recordThread = null
            }
        }
        result.success(mapOf("started" to true))
    }

    /** 单线程循环 read()：累积到内存，触顶即 autoStopped，不写任何文件。 */
    private fun readLoop(record: AudioRecord, bufferSize: Int) {
        val buffer = ByteArray(bufferSize)
        var lastLevelAt = 0L
        try {
            while (recording) {
                val read = record.read(buffer, 0, buffer.size)
                if (read < 0) {
                    emit(mapOf("type" to "error", "code" to "audio"))
                    stopCapture(keepBuffer = true)
                    return
                }
                if (read == 0) continue
                val sink = recordBuffer ?: return
                val remaining = recordMaxBytes - sink.size()
                if (remaining > 0) {
                    sink.write(buffer, 0, if (read <= remaining) read else remaining)
                }
                val now = SystemClock.uptimeMillis()
                if (now - lastLevelAt >= 120) {
                    lastLevelAt = now
                    emit(mapOf("type" to "level", "rms" to rmsOf(buffer, read)))
                }
                if (sink.size() >= recordMaxBytes) {
                    // 触顶：自动结束，已录内容交给 Dart 识别（契约 §3.8）。
                    emit(
                        mapOf(
                            "type" to "autoStopped",
                            "reason" to "maxDuration",
                        ),
                    )
                    stopCapture(keepBuffer = true)
                    return
                }
            }
        } catch (e: Exception) {
            emit(mapOf("type" to "error", "code" to "audio"))
            stopCapture(keepBuffer = true)
        }
    }

    private fun rmsOf(buffer: ByteArray, length: Int): Double {
        var sum = 0.0
        var count = 0
        var i = 0
        while (i + 1 < length) {
            val sample = (buffer[i].toInt() and 0xff) or (buffer[i + 1].toInt() shl 8)
            val signed = if (sample > 32767) sample - 65536 else sample
            sum += signed.toDouble() * signed
            count++
            i += 2
        }
        if (count == 0) return 0.0
        return (sqrt(sum / count) / 32768.0).coerceIn(0.0, 1.0)
    }

    private fun stopRecording(result: MethodChannel.Result) {
        // 录音可能已被「切后台/来电」路径停止（字节仍在内存）：这时也要把已采字节交回，
        // 否则用户回前台就失去「识别已录内容」的机会。
        if (audioRecord != null) {
            stopCapture(keepBuffer = true)
        }
        val bytes = recordBuffer?.toByteArray()
        if (bytes == null) {
            result.error("voice-recorder-not-recording", "no buffered recording", null)
            return
        }
        recordBuffer = null
        result.success(
            mapOf(
                "pcm16le" to bytes,
                "sampleRate" to SAMPLE_RATE,
                "channels" to CHANNELS,
                "frames" to bytes.size / BYTES_PER_SAMPLE,
                "durationMs" to bytes.size * 1000 / (SAMPLE_RATE * BYTES_PER_SAMPLE),
            ),
        )
    }

    /** 停止采集；[keepBuffer] 为 false 时丢弃已采字节（取消/放弃）。 */
    private fun stopCapture(keepBuffer: Boolean) {
        recording = false
        recordingSessionId = null
        val future = recordFuture
        recordFuture = null
        // 从读循环自身调用时不能 join 自己（autoStopped/异常路径），否则白等一个超时。
        if (Thread.currentThread() !== recordThread) {
            try {
                future?.get(800, TimeUnit.MILLISECONDS)
            } catch (e: Exception) {
                // 读循环仍在收尾：AudioRecord.release() 会打断 read()，不阻塞主线程。
            }
        }
        val record = audioRecord
        audioRecord = null
        if (record != null) {
            try {
                record.stop()
            } catch (e: Exception) {
            }
            try {
                record.release()
            } catch (e: Exception) {
            }
        }
        if (!keepBuffer) {
            recordBuffer = null
        }
        abandonAudioFocus()
    }

    // ── 系统识别 ─────────────────────────────────────────────────

    private fun startSystemRecognition(call: MethodCall, result: MethodChannel.Result) {
        val sessionId = call.argument<String>("sessionId")
        if (recording) {
            result.error("voice-recorder-busy", "recorder active", null)
            return
        }
        if (recognizer != null) {
            result.error("voice-recorder-busy", "system recognition active", null)
            return
        }
        if (!hasPermission()) {
            result.error("voice-permission", "record audio permission missing", null)
            return
        }
        val available = try {
            SpeechRecognizer.isRecognitionAvailable(activity)
        } catch (e: Exception) {
            false
        }
        if (!available) {
            result.error("voice-unavailable", "no recognition service", null)
            return
        }
        val languageTag = call.argument<String>("languageTag")
        val maxSeconds = ((call.argument<Int>("maxSeconds") ?: 120).coerceIn(1, MAX_SECONDS_LIMIT))
        val session = ++recognizerSession
        val sr = try {
            SpeechRecognizer.createSpeechRecognizer(activity)
        } catch (e: Exception) {
            result.error("voice-unavailable", "recognizer init failed", null)
            return
        }
        recognizer = sr
        recognizerSessionId = sessionId
        // 官方要求：先 setRecognitionListener，再 startListening。
        sr.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {
                // 契约 §1.5：onBufferReceived 不保证发生且采样率未知——不依赖、不保留。
            }

            override fun onEndOfSpeech() {}
            override fun onError(error: Int) { onRecognizerError(session, error) }
            override fun onResults(results: Bundle?) { onRecognizerResults(session, results) }
            override fun onPartialResults(partialResults: Bundle?) {
                if (session != recognizerSession) return
                val text = firstResult(partialResults) ?: return
                emit(mapOf("type" to "partial", "text" to text))
            }

            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(
                RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                RecognizerIntent.LANGUAGE_MODEL_FREE_FORM,
            )
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            // 允许联网（UI 必须提示「语音由系统识别服务处理，可能联网」）。
            putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, false)
            if (!languageTag.isNullOrBlank()) {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, languageTag)
            }
            // 服务侧静音/超时上限交给系统；Dart 侧另有计时器双保险。
            putExtra(
                RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS,
                maxSeconds * 1000L,
            )
        }
        try {
            sr.startListening(intent)
        } catch (e: Exception) {
            destroyRecognizer()
            result.error("voice-unavailable", "startListening failed", null)
            return
        }
        result.success(mapOf("started" to true))
    }

    private fun onRecognizerResults(session: Int, results: Bundle?) {
        if (session != recognizerSession) return
        val text = firstResult(results) ?: ""
        emit(mapOf("type" to "final", "text" to text))
        destroyRecognizer()
    }

    private fun onRecognizerError(session: Int, error: Int) {
        if (session != recognizerSession) return
        emit(mapOf("type" to "error", "code" to systemErrorCode(error)))
        destroyRecognizer()
    }

    private fun firstResult(bundle: Bundle?): String? {
        val list = bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
        return list?.firstOrNull()?.takeIf { it.isNotBlank() }
    }

    /** 系统错误码 → 稳定短码（契约 §3.5；不透传系统原文）。 */
    private fun systemErrorCode(error: Int): String = when (error) {
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission"
        SpeechRecognizer.ERROR_NO_MATCH,
        SpeechRecognizer.ERROR_SPEECH_TIMEOUT,
        -> "no-match"
        SpeechRecognizer.ERROR_NETWORK,
        SpeechRecognizer.ERROR_NETWORK_TIMEOUT,
        SpeechRecognizer.ERROR_SERVER,
        SpeechRecognizer.ERROR_SERVER_DISCONNECTED,
        -> "network"
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY,
        SpeechRecognizer.ERROR_TOO_MANY_REQUESTS,
        -> "busy"
        SpeechRecognizer.ERROR_AUDIO,
        SpeechRecognizer.ERROR_CLIENT,
        -> "audio"
        else -> "system"
    }

    /** destroy 有且仅有一次（契约 §3.5）；每个终态路径都会走到这里。 */
    private fun destroyRecognizer() {
        val sr = recognizer ?: return
        recognizer = null
        recognizerSessionId = null
        recognizerSession++
        try {
            sr.cancel()
        } catch (e: Exception) {
        }
        try {
            sr.destroy()
        } catch (e: Exception) {
        }
    }

    // ── 音频焦点 ─────────────────────────────────────────────────

    private fun requestAudioFocus() {
        val am = activity.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        if (Build.VERSION.SDK_INT >= 26) {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                .setOnAudioFocusChangeListener(audioFocusListener)
                .build()
            focusRequest = request
            try {
                am.requestAudioFocus(request)
            } catch (e: Exception) {
            }
        } else {
            try {
                @Suppress("DEPRECATION")
                am.requestAudioFocus(
                    audioFocusListener,
                    AudioManager.STREAM_MUSIC,
                    AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE,
                )
            } catch (e: Exception) {
            }
        }
    }

    private fun abandonAudioFocus() {
        val am = activity.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        val request = focusRequest
        focusRequest = null
        if (Build.VERSION.SDK_INT >= 26) {
            if (request != null) {
                try {
                    am.abandonAudioFocusRequest(request)
                } catch (e: Exception) {
                }
            }
        } else {
            try {
                @Suppress("DEPRECATION")
                am.abandonAudioFocus(audioFocusListener)
            } catch (e: Exception) {
            }
        }
    }

    // ── 生命周期 ─────────────────────────────────────────────────

    /**
     * App 切后台：立刻停采集（不写盘、不上传）。已采字节保留，等 Dart 回前台决定
     * 「识别已录内容」或「丢弃」；系统识别直接取消（系统服务不应在后台上传）。
     */
    fun onAppBackground() {
        if (recording) {
            // 先捕获归属再停：stopCapture 会清 recordingSessionId，事件仍须带旧 id。
            val sessionId = recordingSessionId
            stopCapture(keepBuffer = true)
            emit(mapOf("type" to "interrupted", "cause" to "background"), sessionId)
        }
        if (recognizer != null) {
            val sessionId = recognizerSessionId
            emit(mapOf("type" to "error", "code" to "audio"), sessionId)
            destroyRecognizer()
        }
    }

    /** 引擎销毁：释放一切原生资源。 */
    fun dispose() {
        stopCapture(keepBuffer = false)
        destroyRecognizer()
        recordExecutor.shutdownNow()
        eventSink = null
        pendingPermission = null
        methodChannel.setMethodCallHandler(null)
        eventChannel.setStreamHandler(null)
    }
}
