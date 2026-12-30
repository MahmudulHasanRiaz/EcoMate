package com.ecomate.ecomate_packing

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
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
    // One system dialog at a time; further requests QUEUE.
    // The old code answered a concurrent request instantly with
    // the current (denied) state — a false denial while the
    // real dialog was still on screen (Boss round-7).
    private var pendingResult: MethodChannel.Result? = null
    private var pendingPermission: String? = null
    private val queued =
        ArrayDeque<Pair<String?, MethodChannel.Result>>()

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        // Belt-and-braces for the voice recorder: Boss's EcoChat
        // build answered MissingPluginException on the record
        // channel 'create' even though the generated registrant
        // lists RecordPlugin (its try/catch swallows a failed
        // registration into a log line). If the plugin is not in
        // the engine for any reason, register it explicitly so
        // the channel always has a handler.
        if (!flutterEngine.plugins.has(com.llfbandit.record.RecordPlugin::class.java)) {
            flutterEngine.plugins.add(com.llfbandit.record.RecordPlugin())
        }
        // Background-send foreground service bridge (Dart:
        // inbox_background_send.dart). Start is only ever called
        // from a foreground send tap / resume, which is when
        // Android 12+ allows starting a foreground service; a
        // refusal returns false and the persisted outbox retry on
        // resume remains the fallback — never a crash.
        MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            "com.ecomate.ecomate_packing/background_send"
        ).setMethodCallHandler { call, result ->
            when (call.method) {
                "start" -> {
                    val title = (call.arguments as? Map<*, *>)
                        ?.get("title") as? String
                    val intent = Intent(
                        this,
                        SendForegroundService::class.java
                    ).putExtra(SendForegroundService.EXTRA_TITLE, title)
                    try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            startForegroundService(intent)
                        } else {
                            startService(intent)
                        }
                        result.success(true)
                    } catch (e: Exception) {
                        result.success(false)
                    }
                }
                "stop" -> {
                    stopService(
                        Intent(this, SendForegroundService::class.java)
                    )
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
        // In-app update bridge (Dart: app_update.dart): report the
        // device ABI for split-APK choice and hand the downloaded
        // APK to the system installer (update over this app).
        MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            "com.ecomate.ecomate_packing/update"
        ).setMethodCallHandler { call, result ->
            when (call.method) {
                "abi" -> result.success(
                    when {
                        Build.SUPPORTED_ABIS.any { it == "arm64-v8a" } -> "arm64"
                        Build.SUPPORTED_ABIS.any { it.startsWith("armeabi") } ->
                            "armeabi-v7a"
                        Build.SUPPORTED_ABIS.any { it == "x86_64" } -> "x86_64"
                        else -> "arm64"
                    }
                )
                "installApk" -> {
                    val path = (call.arguments as? Map<*, *>)
                        ?.get("path") as? String
                    if (path == null) {
                        result.success(false)
                    } else if (Build.VERSION.SDK_INT >=
                        Build.VERSION_CODES.O &&
                        !packageManager.canRequestPackageInstalls()
                    ) {
                        // One-time system grant for this app, then the
                        // user taps Update again.
                        startActivity(
                            Intent(
                                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.fromParts("package", packageName, null)
                            )
                        )
                        result.success(false)
                    } else {
                        try {
                            val uri = FileProvider.getUriForFile(
                                this, "$packageName.fileprovider", File(path)
                            )
                            startActivity(
                                Intent(Intent.ACTION_VIEW).apply {
                                    setDataAndType(
                                        uri,
                                        "application/vnd.android.package-archive"
                                    )
                                    addFlags(
                                        Intent.FLAG_GRANT_READ_URI_PERMISSION or
                                            Intent.FLAG_ACTIVITY_NEW_TASK
                                    )
                                }
                            )
                            result.success(true)
                        } catch (e: Exception) {
                            result.success(false)
                        }
                    }
                }
                else -> result.notImplemented()
            }
        }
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
            queued.addLast(name to result)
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
        // stateFor re-reads checkSelfPermission, so a grant made
        // in the dialog (or manually in Settings) is honoured.
        result?.success(stateFor(name))
        // Drain the queue: recheck first (the dialog may have
        // granted it too), else show its system dialog now.
        while (queued.isNotEmpty()) {
            val (nextName, nextResult) = queued.removeFirst()
            val nextState = stateFor(nextName)
            if (nextState == "granted" || nextState == "limited") {
                nextResult.success(nextState)
                continue
            }
            pendingResult = nextResult
            pendingPermission = nextName
            prefs().edit().putBoolean("asked_$nextName", true).apply()
            requestPermissions(androidPermissions(nextName), REQUEST_CODE)
            break
        }
    }

    companion object {
        private const val REQUEST_CODE = 4711
    }
}
