package com.ecomate.ecomate_packing

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/**
 * Short-lived dataSync foreground service for a user-initiated
 * EcoChat send/upload (Boss 2026-12-30: leaving the app stopped
 * the send). Started from the foreground send tap — the moment
 * Android 12+ allows starting one — and stopped by Dart the
 * moment the persisted outbox drains. It is never a permanent
 * connection keeper: Android 15 caps dataSync at 6h/24h, and
 * [onTimeout] stops us inside that rule. If the process still
 * dies, the Dart outbox retries on resume/relaunch.
 */
class SendForegroundService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val title = intent?.getStringExtra(EXTRA_TITLE)
            ?.takeIf { it.isNotBlank() }
            ?: "Sending message…"
        val notification = buildNotification(title)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        // A foreground service keeps the process alive, but with
        // the screen off the CPU can still sleep mid-upload and
        // the Dart timers/socket freeze with it. Hold a partial
        // wake lock for exactly the send window (10 min cap;
        // Dart stops the service the moment the outbox drains).
        if (wakeLock?.isHeld != true) {
            val power = getSystemService(PowerManager::class.java)
            wakeLock = power.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "EcoChat:background-send"
            ).apply {
                setReferenceCounted(false)
                acquire(10 * 60 * 1000L)
            }
        }
        // Not sticky: if the system kills us, Dart's persisted
        // outbox (not a zombie notification) owns the retry.
        return START_NOT_STICKY
    }

    // Android 15 dataSync timeout: stop within the grace window.
    override fun onTimeout(startId: Int, fgsType: Int) {
        releaseWakeLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        releaseWakeLock()
        super.onDestroy()
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
            // Already released by timeout.
        }
        wakeLock = null
    }

    private fun buildNotification(title: String): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            manager.getNotificationChannel(CHANNEL_ID) == null
        ) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Sending",
                    NotificationManager.IMPORTANCE_LOW
                ).apply { setShowBadge(false) }
            )
        }
        val openApp = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return builder
            .setContentTitle(title)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setOngoing(true)
            .setContentIntent(openApp)
            .build()
    }

    companion object {
        const val EXTRA_TITLE = "title"
        private const val CHANNEL_ID = "ecomate_sending"
        private const val NOTIFICATION_ID = 4712
    }
}
