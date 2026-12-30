import java.io.FileInputStream
import java.util.Properties

plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// Release signing (structure only — the keystore itself is Boss-held
// and never enters the repo): when android/key.properties exists
// (local file, or written by CI from ANDROID_KEYSTORE_* secrets),
// release builds sign with the upload key. Without it, release falls
// back to the debug key so local `flutter run --release` still works
// — such APKs are dev/staging artefacts, never client releases, and
// cannot upgrade in place to a properly signed build.
val keystorePropertiesFile = rootProject.file("key.properties")
val keystoreProperties = Properties()
val hasReleaseKeystore = keystorePropertiesFile.exists()
if (hasReleaseKeystore) {
    keystoreProperties.load(FileInputStream(keystorePropertiesFile))
}

android {
    namespace = "com.ecomate.ecomate_packing"
    // permission_handler_android 14 requires compileSdk 37+ (CI #74);
    // Flutter's default is still 36. targetSdk stays on Flutter's
    // default — compileSdk ahead of targetSdk is supported.
    compileSdk = 37
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        resValues = true
    }

    // One codebase, five apps. Build with e.g.
    // `flutter build apk --flavor packing -t lib/main_packing.dart`.
    // Packing keeps its existing installed applicationId.
    flavorDimensions += "app"
    productFlavors {
        create("ecomate") {
            dimension = "app"
            applicationId = "com.ecomate.app"
            resValue("string", "app_name", "EcoMate")
        }
        create("packing") {
            dimension = "app"
            applicationId = "com.ecomate.ecomate_packing"
            resValue("string", "app_name", "EcoPack")
        }
        create("orders") {
            dimension = "app"
            applicationId = "com.ecomate.ecomate_orders"
            resValue("string", "app_name", "EcoMate Order Management")
        }
        create("inbox") {
            dimension = "app"
            applicationId = "com.ecomate.ecomate_inbox"
            resValue("string", "app_name", "EcoChat")
            // ML Kit excluded below for size; R8 dontwarn for the
            // scanner plugin's dangling references (CI #63). Inbox
            // only — packing/ecomate keep full scanner rules.
            proguardFiles("proguard-inbox.pro")
        }
        create("pos") {
            dimension = "app"
            applicationId = "com.ecomate.ecomate_pos"
            resValue("string", "app_name", "EcoPOS")
        }
    }

    defaultConfig {
        applicationId = "com.ecomate.ecomate_packing"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        if (hasReleaseKeystore) {
            create("release") {
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["keyPassword"] as String
                storeFile = file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["storePassword"] as String
                // PKCS12 upload keystore (CI secret); absent = JKS default.
                storeType = (keystoreProperties["storeType"] as String?) ?: "JKS"
            }
        }
    }

    buildTypes {
        release {
            // R8 keep rules: plugin classes (record etc.) must survive
            // shrinking/obfuscation in the shipped dex — see
            // proguard-rules.pro. Flutter defaults (minify/shrink on
            // for release) stay as-is.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfig = if (hasReleaseKeystore) {
                signingConfigs.getByName("release")
            } else {
                logger.warn(
                    "WARNING: android/key.properties not found — release " +
                        "build is DEBUG-signed (dev/staging only, not a " +
                        "client release). See android/key.properties.example."
                )
                signingConfigs.getByName("debug")
            }
        }
    }
}

// Phase 5 APK size (Boss 2026-12-27, arm64 target <25MB; build #59
// arm64 was 29.35MB): the Inbox flavour never opens the packing
// scanner, so ML Kit barcode native libs (mobile_scanner's
// transitive deps) are excluded from inbox runtime classpaths only.
// The plugin class itself stays; GeneratedPluginRegistrant wraps
// each registration in try/catch, and no inbox code path calls the
// scanner. Packing/all-in-one flavours are untouched. CI must
// verify the inbox APK still installs/launches + measure size.
configurations.matching {
    it.name.startsWith("inbox") && it.name.endsWith("RuntimeClasspath")
}.configureEach {
    exclude(group = "com.google.mlkit")
    exclude(
        group = "com.google.android.gms",
        module = "play-services-mlkit-barcode-scanning",
    )
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

