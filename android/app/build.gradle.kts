import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val signingProps = Properties().apply {
    val file = rootProject.file("local-signing/keystore.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}
val hasReleaseSigning = listOf("storeFile", "storePassword", "keyAlias", "keyPassword")
    .all { !signingProps.getProperty(it).isNullOrBlank() }

fun resolveUpdateConfig(propName: String, envName: String, defaultValue: String): String {
    val fromGradle = (project.findProperty(propName) as? String)?.trim()
    if (!fromGradle.isNullOrEmpty()) return fromGradle
    val fromEnv = System.getenv(envName)?.trim()
    if (!fromEnv.isNullOrEmpty()) return fromEnv
    return defaultValue
}

// 生产更新验签公钥（仅公钥；私钥保存在本机 ~/.config/kexu-update-keys 与 GitHub Actions Secret 中）
val defaultPublicKeys = "prod-2026-12:9rl1Uqd3hg9+c4JqoBxLY2jTJnZExyp78XvIjUgrmkg="

// 默认仅正式版 arm64-v8a；x86_64 仅供 KVM 模拟器测试：-PSTUDY_ANDROID_ABIS=arm64-v8a,x86_64
val studyAndroidAbis = ((project.findProperty("STUDY_ANDROID_ABIS") as? String)
    ?: System.getenv("STUDY_ANDROID_ABIS")
    ?: "arm64-v8a")
    .split(',', ' ')
    .map { it.trim() }
    .filter { it.isNotEmpty() }
    .distinct()
val supportedAndroidAbis = setOf("arm64-v8a", "armeabi-v7a", "x86_64", "x86")
require(studyAndroidAbis.isNotEmpty() && studyAndroidAbis.all { it in supportedAndroidAbis }) {
    "STUDY_ANDROID_ABIS 仅支持：${supportedAndroidAbis.joinToString(",")}，当前：$studyAndroidAbis"
}

val updateRuntimeManifestUrl = resolveUpdateConfig(
    "UPDATE_RUNTIME_MANIFEST_URL",
    "UPDATE_RUNTIME_MANIFEST_URL",
    "https://openwtu.github.io/iChaoxingBoard/updates/runtime-manifest.json",
)
val updateAppManifestUrl = resolveUpdateConfig(
    "UPDATE_APP_MANIFEST_URL",
    "UPDATE_APP_MANIFEST_URL",
    "https://openwtu.github.io/iChaoxingBoard/updates/app-manifest.json",
)
val updateGithubReleasesUrl = resolveUpdateConfig(
    "UPDATE_GITHUB_RELEASES_URL",
    "UPDATE_GITHUB_RELEASES_URL",
    "https://api.github.com/repos/OpenWTU/iChaoxingBoard/releases?per_page=30",
)
val updatePublicKeys = resolveUpdateConfig(
    "UPDATE_PUBLIC_KEYS",
    "UPDATE_PUBLIC_KEYS",
    defaultPublicKeys,
)

fun quoteBuildConfigString(value: String): String {
    val escaped = value.replace("\\", "\\\\").replace("\"", "\\\"")
    return "\"$escaped\""
}

android {
    namespace = "cn.openwtu.ichaoxingboard"
    compileSdk = 34

    buildFeatures {
        buildConfig = true
    }

    defaultConfig {
        applicationId = "cn.openwtu.ichaoxingboard"
        minSdk = 29
        targetSdk = 34
        versionCode = 9
        versionName = "2.2.1"
        ndkVersion = "27.3.13750724"
        ndk {
            abiFilters.addAll(studyAndroidAbis)
        }
        externalNativeBuild {
            cmake {
                arguments += listOf("-DANDROID_STL=c++_shared")
                cppFlags += "-std=c++20"
            }
        }
        buildConfigField("String", "UPDATE_RUNTIME_MANIFEST_URL", quoteBuildConfigString(updateRuntimeManifestUrl))
        buildConfigField("String", "UPDATE_APP_MANIFEST_URL", quoteBuildConfigString(updateAppManifestUrl))
        buildConfigField("String", "UPDATE_GITHUB_RELEASES_URL", quoteBuildConfigString(updateGithubReleasesUrl))
        buildConfigField("String", "UPDATE_PUBLIC_KEYS", quoteBuildConfigString(updatePublicKeys))
    }

    externalNativeBuild {
        cmake {
            path = file("CMakeLists.txt")
            version = "3.22.1"
        }
    }

    signingConfigs {
        create("release") {
            if (hasReleaseSigning) {
                storeFile = rootProject.file("local-signing/${signingProps.getProperty("storeFile")}")
                storePassword = signingProps.getProperty("storePassword")
                keyAlias = signingProps.getProperty("keyAlias")
                keyPassword = signingProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    // 唯一新增运行时依赖：Google Tink（提供 Ed25519Verify 用于更新清单验签）
    implementation("com.google.crypto.tink:tink-android:1.15.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
