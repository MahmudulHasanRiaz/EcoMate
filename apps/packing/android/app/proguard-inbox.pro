# Inbox flavour only (wired in build.gradle.kts productFlavors.inbox).
# ML Kit barcode deps are excluded from inbox runtime classpaths for
# APK size (Phase 5); the mobile_scanner plugin class still ships and
# references them, so R8 must not fail on the missing classes. Inbox
# never invokes the scanner (packing scan_view only) and
# GeneratedPluginRegistrant wraps registration in try/catch, so these
# classes are never loaded at runtime in this flavour.
-dontwarn com.google.mlkit.**
-dontwarn com.google.android.gms.tasks.**
-dontwarn com.google.android.gms.vision.**
