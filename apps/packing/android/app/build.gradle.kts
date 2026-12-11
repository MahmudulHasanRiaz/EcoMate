plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

android {
    namespace = "com.ecomate.ecomate_packing"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        resValues = true
    }

    // One codebase, four apps. Build with e.g.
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
            resValue("string", "app_name", "EcoMate Packing")
        }
        create("orders") {
            dimension = "app"
            applicationId = "com.ecomate.ecomate_orders"
            resValue("string", "app_name", "EcoMate Order Management")
        }
        create("pos") {
            dimension = "app"
            applicationId = "com.ecomate.ecomate_pos"
            resValue("string", "app_name", "EcoMate POS")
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

    buildTypes {
        release {
            // TODO: Add your own signing config for the release build.
            // Signing with the debug keys for now, so `flutter run --release` works.
            signingConfig = signingConfigs.getByName("debug")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}
