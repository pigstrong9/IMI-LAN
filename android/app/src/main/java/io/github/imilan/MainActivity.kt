package io.github.imilan

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.PictureInPictureParams
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.Rational
import android.view.InputDevice
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ProgressBar
import android.widget.TextView

class MainActivity : Activity() {
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private lateinit var downloads: DownloadBridge
    private lateinit var overlay: View
    private lateinit var progress: ProgressBar
    private lateinit var status: TextView
    private lateinit var retry: Button
    private lateinit var chrome: ImiChromeClient

    private val handler = Handler(Looper.getMainLooper())
    private var loaded = false
    @Volatile private var destroyed = false
    private var wasReady = false
    private var loadRetries = 0
    private var askedNotif = false
    private var pollStartedAt = 0L
    private var customView: View? = null
    private var customCallback: WebChromeClient.CustomViewCallback? = null
    private var immersive = false
    /**
     * 网页推过来的「实际生效的外观」。退出全屏 / 转屏后不能再用 isNightMode() 猜：
     * 手动暗色的页面配上浅色系统，猜出来就是白底深图标，和暗色页面拼成黑白两块
     * （墙模式 / 单路全屏横屏回来时的真机反馈）。null 表示网页还没推过。
     */
    @Volatile private var chromeDark: Boolean? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var dnsCheckToken = 0

    /**
     * 引擎状态轮询要一直跑：首次启动、watchdog 重启、通知栏“退出”之后
     * 都需要把网页重新挂回去，不能就绪一次就停。
     */
    private val pollState = object : Runnable {
        override fun run() {
            if (destroyed || isFinishing || isDestroyed) return
            when (Engine.state) {
                Engine.State.READY -> {
                    wasReady = true
                    if (!loaded) showWeb()
                    if (!askedNotif) {
                        askedNotif = true
                        askNotificationPermission()
                    }
                    handler.postDelayed(this, 4000)
                }
                Engine.State.STARTING -> {
                    if (loaded) {
                        loaded = false
                        showWaiting(Engine.message.ifBlank { getString(R.string.starting) })
                    } else if (overlay.visibility == View.VISIBLE) {
                        progress.visibility = View.VISIBLE
                        retry.visibility = View.GONE
                        updateStatus()
                    }
                    handler.postDelayed(this, 1000)
                }
                Engine.State.FAILED -> {
                    loaded = false
                    showError(Engine.message)
                    handler.postDelayed(this, 5000)
                }
                Engine.State.STOPPED -> {
                    if (wasReady || loaded) {
                        loaded = false
                        showError(getString(R.string.engine_stopped))
                    } else {
                        updateStatus()
                    }
                    handler.postDelayed(this, 1000)
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        root = findViewById(R.id.root)
        web = findViewById(R.id.web)
        downloads = DownloadBridge(this)
        UpdateManager.onChanged = { handler.post { dispatchUpdatePing() } }
        UpdateManager.init(this)
        overlay = findViewById(R.id.overlay)
        progress = findViewById(R.id.progress)
        status = findViewById(R.id.status)
        retry = findViewById(R.id.retry)

        setupEdgeToEdge()
        applySystemBarInsets()
        lockOrientationForFormFactor()
        applyDarkChrome(isNightMode())

        configureWebView(web)
        retry.setOnClickListener {
            progress.visibility = View.VISIBLE
            retry.visibility = View.GONE
            pollStartedAt = System.currentTimeMillis()
            status.text = getString(R.string.starting)
            EngineService.restart(this)
            handler.removeCallbacks(pollState)
            handler.post(pollState)
        }

        pollStartedAt = System.currentTimeMillis()
        EngineService.start(this)
        registerNetworkWatch()
        handler.post(pollState)
    }

    /**
     * 手机固定竖屏，平板跟随传感器，电视/盒子固定横屏。
     * 判定用 smallestScreenWidthDp（与网页 IS_PHONE 的 600dp 阈值一致）：
     * 手机横屏看竖屏布局本来就不成立，之前还会在横屏后留下系统栏白条。
     * 电视盒子的短边常只有 540dp（1080p @ 320dpi），不能按平板/手机那套
     * 宽度规则处理——锁成竖屏会被系统塞进中间的竖屏小窗（真机反馈）。
     * 只在形态真的变了（折叠屏展开/合上）才重设：每次旋转都重设会把
     * 沉浸视图通过 IMIShell.setOrientation 请求的横屏锁抢回去。
     */
    private var formKey: String? = null

    private fun lockOrientationForFormFactor() {
        val key = when {
            isTvDevice() -> "tv"
            resources.configuration.smallestScreenWidthDp >= 600 -> "tablet"
            else -> "phone"
        }
        if (formKey == key) return
        formKey = key
        requestedOrientation = when (key) {
            "tv" -> ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
            "tablet" -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            else -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
    }

    /**
     * targetSdk 35 默认强制 edge-to-edge，网页会画到状态栏/导航栏下面。
     * 统一按 edge-to-edge 布局，由下面的 insets 监听补内边距；进入全屏时 inset 变 0，自动还原。
     */
    private fun setupEdgeToEdge() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false)
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                )
        }
    }

    /** 给根布局补系统栏与输入法内边距；全屏隐藏系统栏时 inset 为 0，网页自然铺满。 */
    private fun applySystemBarInsets() {
        val view = findViewById<View>(R.id.root)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            view.setOnApplyWindowInsetsListener { v, insets ->
                // 沉浸态一律不补边距：系统栏已经隐藏，此时残留的 inset 会在
                // 屏幕侧边/顶部留下一条浅色 window 底色（横屏全屏实测过）。
                if (immersive) {
                    v.setPadding(0, 0, 0, 0)
                    return@setOnApplyWindowInsetsListener insets
                }
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars()
                        or WindowInsets.Type.displayCutout()
                        or WindowInsets.Type.ime()
                )
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                insets
            }
        } else {
            @Suppress("DEPRECATION")
            view.setOnApplyWindowInsetsListener { v, insets ->
                if (immersive) {
                    v.setPadding(0, 0, 0, 0)
                    return@setOnApplyWindowInsetsListener insets
                }
                v.setPadding(
                    insets.systemWindowInsetLeft,
                    insets.systemWindowInsetTop,
                    insets.systemWindowInsetRight,
                    insets.systemWindowInsetBottom,
                )
                insets
            }
        }
    }

    private fun isNightMode(): Boolean =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES

    /**
     * 遥控/键鼠操作的大屏（电视、盒子、投影）套 TV 皮肤。
     * 只看有没有真实的触摸输入：部分平板会误报 leanback，而国产盒子
     * （小米等）又常常不声明 leanback / television，UiMode 也可能不是
     * TELEVISION，PackageManager 的特性位两边都不可靠。
     */
    private fun isTvDevice(): Boolean = !hasTouchscreen()

    private fun hasTouchscreen(): Boolean = try {
        var found = false
        for (id in InputDevice.getDeviceIds()) {
            val device = InputDevice.getDevice(id) ?: continue
            if (!device.isVirtual && (device.sources and InputDevice.SOURCE_TOUCHSCREEN) != 0) {
                found = true
                break
            }
        }
        found
    } catch (_: Throwable) {
        packageManager.hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN)
    }

    /**
     * manifest 里把 uiMode 交给 Activity 自己处理，切系统深浅色时页面不会重建。
     * 这里手动同步三件事：壳的底色、系统栏图标的明暗、网页的「自动」模式，
     * 否则要杀进程重开才跟得上。
     */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // 折叠屏展开/合上会改 smallestScreenWidthDp，形态类别要跟着重判（同形态时内部直接返回）
        lockOrientationForFormFactor()
        val night = (newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        // 转屏（横屏墙模式 / 大屏退回竖屏）会重放一次主题的 statusBarColor，
        // 网页的「手动暗色」就会变回浅色条，和页面拼成黑白两块。网页推过外观
        // 就按它补一次；没推过（还没挂页面）才按系统算，免得闪一帧错误底色。
        val known = chromeDark
        if (known != null) applyDarkChrome(known) else if (!loaded) applyDarkChrome(night)
        if (::web.isInitialized) {
            // WebView 的 prefers-color-scheme 在「自己处理 uiMode」时不一定跟着变，
            // 所以把壳的判定直接推给网页，网页拿这个值时会优先于 matchMedia。
            web.evaluateJavascript(
                "window.__imiSetSystemDark && window.__imiSetSystemDark(" +
                    (if (night) "true" else "false") + ");" +
                    "window.__imiResyncTheme && window.__imiResyncTheme()",
                null,
            )
        }
    }

    /**
     * 深色底要浅色图标、浅色底要深色图标，并且状态栏下面那条底色也要跟着换。
     *
     * 那条底色的真实来源是 Activity 的 window 背景 + layout 根布局的
     * android:background（都是 @color/splash_background）。Activity 不重建时
     * 这两处资源都还是切换前的取值，于是真机上会出现「页面底色变了、手机状态栏没变」。
     * 所以这里把 window / root / WebView 的底色一起显式覆盖，图标明暗另外翻。
     */
    @Suppress("DEPRECATION")
    private fun applyDarkChrome(night: Boolean) {
        // 全屏时网页仍会同步主题，这里必须保持纯黑，否则侧边会露出浅色条。
        val bg = if (immersive) Color.BLACK else Color.parseColor(if (night) "#071018" else "#EDF2F7")
        window.setBackgroundDrawable(ColorDrawable(bg))
        window.statusBarColor = bg
        window.navigationBarColor = bg
        if (::root.isInitialized) {
            root.setBackgroundColor(bg)
            overlay.setBackgroundColor(bg)
            status.setTextColor(Color.parseColor(if (night) "#E6EEF8" else "#162233"))
        }
        if (::web.isInitialized) {
            web.setBackgroundColor(bg)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.insetsController?.setSystemBarsAppearance(if (night) 0 else light, light)
            return
        }
        val lightFlag = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
        var flags = window.decorView.systemUiVisibility
        flags = if (night) flags and lightFlag.inv() else flags or lightFlag
        window.decorView.systemUiVisibility = flags
    }

    private fun configureWebView(w: WebView) {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        // 底色跟着当前主题走，否则浅色模式下网页加载瞬间会闪一块深蓝
        w.setBackgroundColor(Color.parseColor(if (isNightMode()) "#071018" else "#EDF2F7"))
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            allowFileAccess = false
            allowContentAccess = false
            // 禁止 WebView 页面级缩放；视频画面的捏合缩放由网页在「放大镜」开启时自行处理
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
            userAgentString = userAgentString + " IMI-LAN-Android/" + BuildConfig.VERSION_NAME
        }

        // TV remotes deliver D-pad events to the focused view; the page's
        // useTvNav layer needs the WebView itself to hold focus.
        w.isFocusable = true
        w.isFocusableInTouchMode = true
        w.requestFocus()

        w.addJavascriptInterface(downloads, "IMIAndroid")
        w.addJavascriptInterface(ShellBridge(), "IMIShell")
        w.addJavascriptInterface(UpdateBridge(), "IMIUpdate")

        w.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                // 无 host（data:/about:/javascript: 等）不放行进带 JS 桥的 WebView
                val host = uri.host ?: return true
                val scheme = uri.scheme?.lowercase()
                val port = if (uri.port != -1) uri.port else if (scheme == "https") 443 else 80
                // 只放行本机网关（同源 loopback + 引擎端口），其余一律交给系统浏览器
                if (scheme == "http" && port == Engine.webPort && (host == "127.0.0.1" || host == "localhost")) return false
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                } catch (_: Throwable) {
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                // 页面重新加载时下载会话已失效，关掉句柄并清理临时文件
                downloads.abortAll()
            }

            override fun onPageFinished(view: WebView, url: String) {
                loadRetries = 0
                overlay.visibility = View.GONE
                view.visibility = View.VISIBLE
                view.requestFocus()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (!request.isForMainFrame) return
                if (Engine.state == Engine.State.READY || Engine.state == Engine.State.STARTING) {
                    // 主框架加载抢跑失败时不能静默吞掉（否则遮罩空白无重试）；有限次自动重试后报错
                    if (loadRetries < 3) {
                        loadRetries += 1
                        val target = request.url.toString()
                        handler.postDelayed({
                            if (!destroyed && ::web.isInitialized) web.loadUrl(target)
                        }, 800)
                    } else {
                        loadRetries = 0
                        showError(getString(R.string.page_load_failed))
                    }
                    return
                }
                showError(error.description?.toString() ?: getString(R.string.page_load_failed))
            }

            /**
             * 多路高清长时间播放时渲染进程可能被系统回收。Android 8+ 默认
             * 会连整个应用一起杀掉；这里返回 true 并重建 WebView，用户看到的是
             * 一次短暂恢复而不是闪退/白页。
             */
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                Log.w("IMI-Main", "render process gone, crashed=${detail.didCrash()}")
                handler.post { rebuildWebView(view) }
                return true
            }
        }

        chrome = ImiChromeClient()
        w.webChromeClient = chrome
    }

    private fun rebuildWebView(old: WebView) {
        if (destroyed || isFinishing || isDestroyed) return
        if (!::web.isInitialized || old !== web) return
        // 渲染进程可能在网页全屏期间被回收：先清掉自定义全屏 View，
        // 否则新 WebView 的全屏请求会被当成重复请求直接隐藏。
        customView?.let { (window.decorView as? FrameLayout)?.removeView(it) }
        customCallback?.onCustomViewHidden()
        customView = null
        customCallback = null
        showSystemBars()
        downloads.abortAll()
        loaded = false
        val parent = old.parent as? ViewGroup
        val index = parent?.indexOfChild(old) ?: -1
        parent?.removeView(old)
        try {
            old.removeJavascriptInterface("IMIAndroid")
            old.removeJavascriptInterface("IMIShell")
            old.removeJavascriptInterface("IMIUpdate")
        } catch (_: Throwable) {
        }
        try {
            old.destroy()
        } catch (_: Throwable) {
        }

        val fresh = WebView(this)
        fresh.visibility = View.GONE
        web = fresh
        configureWebView(fresh)
        if (parent != null) {
            val lp = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            if (index >= 0) parent.addView(fresh, index, lp) else parent.addView(fresh, lp)
        }

        overlay.visibility = View.VISIBLE
        progress.visibility = View.VISIBLE
        retry.visibility = View.GONE
        status.text = getString(R.string.viewer_rebuilt)
        handler.removeCallbacks(pollState)
        handler.post(pollState)
    }

    /** Debug builds can force the TV UI on a tablet: am start --ez imi_tv true. */
    private fun webEntryUrl(): String {
        val forceTv = BuildConfig.DEBUG && intent?.getBooleanExtra("imi_tv", false) == true
        return Engine.webUrl() + if (forceTv) "&tv=1" else ""
    }

    private fun showWeb() {
        if (loaded || destroyed) return
        loaded = true
        val cookie = CookieManager.getInstance()
        cookie.setAcceptCookie(true)
        cookie.setCookie(
            "http://127.0.0.1:${Engine.webPort}/",
            "imi_app=${Engine.token}; Path=/; HttpOnly; SameSite=Lax",
        )
        cookie.flush()
        web.loadUrl(webEntryUrl())
        progress.visibility = View.GONE
        retry.visibility = View.GONE
        status.text = ""
    }

    private fun showWaiting(text: String) {
        overlay.visibility = View.VISIBLE
        web.visibility = View.GONE
        progress.visibility = View.VISIBLE
        retry.visibility = View.GONE
        status.text = text
    }

    private fun updateStatus() {
        val base = Engine.message.ifBlank { getString(R.string.starting) }
        val secs = ((System.currentTimeMillis() - pollStartedAt) / 1000).toInt()
        status.text = if (Engine.state == Engine.State.STARTING && secs >= 10) {
            "$base\n${getString(R.string.slow_start_hint)}"
        } else {
            base
        }
    }

    private fun showError(text: String) {
        overlay.visibility = View.VISIBLE
        web.visibility = View.GONE
        progress.visibility = View.GONE
        retry.visibility = View.VISIBLE
        status.text = text.ifBlank { getString(R.string.engine_failed) }
        Log.w("IMI-Main", "engine error: $text")
    }

    /** 原生更新状态变化时通知网页（设置页据此刷新进度与红点）。 */
    private fun dispatchUpdatePing() {
        if (destroyed || !loaded || !::web.isInitialized) return
        web.evaluateJavascript("window.dispatchEvent(new Event('imi-native-update'))", null)
    }

    /**
     * 系统级画中画。@JavascriptInterface 的方法跑在 WebView 的 JavaBridge 线程上，
     * 而 enterPictureInPictureMode() 必须回到主线程调用。
     *
     * 这里**不能**等结果：所有 JS 桥调用都排在这一条线程上（更新进度轮询、全屏、
     * 下载分片），阻塞一次就是整体卡顿；主线程正好忙时还会误判成「不支持」。
     * 改成排队执行 + 事件回报：成功后由 onPictureInPictureModeChanged(true) 的
     * imi-pip 事件确认，失败立刻发 imi-pip-unavailable，网页据此回退到应用内小窗。
     */
    private fun requestPip() {
        runOnUiThread {
            if (destroyed) return@runOnUiThread
            if (doEnterPip()) return@runOnUiThread
            if (destroyed || !::web.isInitialized) return@runOnUiThread
            web.evaluateJavascript(
                "window.dispatchEvent(new Event('imi-pip-unavailable'))",
                null,
            )
        }
    }

    private fun doEnterPip(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false
        return try {
            val params = PictureInPictureParams.Builder()
                .setAspectRatio(Rational(16, 9))
                .build()
            enterPictureInPictureMode(params)
        } catch (t: Throwable) {
            Log.w("IMI-Main", "enterPip failed", t)
            false
        }
    }

    /**
     * 系统小窗状态变化（用户放大回全屏、或按 X 关掉小窗）。
     * 网页据此收起/恢复查看器上层的工具栏；PiP 里只留画面。
     */
    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        if (destroyed || !::web.isInitialized) return
        web.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('imi-pip',{detail:$isInPictureInPictureMode}))",
            null,
        )
    }

    private fun askNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 100)
    }

    override fun onResume() {
        super.onResume()
        if (loaded) {
            // 从后台回来时让网页自己恢复（网页内有“后台 2 分钟休眠”逻辑）
            web.onResume()
            web.resumeTimers()
            web.requestFocus()
            if (!web.url.isNullOrEmpty()) {
                web.evaluateJavascript("window.dispatchEvent(new Event('imi-resume'))", null)
            }
        } else {
            // 引擎可能正在重启/刚就绪：恢复轮询，避免停在加载页
            handler.removeCallbacks(pollState)
            handler.post(pollState)
        }
    }

    override fun onPause() {
        // 进系统小窗时 Activity 会 onPause，但画面仍然可见。这时若照常
        // web.onPause()，WebView 会停掉渲染和 JS 定时器，小窗里只剩黑屏
        // （真机实测：PiP 窗口、标题和 LIVE 都在，画面全黑）。
        if (!isInPictureInPictureMode) web.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        destroyed = true
        UpdateManager.onChanged = null
        // 连同 scheduleDnsCheck 的匿名 Runnable 一起清掉；只 remove(pollState)
        // 会让 DNS 回调在销毁后重新 post 轮询链，进而对已销毁的 WebView 调 loadUrl。
        handler.removeCallbacksAndMessages(null)
        dnsCheckToken++
        unregisterNetworkWatch()
        customView?.let { (window.decorView as? FrameLayout)?.removeView(it) }
        customView = null
        customCallback = null
        if (::web.isInitialized) {
            downloads.abortAll()
            try {
                web.removeJavascriptInterface("IMIAndroid")
                web.removeJavascriptInterface("IMIShell")
                web.removeJavascriptInterface("IMIUpdate")
            } catch (_: Throwable) {
            }
            (web.parent as? ViewGroup)?.removeView(web)
            try {
                web.destroy()
            } catch (_: Throwable) {
            }
        }
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (customView != null) {
            web.evaluateJavascript("document.fullscreenElement && document.exitFullscreen()", null)
            chrome.onHideCustomView()
            return
        }
        // 先让网页处理：退出全屏 / 大屏 / 弹窗；没处理再走 WebView 返回或退到后台
        web.evaluateJavascript("(window.__imiBack && window.__imiBack()) === true") { result ->
            if (result == "true") return@evaluateJavascript
            if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        // 从通知栏/多任务回来后系统栏会重新出现，全屏状态下再隐藏一次
        if (hasFocus && immersive) hideSystemBars()
    }

    private fun hideSystemBars() {
        immersive = true
        // 全屏时任何残留的内边距都会露出浅色 window 底色（横屏左右、竖屏顶部都出现过），
        // 所以把三层底色都压成纯黑，并重新派发一次 insets 让 padding 归零。
        val black = ColorDrawable(Color.BLACK)
        window.setBackgroundDrawable(black)
        if (::root.isInitialized) {
            root.setBackgroundColor(Color.BLACK)
            root.setPadding(0, 0, 0, 0)
            root.requestApplyInsets()
        }
        if (::web.isInitialized) web.setBackgroundColor(Color.BLACK)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.insetsController?.let {
                it.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                it.hide(WindowInsets.Type.systemBars())
            }
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    or View.SYSTEM_UI_FLAG_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                )
        }
    }

    private fun showSystemBars() {
        immersive = false
        if (::root.isInitialized) root.requestApplyInsets()
        // 网页已经推过外观就用网页的；没有才退回系统深浅色。
        val dark = chromeDark ?: isNightMode()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.insetsController?.show(WindowInsets.Type.systemBars())
            applyDarkChrome(dark)
        } else {
            @Suppress("DEPRECATION")
            // 退出全屏时不能把浅色状态栏图标的 flag 一起冲掉，
            // 否则 Android 6-10 上亮色主题会变成白底白图标。
            val light = if (!dark) View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR else 0
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    or light
                )
            applyDarkChrome(dark)
        }
    }

    /**
     * 网络切换（Wi─Fi ↔ 热点、路由器重启）后系统 DNS 会变，但引擎子进程
     * 只在启动时继承 IMI_DNS。这里监听默认网络变化，发现 DNS 真的变了就重启引擎。
     */
    private fun registerNetworkWatch() {
        try {
            val cm = getSystemService(ConnectivityManager::class.java) ?: return
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) = scheduleDnsCheck()
                override fun onLost(network: Network) = scheduleDnsCheck()
            }
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        } catch (_: Throwable) {
        }
    }

    private fun unregisterNetworkWatch() {
        val cb = networkCallback ?: return
        networkCallback = null
        try {
            getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb)
        } catch (_: Throwable) {
        }
    }

    private fun scheduleDnsCheck() {
        if (destroyed || isFinishing || isDestroyed) return
        val token = ++dnsCheckToken
        handler.postDelayed({
            if (destroyed || token != dnsCheckToken) return@postDelayed
            if (!Engine.isReady()) return@postDelayed
            val now = Engine.currentDns(applicationContext)
            if (now.isNullOrBlank() || now == Engine.usedDns) return@postDelayed
            Log.i("IMI-Main", "dns changed: $now, restart engine")
            try {
                EngineService.restart(this)
            } catch (t: Throwable) {
                Log.w("IMI-Main", "dns restart failed", t)
            }
            handler.removeCallbacks(pollState)
            handler.post(pollState)
        }, 2000)
    }

    /** 网页全屏（大屏墙 / 单路全屏）时同步隐藏安卓系统栏。 */
    private inner class ShellBridge {
        @JavascriptInterface
        fun setFullscreen(on: Boolean) {
            runOnUiThread {
                if (on) hideSystemBars() else showSystemBars()
            }
        }

        /** 网页设置里的「屏幕常亮」开关。默认不再无条件常亮。 */
        @JavascriptInterface
        fun setKeepScreenOn(on: Boolean) {
            runOnUiThread {
                if (on) {
                    window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                } else {
                    window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }
            }
        }

        /**
         * 沉浸视图（单路全屏 / 墙模式）临时横屏：主界面由 lockOrientationForFormFactor()
         * 固定竖屏，只有这两处允许转横屏，退出时网页会要求回 portrait。
         */
        @JavascriptInterface
        fun setOrientation(mode: String) {
            runOnUiThread {
                requestedOrientation = when (mode) {
                    "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                    "portrait" -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                    else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                }
            }
        }

        /**
         * 网页「外观 → 自动」直接问壳要系统深浅色。configChanges 接管 uiMode 之后
         * WebView 的 prefers-color-scheme 可能一直停在旧值，靠它判断会看着像没生效。
         */
        @JavascriptInterface
        fun isNightMode(): Boolean = this@MainActivity.isNightMode()

        /** 网页据此启用遥控器焦点导航和 10-foot 样式。 */
        @JavascriptInterface
        fun isTv(): Boolean = this@MainActivity.isTvDevice()

        /**
         * 网页按「实际生效的外观」通知壳换底色。
         * 网页里手动选「暗色」时手机还是浅色模式，壳只按 isNightMode() 判断会把
         * 状态栏那条留成白色，和暗色页面拼在一起非常割裂——真机反馈的就是这个。
         */
        @JavascriptInterface
        fun setDarkChrome(night: Boolean) {
            // 记住网页的外观：退出沉浸（showSystemBars）时用它还原，别再按系统猜。
            chromeDark = night
            runOnUiThread { applyDarkChrome(night) }
        }

        /**
         * 系统级画中画（安卓 WebView 不支持 web 的 Picture-in-Picture API，
         * document.pictureInPictureEnabled 恒为 false，只能走 Activity 这条路）。
         * 不返回结果、也不阻塞：成功走 imi-pip 事件，失败走 imi-pip-unavailable，
         * 网页据此收起工具栏或回退到应用内小窗（见 requestPip 的注释）。
         */
        @JavascriptInterface
        fun enterPip() = requestPip()
    }

    /**
     * 网页设置页的「检查更新 / 下载并安装」入口。
     * 耗时操作全部在 [UpdateManager] 的后台线程里，这里只做转交；
     * 状态由网页轮询 getStatus() 获取。
     */
    private inner class UpdateBridge {
        @JavascriptInterface
        fun getStatus(): String = UpdateManager.statusJson()

        @JavascriptInterface
        fun check(manual: Boolean) = UpdateManager.check(this@MainActivity, manual)

        @JavascriptInterface
        fun downloadAndInstall() = UpdateManager.downloadAndInstall(this@MainActivity)

        @JavascriptInterface
        fun installPending() = UpdateManager.installPending(this@MainActivity)

        @JavascriptInterface
        fun openUnknownSources() {
            val intent = UpdateManager.unknownSourcesIntent(this@MainActivity)
            runOnUiThread {
                try {
                    startActivity(intent)
                } catch (_: Throwable) {
                }
            }
        }
    }

    inner class ImiChromeClient : WebChromeClient() {
        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            if (customView != null) {
                callback.onCustomViewHidden()
                return
            }
            customView = view
            customCallback = callback
            (window.decorView as FrameLayout).addView(
                view,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                ),
            )
            web.visibility = View.GONE
            hideSystemBars()
        }

        override fun onHideCustomView() {
            val view = customView ?: return
            (window.decorView as FrameLayout).removeView(view)
            customView = null
            customCallback?.onCustomViewHidden()
            customCallback = null
            web.visibility = View.VISIBLE
            // 先恢复系统栏：网页正在重载/报错时 JS 回调不会执行，
            // 只靠 setFullscreen(false) 会把系统栏永久卡在隐藏态。
            showSystemBars()
            // 大屏墙可能还开着，让网页决定是否继续隐藏系统栏。
            // 必须延后一拍：exitFullscreen 过程中 fullscreenElement 还没清空，
            // 立即查询会把刚恢复的系统栏又藏回去（主界面通知栏消失就是这么来的）。
            // 墙标记挂在 .app-shell 上，不是 body。
            handler.postDelayed({
                if (customView != null) return@postDelayed
                web.evaluateJavascript(
                    "(function(){var w=!!document.querySelector('.app-shell.wall');" +
                        "window.IMIShell&&window.IMIShell.setFullscreen(w)})()",
                    null,
                )
            }, 150)
        }
    }
}
