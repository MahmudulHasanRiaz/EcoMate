# Release R8 keep rules (all flavours).
# Root cause of EcoChat "Voice recording failed" / MissingPluginException
# on record 'create': R8 stripped/renamed the record plugin class in the
# shipped APK dex even though GeneratedPluginRegistrant references it,
# so the method channel had no handler at runtime. Flutter loads
# GeneratedPluginRegistrant reflectively by name, and plugin classes are
# only reachable through it, so keep both unobfuscated and unshrunk.
-keep class io.flutter.plugins.GeneratedPluginRegistrant { *; }
-keep class com.llfbandit.record.** { *; }
# Same reflective-registration risk for the other media plugins EcoChat
# depends on (voice playback, photo picker/gallery).
-keep class xyz.luan.audioplayers.** { *; }
-keep class com.fluttercandies.photo_manager.** { *; }
-keep class io.flutter.plugins.imagepicker.** { *; }
# Kotlin metadata/coroutines used by record_android internals.
-keep class kotlin.** { *; }
-dontwarn kotlin.**
