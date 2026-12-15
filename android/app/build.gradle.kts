import java.util.Properties
import org.gradle.api.tasks.Sync
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// 直接跑 gradle 时的默认版本也从 fpk/manifest 读（唯一版本源），避免退回写死的旧版本
val manifestVersion: String = rootProject.file("../fpk/manifest").takeIf { it.isFile }
    ?.readLines()
    ?.firstNotNullOfOrNull { line ->
        Regex("^version\\s*=\\s*(\\S+)\\s*$").find(line)?.groupValues?.get(1)
    } ?: "0.0.0"
val manifestParts = manifestVersion.split(".").mapNotNull { it.toIntOrNull() }
val manifestVersionCode = (manifestParts.getOrNull(0) ?: 0) * 10000 +
    (manifestParts.getOrNull(1) ?: 0) * 100 + (manifestParts.getOrNull(2) ?: 0)
val versionNameArg = (project.findProperty("imiVersionName") as String?) ?: manifestVersion
val versionCodeArg = ((project.findProperty("imiVersionCode") as String?) ?: manifestVersionCode.toString()).toInt()

// 发布签名：在 android/keystore.properties 里配置（不入库）
val keystoreProps = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

android {
    namespace = "io.github.imilan"
    compileSdk = 35
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "io.github.imilan"
        minSdk = 26
        targetSdk = 35
        versionCode = versionCodeArg
        versionName = versionNameArg
    }

    androidResources {
        localeFilters += listOf("zh", "en")
    }

    signingConfigs {
        if (keystoreProps.getProperty("storeFile") != null) {
            create("release") {
                storeFile = rootProject.file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            // 绝不允许 release 退到 debug 签名：缺 keystore 时 release 任务会在下方
            // taskGraph 检查里直接失败（不在这里 throw，否则无 keystore 的 debug 构建也会配置失败）
            signingConfig = signingConfigs.findByName("release")
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    // APK 里带的是 Go 编译的可执行文件（libgo2rtc.so / libimi-gateway.so）。
    // 必须用旧版打包方式，安装时解压到 nativeLibraryDir，才能被 exec 启动。
    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }

    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a")
            isUniversalApk = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }

    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

// assets/web 是构建产物：唯一来源是仓库根目录的 web/（android/build.py 也会同步一次）。
// 这里再挂到 preBuild 上，直接跑 gradle（不走 build.py）也不会打进缺失或过期的网页。
// 该目录已在 .gitignore 里，不入库。
tasks.register<Sync>("syncWebAssets") {
    from(rootProject.file("../web"))
    into(layout.projectDirectory.dir("src/main/assets/web"))
}

tasks.named("preBuild") {
    dependsOn("syncWebAssets")
}

// 缺 android/keystore.properties（或 storeFile 不存在）时，任何 release 打包任务必须失败。
// 只拦 release 任务，不影响无 keystore 的 debug 构建（CI 的编译检查走 debug）。
gradle.taskGraph.whenReady {
    val wantsRelease = allTasks.any {
        val n = it.name
        (n.startsWith("assemble") || n.startsWith("bundle") || n.startsWith("package")) && n.contains("Release")
    }
    if (wantsRelease && android.signingConfigs.findByName("release") == null) {
        throw GradleException(
            "release 构建缺少 android/keystore.properties（或 storeFile 不存在）；" +
                "正式包只能用 imi-lan-release.jks，禁止 debug 签名兜底"
        )
    }
}
