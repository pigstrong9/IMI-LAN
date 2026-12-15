package io.github.imilan

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.widget.Toast
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * 网页里 <a download> 保存 blob 在 WebView 里不会触发下载，
 * 所以截图/录像通过这个桥分块写入系统相册。
 */
class DownloadBridge(private val ctx: Context) {
    private class Session(
        val file: File,
        val out: OutputStream,
        val mime: String,
        val name: String,
        var bytes: Long = 0,
    )

    private val sessions = ConcurrentHashMap<String, Session>()
    private val seq = AtomicLong()

    init {
        // 上次进程被杀时可能留下未完成的临时文件
        try {
            ctx.cacheDir.listFiles { f -> f.name.startsWith("imi-dl-") }?.forEach { it.delete() }
        } catch (_: Throwable) {
        }
    }

    /** 页面重载 / 渲染进程重建 / Activity 销毁时调用，关闭句柄并清理临时文件。 */
    fun abortAll() {
        for (id in sessions.keys.toList()) abort(id)
    }

    /** 安卓 WebView 解 H.265 主码流不稳定，网页据此默认走子码流。 */
    @JavascriptInterface
    fun preferSD(): Boolean = true

    @JavascriptInterface
    fun beginDownload(name: String, mime: String): String {
        if (sessions.size >= MAX_SESSIONS) abortAll()
        val id = "d" + seq.incrementAndGet()
        val file = File(ctx.cacheDir, "imi-dl-$id.bin")
        val session = Session(
            file = file,
            out = BufferedOutputStream(FileOutputStream(file)),
            mime = mime.ifBlank { "application/octet-stream" },
            name = safeName(name),
        )
        sessions[id] = session
        return id
    }

    @JavascriptInterface
    fun appendDownload(id: String, base64: String) {
        val session = sessions[id] ?: return
        try {
            val chunk = Base64.decode(base64, Base64.DEFAULT)
            if (session.bytes + chunk.size > MAX_BYTES) {
                Log.w(TAG, "download exceeds ${MAX_BYTES} bytes, aborting")
                abort(id)
                return
            }
            session.out.write(chunk)
            session.bytes += chunk.size
        } catch (t: Throwable) {
            Log.w(TAG, "append failed", t)
            abort(id)
        }
    }

    @JavascriptInterface
    fun finishDownload(id: String) {
        val session = sessions.remove(id) ?: return
        try {
            session.out.flush()
            session.out.close()
        } catch (_: Throwable) {
        }
        val where = try {
            save(session)
        } catch (t: Throwable) {
            Log.w(TAG, "save failed", t)
            null
        }
        session.file.delete()
        toast(if (where != null) ctx.getString(R.string.saved_to, where) else ctx.getString(R.string.save_failed))
    }

    @JavascriptInterface
    fun abortDownload(id: String) = abort(id)

    private fun abort(id: String) {
        val session = sessions.remove(id) ?: return
        try {
            session.out.close()
        } catch (_: Throwable) {
        }
        session.file.delete()
    }

    private fun save(session: Session): String? {
        val isImage = session.mime.startsWith("image/")
        val relative = (if (isImage) Environment.DIRECTORY_PICTURES else Environment.DIRECTORY_MOVIES) + "/IMI-LAN"

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val collection = if (isImage) {
                MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            } else {
                MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            }
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, session.name)
                put(MediaStore.MediaColumns.MIME_TYPE, session.mime)
                put(MediaStore.MediaColumns.RELATIVE_PATH, relative)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val uri = ctx.contentResolver.insert(collection, values) ?: return null
            try {
                ctx.contentResolver.openOutputStream(uri)?.use { out ->
                    session.file.inputStream().use { it.copyTo(out) }
                } ?: return null
                values.clear()
                values.put(MediaStore.MediaColumns.IS_PENDING, 0)
                ctx.contentResolver.update(uri, values, null, null)
                return ctx.getString(
                    if (isImage) R.string.saved_album_pictures else R.string.saved_album_movies,
                )
            } catch (t: Throwable) {
                ctx.contentResolver.delete(uri, null, null)
                throw t
            }
        }

        // Android 9 及以下：应用专属外部目录，不需要存储权限
        val base = ctx.getExternalFilesDir(
            if (isImage) Environment.DIRECTORY_PICTURES else Environment.DIRECTORY_MOVIES,
        ) ?: ctx.filesDir
        val dir = File(base, "IMI-LAN").apply { mkdirs() }
        val target = File(dir, session.name)
        session.file.inputStream().use { input -> target.outputStream().use { input.copyTo(it) } }
        // 写进应用专属目录不会自动出现在相册里，主动通知媒体库扫一次
        try {
            MediaScannerConnection.scanFile(ctx, arrayOf(target.absolutePath), null, null)
        } catch (_: Throwable) {
        }
        // 应用专属外部目录不保证被媒体库收录，文案不再承诺“相册”
        return ctx.getString(
            if (isImage) R.string.saved_app_dir_pictures else R.string.saved_app_dir_movies,
        )
    }

    private fun safeName(name: String): String {
        val cleaned = name.replace(Regex("[/\\\\:*?\"<>|\\s]+"), "_").trim('_')
        val fallback = "imi-lan-" + System.currentTimeMillis()
        return (cleaned.ifEmpty { fallback }).take(96)
    }

    private fun toast(text: String) {
        Handler(Looper.getMainLooper()).post {
            Toast.makeText(ctx, text, Toast.LENGTH_SHORT).show()
        }
    }

    companion object {
        private const val TAG = "IMI-Download"
        private const val MAX_SESSIONS = 3
        private const val MAX_BYTES = 64L * 1024 * 1024 // 单次录屏/截图上传上限，防止页面无限占满缓存
    }
}
