package com.ecomate.ecomate_packing

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

/**
 * Native permission bridge for the Inbox app (Boss round-5).
 *
 * The Dart side (inbox_permissions.dart) must never depend on a
 * third-party permission plugin being registered in the APK: a
 * missing plugin made granted permissions read as denied and the
 * Allow button loop forever. This channel checks/requests the real
 * Android runtime permissions directly.
 *
 * States: granted | limited | denied | permanentlyDenied.
 * permanentlyDenied = denied and Android will not show the dialog
 * again (shouldShowRequestPermissionRationale == false after a
 * request was made; tracked per permission in SharedPreferences so
 * a never-asked permission is "denied", not permanent).
 */
class MainActivity : FlutterActivity() {
    private var pendingResult: MethodChannel.Result? = null
    private var pendingPermission: String? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            "com.ecomate.ecomate_packing/permissions"
        ).setMethodCallHandler { call, result ->
            when (call.method) {
                "check" -> result.success(stateFor(call.arguments as? String))
                "request" -> requestPermission(call.arguments as? String, result)
                "openSettings" -> {
                    val intent = Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.fromParts("package", packageName, null)
                    )
                    startActivity(intent)
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
    }

    private fun androidPermissions(name: String?): Array<String> = when (name) {
        "microphone" -> arrayOf(Manifest.permission.RECORD_AUDIO)
        "camera" -> arrayOf(Manifest.permission.CAMERA)
        "photos" -> when {
            Build.VERSION.SDK_INT >= 34 -> arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
            )
            Build.VERSION.SDK_INT >= 33 ->
                arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
            else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        else -> emptyArray()
    }

    private fun prefs() = getSharedPreferences("inbox_permissions", MODE_PRIVATE)

    private fun stateFor(name: String?): String {
        val perms = androidPermissions(name)
        if (perms.isEmpty()) return "denied"
        val granted = perms.filter {
            checkSelfPermission(it) ==
                PackageManager.PERMISSION_GRANTED
        }
        if (granted.contains(perms[0])) return "granted"
        if (name == "photos" && granted.isNotEmpty()) return "limited"
        val asked = prefs().getBoolean("asked_$name", false)
        val rationale = perms.any {
            shouldShowRequestPermissionRationale(it)
        }
        return if (asked && !rationale) "permanentlyDenied" else "denied"
    }

    private fun requestPermission(name: String?, result: MethodChannel.Result) {
        val perms = androidPermissions(name)
        if (perms.isEmpty()) {
            result.success("denied")
            return
        }
        val current = stateFor(name)
        if (current == "granted" || current == "limited") {
            result.success(current)
            return
        }
        if (pendingResult != null) {
            result.success(current)
            return
        }
        pendingResult = result
        pendingPermission = name
        prefs().edit().putBoolean("asked_$name", true).apply()
        requestPermissions(perms, REQUEST_CODE)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_CODE) return
        val result = pendingResult
        val name = pendingPermission
        pendingResult = null
        pendingPermission = null
        result?.success(stateFor(name))
    }

    companion object {
        private const val REQUEST_CODE = 4711
    }
}
