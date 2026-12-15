package io.github.imilan

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import kotlin.concurrent.thread

/**
 * 应用内升级：检查 GitHub 最新 Release → 多镜像下载 APK → 校验
 * （sha256、包内 versionCode、签名证书）→ 交给系统安装器。
 *
 * 网页设置页通过 MainActivity.UpdateBridge（window.IMIUpdate）触发动作、
 * 轮询 [statusJson] 展示进度；下载跑在自己的后台线程上，关掉设置页不会中断。
 *
 * 校验全部失败关闭：只有持有本项目 keystore 的人能签出通过签名闸的包，
 * 镜像投毒/传输损坏都过不了。读不到证书一律按不可信处理。
 */
internal object UpdateManager {

    private const val TAG = "IMI-Update"
    private const val PREFS = "imi_update"
    private const val KEY_API = "api"
    private const val KEY_ASSET = "asset"

    /** 下载目录，与 UpdateProvider 的文件白名单、provider 路径一致 */
    internal const val DIR = "update"

    private const val API_LATEST =
        "https://api.github.com/repos/pigstrong9/IMI-LAN/releases/latest"

    private const val USER_AGENT =
        "IMI-LAN-Android/${BuildConfig.VERSION_NAME} (+https://github.com/pigstrong9/IMI-LAN)"

    /**
     * 取 releases/latest。空前缀 = 直连。
     * 网页侧对应 web-app/src/lib/update.js 的 API_SOURCES（4 项，多两个镜像）；
     * 那边下载资产不走轮换，所以没有对应的 ASSET_SOURCES。扩充镜像时两处一起改。
     */
    private val API_SOURCES = listOf("", "https://gh-proxy.com/")

    /**
     * 取 APK 资产。国内直连 github.com 成功率很低且失败要等满超时，
     * 所以镜像优先、直连垫底；gh-proxy.com 是首选镜像。
     * 名单会腐坏：全部失败时网页会引导用户打开 Release 页面手动下载。
     * 网页侧没有对应列表（固定用 MIRROR_PREFIX 单镜像）。
     */
    private val ASSET_SOURCES = listOf(
        "https://gh-proxy.com/",
        "https://gh.monlor.com/",
        "https://ghfast.top/",
        "",
    )

    /** 静默检查的进程内节流：页面重载 / Activity 重建不重复打 GitHub API */
    private const val SILENT_MIN_INTERVAL_MS = 10 * 60 * 1000L

    internal sealed interface Status {
        data object Idle : Status
        data object Checking : Status
        data class UpToDate(val current: String) : Status
        data class Available(val info: Release) : Status
        data class Downloading(val progress: Float, val source: String) : Status
        data object Verifying : Status
        data object ReadyToInstall : Status
        data class Failed(val kind: String, val detail: String?) : Status
    }

    internal data class Release(
        /** tag 去掉 v 前缀后的版本名，例如 "2.1.2" */
        val versionName: String,
        val tag: String,
        /** 资产原始 GitHub 下载地址；镜像前缀由下载器拼 */
        val apkUrl: String,
        val apkName: String,
        val apkSize: Long,
        /** 裸小写 hex；API 没给 digest 时为 null（再尝试 SHA256SUMS.txt） */
        val sha256: String?,
        /** SHA256SUMS.txt 的下载地址，作为 digest 缺失时的哈希来源 */
        val sumsUrl: String?,
        val notes: String,
    )

    @Volatile
    private var status: Status = Status.Idle

    /** 状态变化时回调（可能在任意线程）；MainActivity 负责转成网页事件。 */
    @Volatile
    var onChanged: (() -> Unit)? = null

    private var jobActive = false
    @Volatile
    private var lastCheckAt = 0L
    private var pending: File? = null
    private var initialized = false

    /** Activity onCreate 调用：清理上次残留 + 启动静默检查（每进程仅一次）。 */
    fun init(ctx: Context) {
        val app = ctx.applicationContext
        synchronized(this) {
            if (initialized) return
            initialized = true
        }
        thread(name = "imi-update-init") { cleanResidue(app) }
        check(app, manual = false)
    }

    /**
     * @param manual 手动检查失败要报出来；静默检查失败回到 Idle，不弹任何东西
     */
    fun check(ctx: Context, manual: Boolean) {
        val app = ctx.applicationContext
        synchronized(this) {
            if (jobActive) return
            val recent = System.currentTimeMillis() - lastCheckAt < SILENT_MIN_INTERVAL_MS
            // 静默检查在进程内节流：页面重载 / Activity 重建不重复打 GitHub API；
            // 手动检查永远重新请求
            if (!manual && recent) {
                onChanged?.invoke()
                return
            }
            jobActive = true
        }
        thread(name = "imi-update-check") {
            try {
                setStatus(Status.Checking)
                val info = fetchLatest(app)
                val current = BuildConfig.VERSION_NAME
                if (VersionTag.isNewer(info.versionName, current)) {
                    setStatus(Status.Available(info))
                } else {
                    setStatus(Status.UpToDate(current))
                }
            } catch (e: Exception) {
                Log.w(TAG, "check failed", e)
                setStatus(if (manual) Status.Failed("check", e.message) else Status.Idle)
            } finally {
                lastCheckAt = System.currentTimeMillis()
                synchronized(this) { jobActive = false }
            }
        }
    }

    /** 下载 → 校验 → 唤安装器。只有 Available 状态时有效。 */
    fun downloadAndInstall(ctx: Context) {
        val app = ctx.applicationContext
        val available = status as? Status.Available ?: return
        synchronized(this) {
            if (jobActive) return
            jobActive = true
        }
        thread(name = "imi-update-download") {
            try {
                setStatus(Status.Downloading(0f, ""))
                val file = downloadApk(app, available.info) { progress, source ->
                    // 进度只给轮询看，不发事件：600ms 一次的事件风暴没有意义
                    setStatus(Status.Downloading(progress, source), notify = false)
                }

                setStatus(Status.Verifying)

                // 闸③：包内真实 versionCode 必须大于已装版本，兜住「tag 写错 / 忘了 bump」
                val archiveCode = archiveVersionCode(app, file)
                val installedCode = BuildConfig.VERSION_CODE.toLong()
                if (archiveCode == null || archiveCode <= installedCode) {
                    file.delete()
                    setStatus(
                        Status.Failed(
                            "integrity",
                            "下载到的版本并不比当前新（包内版本号 ${archiveCode ?: "未知"}，已装 $installedCode）",
                        ),
                    )
                    return@thread
                }

                // 闸②：签名证书必须与当前应用完全一致。哈希只拦传输损坏，
                // 拦不住「有人重新签了个包」，这一闸才是真正的真伪校验
                if (!signatureTrusted(app, file)) {
                    file.delete()
                    setStatus(Status.Failed("integrity", "安装包签名与当前应用不一致，已删除"))
                    return@thread
                }

                pending = file
                if (needsUnknownSources(app)) {
                    setStatus(Status.Failed("unknown_sources", null))
                    return@thread
                }
                setStatus(Status.ReadyToInstall)
                try {
                    launchInstaller(app, file)
                } catch (e: Exception) {
                    setStatus(Status.Failed("install", e.message))
                }
            } catch (e: Exception) {
                Log.w(TAG, "download failed", e)
                setStatus(Status.Failed("download", e.message))
            } finally {
                synchronized(this) { jobActive = false }
            }
        }
    }

    /**
     * 授权「安装未知应用」回来后重试安装。文件还在直接装，不必重下；
     * 权限还没给就什么都不做，免得立刻再弹一次授权页。
     */
    fun installPending(ctx: Context) {
        val app = ctx.applicationContext
        val file = pending ?: return
        if (!file.exists()) {
            pending = null
            setStatus(Status.Idle)
            return
        }
        if (needsUnknownSources(app)) return
        setStatus(Status.ReadyToInstall)
        try {
            launchInstaller(app, file)
        } catch (e: Exception) {
            setStatus(Status.Failed("install", e.message))
        }
    }

    fun unknownSourcesIntent(ctx: Context): Intent =
        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES)
            .setData(Uri.parse("package:${ctx.packageName}"))

    /** 网页轮询用的状态快照 */
    fun statusJson(): String {
        val o = JSONObject()
        o.put("current", BuildConfig.VERSION_NAME)
        when (val s = status) {
            is Status.Idle -> o.put("state", "idle")
            is Status.Checking -> o.put("state", "checking")
            is Status.UpToDate -> {
                o.put("state", "uptodate")
                o.put("current", s.current)
            }
            is Status.Available -> {
                o.put("state", "available")
                o.put("tag", s.info.tag)
                o.put("version", s.info.versionName)
                o.put("notes", s.info.notes)
                o.put("size", s.info.apkSize)
            }
            is Status.Downloading -> {
                o.put("state", "downloading")
                o.put("progress", s.progress.toDouble())
                o.put("source", s.source)
            }
            is Status.Verifying -> o.put("state", "verifying")
            is Status.ReadyToInstall -> o.put("state", "ready")
            is Status.Failed -> {
                o.put("state", "failed")
                o.put("kind", s.kind)
                s.detail?.let { o.put("detail", it) }
            }
        }
        return o.toString()
    }

    private fun setStatus(next: Status, notify: Boolean = true) {
        status = next
        if (notify) {
            try {
                onChanged?.invoke()
            } catch (_: Throwable) {
            }
        }
    }

    private fun fetchLatest(ctx: Context): Release {
        val rotation = rotation(API_SOURCES, prefs(ctx).getString(KEY_API, null))
        var lastError: Exception? = null
        while (true) {
            val prefix = rotation.next() ?: break
            try {
                val body = httpGet(prefix + API_LATEST)
                val info = parseLatest(body) ?: throw IOException("响应里没有可安装的 APK - $prefix")
                // 成功才记：失败也记的话，下次会把一个坏源排在最前
                prefs(ctx).edit().putString(KEY_API, prefix).apply()
                return info
            } catch (e: Exception) {
                lastError = e
            }
        }
        throw IOException("所有源都取不到版本信息", lastError)
    }

    private fun parseLatest(body: String): Release? {
        val root = try {
            JSONObject(body)
        } catch (_: Exception) {
            return null
        }
        val tag = root.optString("tag_name").trim()
        val version = tag.removePrefix("v").removePrefix("V").trim()
        if (version.isEmpty()) return null
        val assets = root.optJSONArray("assets") ?: return null

        val abi = abiToken()
        var apk: JSONObject? = null
        var sumsUrl: String? = null
        for (i in 0 until assets.length()) {
            val asset = assets.optJSONObject(i) ?: continue
            val name = asset.optString("name")
            if (name == "SHA256SUMS.txt") {
                sumsUrl = asset.optString("browser_download_url").ifBlank { null }
                continue
            }
            if (!name.endsWith(".apk", ignoreCase = true)) continue
            val url = asset.optString("browser_download_url").trim()
            if (url.isEmpty()) continue
            val matched = abi.isNotEmpty() && name.contains(abi, ignoreCase = true)
            val chosen = apk
            val chosenMatched = chosen != null &&
                chosen.optString("name").contains(abi, ignoreCase = true)
            if (chosen == null || (matched && !chosenMatched)) apk = asset
        }
        val asset = apk ?: return null
        val url = asset.optString("browser_download_url").trim()
        if (url.isEmpty()) return null

        // digest 形如 "sha256:<hex>"；老资产没有该字段时 optString 给出 ""
        val digest = asset.optString("digest").trim()
        val sha256 = if (digest.startsWith("sha256:", ignoreCase = true)) {
            digest.substring("sha256:".length).trim().lowercase().ifEmpty { null }
        } else {
            null
        }

        return Release(
            versionName = version,
            tag = tag,
            apkUrl = url,
            apkName = asset.optString("name"),
            apkSize = asset.optLong("size", 0L),
            sha256 = sha256,
            sumsUrl = sumsUrl,
            notes = root.optString("body").trim(),
        )
    }

    private fun abiToken(): String = when {
        Build.SUPPORTED_ABIS.any { it.equals("arm64-v8a", ignoreCase = true) } -> "arm64"
        Build.SUPPORTED_ABIS.any { it.equals("x86_64", ignoreCase = true) } -> "x86_64"
        else -> ""
    }

    /**
     * 多源下载 APK，边下边算 sha256。每个源先写 .part，全部成功才 rename：
     * 半截文件不会被当成下载成功送进校验。
     */
    private fun downloadApk(
        ctx: Context,
        info: Release,
        onProgress: (Float, String) -> Unit,
    ): File {
        val dir = File(ctx.cacheDir, DIR).apply { mkdirs() }
        val name = info.apkName.substringAfterLast('/')
            .replace(Regex("[\\\\/:*?\"<>|\\s]+"), "_")
            .ifEmpty { "imi-lan-update.apk" }
        val target = File(dir, name)
        // 拿不到 SHA-256 时 fail-closed：签名漂移/哈希缺失都不应放行安装包
        val expected = info.sha256 ?: fetchSumsDigest(ctx, info)
            ?: throw IOException("无法获取安装包 SHA-256 校验值，拒绝下载更新")

        val rotation = rotation(ASSET_SOURCES, prefs(ctx).getString(KEY_ASSET, null))
        var lastError: Exception? = null
        while (true) {
            val prefix = rotation.next() ?: break
            val part = File(dir, "$name.part")
            try {
                onProgress(0f, prefix)
                downloadOne(prefix + info.apkUrl, part, info, expected) { progress ->
                    onProgress(progress, prefix)
                }
                if (target.exists() && !target.delete()) {
                    throw IOException("旧的安装包删不掉：${target.absolutePath}")
                }
                if (!part.renameTo(target)) {
                    throw IOException("无法写入 ${target.absolutePath}")
                }
                prefs(ctx).edit().putString(KEY_ASSET, prefix).apply()
                return target
            } catch (e: Exception) {
                // 网络中断保留 .part，下一个源/下一次可续传；内容类失败
                // （哈希、大小不符）必须丢掉，否则续传基底就是脏数据。
                if (e is ContentMismatchException) part.delete()
                lastError = e
            }
        }
        throw IOException("所有源都下载失败", lastError)
    }

    /**
     * 下载内容本身有问题（哈希或大小对不上）。与网络类失败区分开：
     * 这类失败留下的 .part 是脏数据，续传只会一直失败，必须删掉重下。
     * 用类型而非异常消息文案判定，改文案不会静默破坏这个行为。
     */
    private class ContentMismatchException(message: String) : IOException(message)

    private fun downloadOne(
        url: String,
        dest: File,
        info: Release,
        expectedSha: String?,
        onProgress: (Float) -> Unit,
    ) {
        // 断点续传：.part 里有半截数据就带 Range 续上，弱网下不用整包重来。
        // 续传时 SHA-256 必须先吃掉已有字节，否则校验必然失败。
        var existing = if (dest.isFile) dest.length() else 0L
        val conn = open(url)
        try {
            if (existing > 0) conn.setRequestProperty("Range", "bytes=$existing-")
            val code = conn.responseCode
            // 416 = Range Not Satisfiable（HttpURLConnection 没有对应常量）
            if (code == 416) {
                // 已有字节 ≥ 远端文件（上次下完但没 rename），丢掉重来
                dest.delete()
                existing = 0L
                throw IOException("续传位置无效，已重置 - $url")
            }
            if (code !in 200..299) throw IOException("HTTP $code - $url")
            // 服务器不支持 Range 会返回 200（全量）：此时只能从头写
            val resumed = existing > 0 && code == HttpURLConnection.HTTP_PARTIAL
            if (existing > 0 && !resumed) existing = 0L

            // 优先用 API 报的大小做进度分母：镜像不给 content-length 也能显示进度
            val total = when {
                info.apkSize > 0 -> info.apkSize
                resumed -> existing + conn.contentLengthLong
                else -> conn.contentLengthLong
            }
            val digest = MessageDigest.getInstance("SHA-256")
            if (existing > 0) {
                dest.inputStream().use { input ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        digest.update(buffer, 0, n)
                    }
                }
            }
            var copied = existing
            conn.inputStream.use { input ->
                FileOutputStream(dest, resumed).use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        output.write(buffer, 0, n)
                        digest.update(buffer, 0, n)
                        copied += n
                        if (total > 0) {
                            onProgress((copied.toFloat() / total).coerceIn(0f, 1f))
                        }
                    }
                }
            }
            if (total > 0 && copied != total) {
                throw ContentMismatchException("大小不符：期望 $total 字节，实收 $copied 字节")
            }
            if (expectedSha != null) {
                val actual = digest.digest().toHex()
                if (!actual.equals(expectedSha, ignoreCase = true)) {
                    throw ContentMismatchException("哈希不符：期望 $expectedSha，实际 $actual")
                }
            }
        } finally {
            conn.disconnect()
        }
    }

    /** API 没给 digest 时，从 SHA256SUMS.txt 里找本 APK 的哈希；找不到就只靠签名闸 */
    private fun fetchSumsDigest(ctx: Context, info: Release): String? {
        val url = info.sumsUrl ?: return null
        val rotation = rotation(ASSET_SOURCES, prefs(ctx).getString(KEY_ASSET, null))
        while (true) {
            val prefix = rotation.next() ?: return null
            try {
                val text = httpGet(prefix + url)
                val tokens = text.lineSequence()
                    .map { it.trim().split(Regex("\\s+")) }
                    .firstOrNull { it.size >= 2 && it.last() == info.apkName }
                    ?: continue
                return tokens.first().lowercase()
            } catch (_: Exception) {
                // 换下一个源；全部失败按「没有哈希」继续
            }
        }
    }

    private fun httpGet(url: String): String {
        val conn = open(url)
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw IOException("HTTP $code - $url")
            return conn.inputStream.bufferedReader().use { it.readText() }
        } finally {
            conn.disconnect()
        }
    }

    private fun open(url: String): HttpURLConnection {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 15_000
        conn.readTimeout = 30_000
        conn.instanceFollowRedirects = true
        conn.setRequestProperty("User-Agent", USER_AGENT)
        conn.setRequestProperty("Accept", "application/vnd.github+json")
        return conn
    }

    private fun archiveVersionCode(ctx: Context, file: File): Long? {
        val info = archiveInfo(ctx, file) ?: return null
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            info.versionCode.toLong()
        }
    }

    private fun signatureTrusted(ctx: Context, file: File): Boolean {
        val archive = archiveCertDigests(ctx, file)
        val installed = installedCertDigests(ctx)
        if (archive != null && installed != null) return archive == installed
        // 读不到也失败关闭，但日志里区分是哪一侧读不到
        Log.w(TAG, "签名不可判定 archive=$archive installed=$installed")
        return false
    }

    private fun archiveInfo(ctx: Context, file: File): PackageInfo? = try {
        ctx.packageManager.getPackageArchiveInfo(file.absolutePath, signatureFlags())
    } catch (_: Throwable) {
        null
    }

    /**
     * 新版和已废弃的 flag 必须一起传：Android 9/10 上只给
     * GET_SIGNING_CERTIFICATES 时 getPackageArchiveInfo 可能返回
     * signingInfo == null（Google issue 159537841），而系统安装器走另一条路
     * 照样能覆盖安装 —— 表现为「手动装得上、应用内永远校验失败」。
     */
    private fun signatureFlags(): Int {
        @Suppress("DEPRECATION")
        val legacy = PackageManager.GET_SIGNATURES
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES or legacy
        } else {
            legacy
        }
    }

    private fun archiveCertDigests(ctx: Context, file: File): Set<String>? {
        val info = archiveInfo(ctx, file) ?: return null
        val modern = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.apkContentsSigners
        } else {
            null
        }
        @Suppress("DEPRECATION")
        val legacy = info.signatures
        return signaturesToDigests(modern) ?: signaturesToDigests(legacy)
    }

    private fun installedCertDigests(ctx: Context): Set<String>? {
        val info = try {
            ctx.packageManager.getPackageInfo(ctx.packageName, signatureFlags())
        } catch (_: Throwable) {
            null
        } ?: return null
        val modern = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.apkContentsSigners
        } else {
            null
        }
        @Suppress("DEPRECATION")
        val legacy = info.signatures
        return signaturesToDigests(modern) ?: signaturesToDigests(legacy)
    }

    private fun signaturesToDigests(signatures: Array<Signature>?): Set<String>? {
        if (signatures.isNullOrEmpty()) return null
        return signatures.mapTo(mutableSetOf()) { signature ->
            MessageDigest.getInstance("SHA-256").digest(signature.toByteArray()).toHex()
        }
    }

    private fun needsUnknownSources(ctx: Context): Boolean =
        !ctx.packageManager.canRequestPackageInstalls()

    private fun launchInstaller(ctx: Context, file: File) {
        val uri = Uri.parse("content://${ctx.packageName}.update/${Uri.encode(file.name)}")
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.startActivity(intent)
    }

    /** 进程被杀会留下 .part 和旧包，启动时清一次 */
    private fun cleanResidue(ctx: Context) {
        runCatching {
            File(ctx.cacheDir, DIR).listFiles()?.forEach { runCatching { it.delete() } }
        }
    }

    private fun prefs(ctx: Context) =
        ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private class Rotation(private val sources: List<String>) {
        private var index = 0
        fun next(): String? = if (index < sources.size) sources[index++] else null
    }

    /** 上次成功的源提到最前，其余保持原顺序；名单里没有的原样返回 */
    private fun rotation(sources: List<String>, lastOk: String?): Rotation {
        if (lastOk == null || lastOk !in sources) return Rotation(sources)
        return Rotation(listOf(lastOk) + sources.filter { it != lastOk })
    }

    private fun ByteArray.toHex(): String =
        joinToString("") { "%02x".format(it.toInt() and 0xff) }
}

/**
 * 版本名解析与比较。字符串比较会把 1.10 当成比 1.9 旧；不可解析的
 * tag（"latest"、"2.0-beta"）一律视为「不更新」—— 宁可漏一次提示，也不按猜测升。
 */
internal object VersionTag {

    fun parse(tag: String): List<Int>? {
        val trimmed = tag.trim()
        if (trimmed.isEmpty()) return null
        val body = if (trimmed[0] == 'v' || trimmed[0] == 'V') trimmed.substring(1) else trimmed
        if (body.isEmpty()) return null
        val parts = body.split('.')
        val nums = ArrayList<Int>(parts.size)
        for (part in parts) {
            val n = part.toIntOrNull() ?: return null
            if (n < 0) return null
            nums.add(n)
        }
        return nums
    }

    fun isNewer(remote: String, local: String): Boolean {
        val r = parse(remote) ?: return false
        val l = parse(local) ?: return false
        for (i in 0 until maxOf(r.size, l.size)) {
            val a = r.getOrElse(i) { 0 }
            val b = l.getOrElse(i) { 0 }
            if (a != b) return a > b
        }
        return false
    }
}
