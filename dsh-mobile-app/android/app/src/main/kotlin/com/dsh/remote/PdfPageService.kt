package com.dsh.remote

import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.ParcelFileDescriptor
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.util.concurrent.Executor
import kotlin.math.roundToInt

private const val PDF_INPUT_MAX_BYTES = 8L * 1024 * 1024
private const val PDF_OUTPUT_MAX_BYTES = 12L * 1024 * 1024
private const val PDF_TARGET_LONG_EDGE = 1600.0
private const val PDF_RENDER_TIMEOUT_MS = 12_000L

// GitLab #277（#276 B）：解析不可信 PDF 的运行环境。
//
// 服务在独立隔离进程（manifest: exported=false / isolatedProcess=true / process=":pdf"）
// 中运行，没有应用权限；主进程与隔离进程之间只经 Binder 传递两个匿名临时文件 fd
// （打开即 unlink），不传 PDF 字节或存储路径，也不把 PDF 交回主进程解析。
class PdfPageService : Service() {
    private val messenger = Messenger(Handler(Looper.getMainLooper()) { msg ->
        val count = runCatching { render(msg.data, msg.arg1) }.getOrDefault(0)
        runCatching { msg.replyTo?.send(Message.obtain().apply { arg1 = count }) }
        true
    })

    override fun onBind(intent: Intent): IBinder = messenger.binder

    @Suppress("DEPRECATION")
    private fun render(args: Bundle, index: Int): Int {
        val input = requireNotNull(args.getParcelable<ParcelFileDescriptor>("input"))
        val output = requireNotNull(args.getParcelable<ParcelFileDescriptor>("output"))
        input.use {
            ParcelFileDescriptor.AutoCloseOutputStream(output).use { stream ->
                require(input.statSize in 1L..PDF_INPUT_MAX_BYTES)
                PdfRenderer(input).use { pdf ->
                    require(index in 0 until pdf.pageCount)
                    pdf.openPage(index).use { page ->
                        require(page.width > 0 && page.height > 0)
                        val scale = PDF_TARGET_LONG_EDGE / maxOf(page.width, page.height)
                        val bitmap = Bitmap.createBitmap(
                            maxOf(1, (page.width * scale).roundToInt()),
                            maxOf(1, (page.height * scale).roundToInt()),
                            Bitmap.Config.ARGB_8888,
                        )
                        try {
                            bitmap.eraseColor(Color.WHITE)
                            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                            check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream))
                        } finally {
                            bitmap.recycle()
                        }
                    }
                    return pdf.pageCount
                }
            }
        }
    }
}

// 一次 PDF 页面请求的生命周期：参数校验 → 匿名 fd → 绑定隔离服务 → 12s 超时 →
// 有界读取 PNG → 单次 result 回调。主进程只接收页面 PNG 和页数，不解析 PDF。
internal class PdfPageRequest(
    private val context: Context,
    private val executor: Executor,
    private val result: MethodChannel.Result,
    private val onFinished: (PdfPageRequest) -> Unit,
) : ServiceConnection {
    private val main = Handler(Looper.getMainLooper())
    private var finished = false
    private var bound = false
    private var source: ParcelFileDescriptor? = null
    private var sink: ParcelFileDescriptor? = null
    private var page = 0
    private val timeout = Runnable { finish(null) }

    // Open then immediately unlink so crashes cannot leave PDF copies in cache.
    private fun descriptor(bytes: ByteArray?): ParcelFileDescriptor {
        val file = File.createTempFile("pdf-", ".tmp", context.cacheDir)
        try {
            if (bytes != null) file.writeBytes(bytes)
            val mode = if (bytes == null) ParcelFileDescriptor.MODE_READ_WRITE
            else ParcelFileDescriptor.MODE_READ_ONLY
            return ParcelFileDescriptor.open(file, mode)
        } finally {
            file.delete()
        }
    }

    fun start(bytes: ByteArray?, index: Int?) {
        if (bytes == null ||
            bytes.size !in 1..PDF_INPUT_MAX_BYTES.toInt() ||
            index == null ||
            index < 0
        ) {
            return finish(null)
        }
        page = index
        executor.execute {
            try {
                source = descriptor(bytes)
                sink = descriptor(null)
                main.post {
                    if (finished) {
                        runCatching { source?.close() }
                        runCatching { sink?.close() }
                        source = null
                        sink = null
                        return@post
                    }
                    main.postDelayed(timeout, PDF_RENDER_TIMEOUT_MS)
                    bound = runCatching {
                        context.bindService(
                            Intent(context, PdfPageService::class.java),
                            this,
                            Context.BIND_AUTO_CREATE,
                        )
                    }.getOrDefault(false)
                    if (!bound) finish(null)
                }
            } catch (_: Exception) {
                main.post { finish(null) }
            }
        }
    }

    override fun onServiceConnected(name: ComponentName, service: IBinder) {
        if (finished) return
        try {
            val callback = Messenger(Handler(Looper.getMainLooper()) { reply ->
                finish(reply.arg1.takeIf { it > page })
                true
            })
            Messenger(service).send(Message.obtain().apply {
                arg1 = page
                replyTo = callback
                data = Bundle().apply {
                    putParcelable("input", source)
                    putParcelable("output", sink)
                }
            })
        } catch (_: Exception) {
            finish(null)
        }
    }

    override fun onServiceDisconnected(name: ComponentName) = finish(null)
    override fun onBindingDied(name: ComponentName) = finish(null)
    override fun onNullBinding(name: ComponentName) = finish(null)

    fun cancel() {
        if (Looper.myLooper() == Looper.getMainLooper()) finish(null)
        else main.post { finish(null) }
    }

    private fun finish(count: Int?) {
        if (finished) return
        finished = true
        onFinished(this)
        main.removeCallbacks(timeout)
        if (bound) runCatching { context.unbindService(this) }
        bound = false
        runCatching { source?.close() }
        source = null
        val output = sink
        sink = null
        if (count == null || output == null) {
            runCatching { output?.close() }
            runCatching { result.success(null) }
            return
        }
        try {
            executor.execute {
                val payload = runCatching {
                    ParcelFileDescriptor.AutoCloseInputStream(output).use { stream ->
                        val size = output.statSize
                        require(size in 1L..PDF_OUTPUT_MAX_BYTES)
                        stream.channel.position(0)
                        val png = ByteArray(size.toInt())
                        java.io.DataInputStream(stream).readFully(png)
                        mapOf("count" to count, "png" to png)
                    }
                }.getOrNull()
                main.post { runCatching { result.success(payload) } }
            }
        } catch (_: Exception) {
            runCatching { output.close() }
            runCatching { result.success(null) }
        }
    }
}
