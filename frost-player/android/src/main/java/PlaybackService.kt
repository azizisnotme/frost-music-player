package app.frost.player

import android.app.PendingIntent
import android.content.Intent
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService

/**
 * Owns the player and the media session. Media3 keeps this in the foreground while music plays and
 * shows the notification and lock-screen controls. The plugin (same process) drives [player] directly.
 */
class PlaybackService : MediaSessionService() {
    companion object {
        /** Main thread only. Null while the service isn't running. */
        var player: ExoPlayer? = null
            private set
    }

    private var session: MediaSession? = null

    @OptIn(UnstableApi::class)
    override fun onCreate() {
        super.onCreate()
        // Frost's own server already retries the network, so one more try here is enough: a song that can't
        // be fetched is skipped after seconds instead of buffering for most of a minute
        val sources = DefaultMediaSourceFactory(this).setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(1))
        val p = ExoPlayer.Builder(this, sources)
            // pauses for calls, ducks for navigation prompts, resumes after a short interruption
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .build(),
                true
            )
            .setHandleAudioBecomingNoisy(true)   // headphones unplugged, Bluetooth gone: pause
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()
        player = p
        val b = MediaSession.Builder(this, p)
        packageManager.getLaunchIntentForPackage(packageName)?.let {
            b.setSessionActivity(
                PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            )
        }
        session = b.build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

    /** Swiped away from recents: the page that feeds the queue is gone, so the music stops with it. */
    @OptIn(UnstableApi::class)
    override fun onTaskRemoved(rootIntent: Intent?) {
        pauseAllPlayersAndStopSelf()
    }

    override fun onDestroy() {
        session?.run {
            player.release()
            release()
        }
        session = null
        player = null
        super.onDestroy()
    }
}
