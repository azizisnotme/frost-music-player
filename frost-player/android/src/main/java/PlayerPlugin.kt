package app.frost.player

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.content.res.Configuration
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.view.View
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AppCompatActivity
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import app.tauri.PermissionState
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.common.util.concurrent.ListenableFuture
import java.io.File
import kotlin.concurrent.thread
import kotlin.math.roundToInt

@InvokeArg
class Song {
    var key: String = ""
    var url: String = ""
    var title: String = ""
    var artist: String = ""
    var album: String = ""
    var art: String = ""
}

@InvokeArg
class QueueArgs {
    var items: List<Song> = listOf()
    var index: Int = 0
    var pos: Double = 0.0
    var play: Boolean = true
}

@InvokeArg
class SeekArgs {
    var pos: Double = 0.0
}

@InvokeArg
class OptionArgs {
    var repeat: String? = null
    var speed: Double? = null
    var volume: Double? = null
}

@InvokeArg
class PickArgs {
    /** Any file, kept only until the app's cache is cleared; otherwise songs, kept. */
    var playlist: Boolean = false
}

@InvokeArg
class StateArgs {
    /** Look without taking `started` and `failed`. */
    var peek: Boolean = false
}

@InvokeArg
class UpdateArgs {
    var path: String = ""
    var quiet: Boolean = false
}

@InvokeArg
class BarsArgs {
    var color: String = "#070b18"
    var light: Boolean = false
}

@InvokeArg
class SleepArgs {
    /** 0 turns the timer off. */
    var seconds: Double = 0.0
    var endOfSong: Boolean = false
}

private const val MEDIA = "media"
private const val STORAGE = "storage"
/** After this many songs in a row that can't play, stop instead of running through the queue. */
private const val MAX_FAILURES = 5

@TauriPlugin(
    permissions = [
        Permission(strings = [Manifest.permission.READ_MEDIA_AUDIO], alias = MEDIA),
        Permission(strings = [Manifest.permission.READ_EXTERNAL_STORAGE], alias = STORAGE)
    ]
)
class PlayerPlugin(private val activity: Activity) : Plugin(activity), Player.Listener {
    private val main = Handler(Looper.getMainLooper())
    private var link: ListenableFuture<MediaController>? = null
    private var attached: Player? = null

    private val started = ArrayList<String>()
    private val failed = ArrayList<String>()
    private var lastStarted = ""
    private var failures = 0
    private var error = ""

    /** A stream stopped because the phone lost its connection: it goes on where it was when that is back. */
    private var waiting = false
    private val network by lazy { activity.applicationContext.getSystemService(ConnectivityManager::class.java) }
    private val back = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(n: Network, c: NetworkCapabilities) {
            if (c.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) main.post {
                if (waiting) {
                    stopWaiting()
                    PlaybackService.player?.prepare()
                }
            }
        }
    }

    private fun online() = network.getNetworkCapabilities(network.activeNetwork)
        ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true

    private fun stopWaiting() {
        if (!waiting) return
        waiting = false
        network.unregisterNetworkCallback(back)
    }

    private var page: WebView? = null
    private val rest = Runnable {
        if (!inFront()) page?.run {
            dispatchWindowVisibilityChanged(View.GONE)
            onPause()
        }
    }

    private fun inFront() = (activity as AppCompatActivity).lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)

    /** Android freezes a page that has been hidden for some minutes, requests and all, and the queue runs dry:
     *  each new song wakes it for long enough to look up what follows. */
    private fun wakePage() {
        main.removeCallbacks(rest)
        if (inFront()) return
        page?.run {
            onResume()
            dispatchWindowVisibilityChanged(View.VISIBLE)
        }
        main.postDelayed(rest, 45_000)
    }

    private var repeat = "off"
    private var speed = 1.0
    private var volume = 1.0

    private var sleepAt = 0L
    private var sleepEnd = false
    private val sleepNow = Runnable {
        sleepAt = 0
        PlaybackService.player?.pause()
        send()
    }

    // ---------------------------------------------------------------- screen

    /** Keeps the page clear of the status bar, the gesture bar, camera cutouts and the keyboard. The page's own
     *  way to learn those (env(safe-area-inset-*)) reports only cutouts in older WebViews. */
    override fun load(webView: WebView) {
        page = webView
        val root = activity.findViewById<View>(android.R.id.content)
        paint("#070b18", false)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, all ->
            val i = all.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
            )
            v.setPadding(i.left, i.top, i.right, i.bottom)
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(root)
    }

    /** A web view reads the phone's text size only once, when it is made. */
    override fun onConfigurationChanged(newConfig: Configuration) {
        page?.settings?.textZoom = (newConfig.fontScale * 100).roundToInt()
    }

    private fun paint(color: String, light: Boolean) {
        activity.window.decorView.setBackgroundColor(Color.parseColor(color))
        WindowCompat.getInsetsController(activity.window, activity.window.decorView).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    /** The system bars follow Frost's theme. */
    @Command
    fun bars(invoke: Invoke) {
        val a = invoke.parseArgs(BarsArgs::class.java)
        activity.runOnUiThread {
            try {
                paint(a.color, a.light)
                invoke.resolve()
            } catch (e: IllegalArgumentException) {
                invoke.reject("not a colour: ${a.color}")
            }
        }
    }

    // ---------------------------------------------------------------- service

    /** Starts the playback service if needed, then runs [f] with its player on the main thread. */
    private fun withPlayer(invoke: Invoke, f: (ExoPlayer) -> Unit) = main.post {
        val live = PlaybackService.player
        if (live != null && attached === live) {
            f(live)
            return@post
        }
        val token = SessionToken(activity.applicationContext, ComponentName(activity, PlaybackService::class.java))
        val future = MediaController.Builder(activity.applicationContext, token).buildAsync()
        link?.let { MediaController.releaseFuture(it) }
        link = future
        future.addListener({
            val p = PlaybackService.player
            if (p == null) {
                invoke.reject("The player couldn't start")
            } else {
                if (attached !== p) {
                    attached?.removeListener(this)
                    p.addListener(this)
                    attached = p
                    applyOptions(p)
                }
                f(p)
            }
        }, ContextCompat.getMainExecutor(activity))
    }

    /** Runs [f] only if there is a player already: nothing to pause or seek otherwise. */
    private fun ifPlaying(invoke: Invoke, f: (ExoPlayer) -> Unit) = main.post {
        PlaybackService.player?.let(f)
        invoke.resolve(snapshot())
    }

    override fun onDestroy(activity: AppCompatActivity) {
        attached?.removeListener(this)
        attached = null
        main.removeCallbacks(sleepNow)
        link?.let { MediaController.releaseFuture(it) }
        link = null
    }

    // ---------------------------------------------------------------- queue

    private fun item(s: Song): MediaItem {
        val meta = MediaMetadata.Builder()
            .setTitle(s.title)
            .setArtist(s.artist)
            .setAlbumTitle(s.album)
            .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
            .setIsPlayable(true)
            .setIsBrowsable(false)
        if (s.art.isNotEmpty()) meta.setArtworkUri(uri(s.art))
        return MediaItem.Builder().setMediaId(s.key).setUri(uri(s.url)).setMediaMetadata(meta.build()).build()
    }

    private fun uri(s: String): Uri = if (s.startsWith("/")) Uri.fromFile(File(s)) else Uri.parse(s)

    @Command
    fun setQueue(invoke: Invoke) {
        val a = invoke.parseArgs(QueueArgs::class.java)
        if (a.items.isEmpty() || a.index !in a.items.indices) {
            invoke.reject("The queue is empty")
            return
        }
        withPlayer(invoke) { p ->
            error = ""
            failures = 0
            lastStarted = ""
            p.setMediaItems(a.items.map(::item), a.index, (a.pos * 1000).toLong())
            p.playWhenReady = a.play
            p.prepare()
            invoke.resolve(snapshot())
        }
    }

    /** Replaces everything around the current song without interrupting it. */
    @Command
    fun updateQueue(invoke: Invoke) {
        val a = invoke.parseArgs(QueueArgs::class.java)
        ifPlaying(invoke) { p ->
            val cur = p.currentMediaItemIndex
            if (p.mediaItemCount == 0 || a.index !in a.items.indices) return@ifPlaying
            // the song changed on this side while the page was preparing this update: the page hears
            // about the change and sends a new one
            val now = p.currentMediaItem?.localConfiguration?.uri
            if (now != uri(a.items[a.index].url)) return@ifPlaying
            if (p.currentMediaItem?.mediaId == lastStarted) lastStarted = a.items[a.index].key
            if (cur + 1 < p.mediaItemCount) p.removeMediaItems(cur + 1, p.mediaItemCount)
            if (cur > 0) p.removeMediaItems(0, cur)
            p.replaceMediaItem(0, item(a.items[a.index]))
            p.addMediaItems(a.items.drop(a.index + 1).map(::item))
            p.addMediaItems(0, a.items.take(a.index).map(::item))
        }
    }

    @Command
    fun play(invoke: Invoke) = ifPlaying(invoke) { p ->
        if (p.playbackState == Player.STATE_IDLE) p.prepare()
        if (p.playbackState == Player.STATE_ENDED) p.seekTo(0)
        failures = 0
        p.play()
    }.let { }

    @Command
    fun pause(invoke: Invoke) = ifPlaying(invoke) { it.pause() }.let { }

    @Command
    fun stop(invoke: Invoke) = ifPlaying(invoke) {
        it.stop()
        it.clearMediaItems()
    }.let { }

    @Command
    fun seek(invoke: Invoke) {
        val a = invoke.parseArgs(SeekArgs::class.java)
        ifPlaying(invoke) { it.seekTo((a.pos * 1000).toLong()) }
    }

    @Command
    fun setOptions(invoke: Invoke) {
        val a = invoke.parseArgs(OptionArgs::class.java)
        ifPlayingOptions(a)
        invoke.resolve()
    }

    private fun ifPlayingOptions(a: OptionArgs) = main.post {
        a.repeat?.let { repeat = it }
        a.speed?.let { speed = it }
        a.volume?.let { volume = it }
        PlaybackService.player?.let(::applyOptions)
    }

    @OptIn(UnstableApi::class)
    private fun applyOptions(p: ExoPlayer) {
        p.pauseAtEndOfMediaItems = sleepEnd
        p.repeatMode = when (repeat) {
            "one" -> Player.REPEAT_MODE_ONE
            "all" -> Player.REPEAT_MODE_ALL
            else -> Player.REPEAT_MODE_OFF
        }
        p.playbackParameters = PlaybackParameters(speed.toFloat().coerceIn(0.25f, 4f))
        p.volume = volume.toFloat().coerceIn(0f, 1f)
    }

    @Command
    fun sleep(invoke: Invoke) {
        val a = invoke.parseArgs(SleepArgs::class.java)
        main.post {
            main.removeCallbacks(sleepNow)
            sleepAt = 0
            sleepEnd = a.endOfSong
            PlaybackService.player?.let(::applyOptions)
            if (a.seconds > 0) {
                val ms = (a.seconds * 1000).toLong()
                sleepAt = SystemClock.elapsedRealtime() + ms
                main.postDelayed(sleepNow, ms)
            }
            invoke.resolve(snapshot())
        }
    }

    // ---------------------------------------------------------------- state

    /** Everything the page needs to catch up; `started` and `failed` are handed over once. */
    private fun snapshot(drain: Boolean = false): JSObject {
        val o = JSObject()
        val p = PlaybackService.player
        val has = p != null && p.mediaItemCount > 0
        o.put("active", has)
        o.put("key", if (has) p!!.currentMediaItem?.mediaId ?: "" else "")
        o.put("playing", has && p!!.playWhenReady && p.playbackState != Player.STATE_ENDED && (waiting || p.playbackState != Player.STATE_IDLE))
        o.put("buffering", has && (waiting || p!!.playbackState == Player.STATE_BUFFERING))
        o.put("ended", has && p!!.playbackState == Player.STATE_ENDED)
        o.put("pos", if (has) p!!.currentPosition.coerceAtLeast(0) / 1000.0 else 0.0)
        o.put("dur", if (has && p!!.duration > 0) p.duration / 1000.0 else 0.0)
        o.put("speed", speed)
        o.put("error", error)
        o.put("sleepLeft", if (sleepAt > 0) (sleepAt - SystemClock.elapsedRealtime()).coerceAtLeast(0) / 1000.0 else 0.0)
        o.put("sleepEnd", sleepEnd)
        o.put("pending", started.size + failed.size)
        if (drain) {
            o.put("started", JSArray(started.toList()))
            o.put("failed", JSArray(failed.toList()))
            started.clear()
            failed.clear()
        }
        return o
    }

    private fun send() = trigger("state", snapshot())

    @Command
    fun state(invoke: Invoke) {
        val a = invoke.parseArgs(StateArgs::class.java)
        main.post { invoke.resolve(snapshot(!a.peek)) }
    }

    private fun noteStarted() {
        val p = attached ?: return
        val key = p.currentMediaItem?.mediaId ?: return
        if (p.isPlaying && key != lastStarted) {
            lastStarted = key
            failures = 0
            error = ""
            started.add(key)
        }
    }

    override fun onEvents(player: Player, events: Player.Events) {
        if (player.playbackState != Player.STATE_IDLE) stopWaiting()   // another song was started meanwhile
        noteStarted()
        send()
    }

    override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
        // the same song again (repeat one) counts as a new play
        if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT) lastStarted = ""
        if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO || reason == Player.MEDIA_ITEM_TRANSITION_REASON_SEEK) wakePage()
    }

    /** "Stop after this song": the player paused itself at the end of it. */
    override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
        if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM) endSleep()
    }

    private fun endSleep() {
        if (!sleepEnd) return
        sleepEnd = false
        PlaybackService.player?.let(::applyOptions)
    }

    override fun onPlaybackStateChanged(state: Int) {
        if (state != Player.STATE_ENDED) return
        endSleep()
        // still "wants to play" at the end: seeking back to the start would play it again
        PlaybackService.player?.pause()
    }

    override fun onPlayerError(e: PlaybackException) {
        val p = attached ?: return
        val stream = PlaybackService.player?.currentMediaItem?.localConfiguration?.uri?.scheme == "http"
        if (stream && p.playWhenReady && !online()) {
            if (!waiting) {
                waiting = true
                network.registerDefaultNetworkCallback(back)
            }
            return
        }
        p.currentMediaItem?.mediaId?.let { failed.add(it) }
        error = e.errorCodeName
        failures++
        if (failures < MAX_FAILURES && p.hasNextMediaItem() && p.playWhenReady && repeat != "one") {
            p.seekToNextMediaItem()
            p.prepare()
        }
    }

    // ---------------------------------------------------------------- music on the phone

    @Command
    fun deviceMusic(invoke: Invoke) {
        val alias = if (Build.VERSION.SDK_INT >= 33) MEDIA else STORAGE
        if (getPermissionState(alias) == PermissionState.GRANTED) listMusic(invoke)
        else requestPermissionForAlias(alias, invoke, "musicAllowed")
    }

    @PermissionCallback
    fun musicAllowed(invoke: Invoke) {
        val alias = if (Build.VERSION.SDK_INT >= 33) MEDIA else STORAGE
        if (getPermissionState(alias) == PermissionState.GRANTED) listMusic(invoke)
        else invoke.reject("Frost needs permission to read music on this phone. You can allow it in Android's app settings.")
    }

    private fun listMusic(invoke: Invoke) {
        thread {
            try {
                val paths = JSArray()
                @Suppress("DEPRECATION")
                val data = MediaStore.Audio.Media.DATA
                activity.contentResolver.query(
                    MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, arrayOf(data),
                    "${MediaStore.Audio.Media.IS_MUSIC} != 0", null, null
                )?.use { c -> while (c.moveToNext()) c.getString(0)?.let { paths.put(it) } }
                invoke.resolve(JSObject().apply { put("paths", paths) })
            } catch (e: Exception) {
                invoke.reject("Couldn't list the music on this phone: ${e.message}")
            }
        }
    }

    // ---------------------------------------------------------------- update

    private var installing: Invoke? = null

    /** Installs a newer Frost that is already downloaded; Android refuses one signed with another key, and ends
     *  this app when it is done. `quiet`: only while Frost is out of sight and silent, and never with a question. */
    @Command
    fun installUpdate(invoke: Invoke) {
        val a = invoke.parseArgs(UpdateArgs::class.java)
        val f = File(a.path).canonicalFile
        if (!f.isFile || !f.path.startsWith(activity.cacheDir.canonicalPath + File.separator)) return invoke.reject("The update isn't there any more")
        if (a.quiet && Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return invoke.reject("ask")
        main.postDelayed({
            if (a.quiet && (installing != null || inFront() || PlaybackService.player?.playWhenReady == true)) invoke.reject("busy")
            else {
                // Android's question can get lost without an answer (another app in front): asking again starts over
                installing?.reject("cancelled")
                installing = invoke
                thread {
                    try {
                        install(f, a.quiet, invoke)
                    } catch (e: Exception) {
                        installed(invoke, "Couldn't install the update: ${e.message}")
                    }
                }
            }
        }, if (a.quiet) 5000 else 0)
    }

    private fun installed(invoke: Invoke, problem: String) = main.post {
        if (installing === invoke) {
            invoke.reject(problem)
            installing = null
        }
    }

    private fun install(f: File, quiet: Boolean, invoke: Invoke) {
        val app = activity.applicationContext
        val installer = app.packageManager.packageInstaller
        val p = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        p.setAppPackageName(app.packageName)
        p.setSize(f.length())
        var flags = PendingIntent.FLAG_UPDATE_CURRENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            p.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            flags = flags or PendingIntent.FLAG_MUTABLE   // the installer adds its answer
        }
        installer.mySessions.forEach { installer.abandonSession(it.sessionId) }
        val id = installer.createSession(p)
        val action = "${app.packageName}.UPDATE"
        ContextCompat.registerReceiver(app, object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                if (i.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1) != id) return
                val status = i.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
                if (status == PackageInstaller.STATUS_PENDING_USER_ACTION && !quiet) {
                    @Suppress("DEPRECATION")
                    i.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)?.let(activity::startActivity)
                    return
                }
                app.unregisterReceiver(this)
                if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                    installed(invoke, "ask")
                    installer.abandonSession(id)
                } else installed(
                    invoke,
                    if (status == PackageInstaller.STATUS_FAILURE_ABORTED) "cancelled"
                    else "Android didn't install the update: ${i.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)}"
                )
            }
        }, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
        installer.openSession(id).use { s ->
            s.openWrite("Frost", 0, f.length()).use { o ->
                f.inputStream().use { it.copyTo(o) }
                s.fsync(o)
            }
            s.commit(PendingIntent.getBroadcast(app, id, Intent(action).setPackage(app.packageName), flags).intentSender)
        }
    }

    @Command
    fun pickAudio(invoke: Invoke) {
        val a = invoke.parseArgs(PickArgs::class.java)
        val i = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(if (a.playlist) "*/*" else "audio/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        startActivityForResult(invoke, i, "audioPicked")
    }

    /** Picked files are copied into the app: a picker address stops working later, a path doesn't. */
    @ActivityCallback
    fun audioPicked(invoke: Invoke, result: ActivityResult) {
        val d = result.data
        val uris = ArrayList<Uri>()
        d?.clipData?.let { c -> for (k in 0 until c.itemCount) uris.add(c.getItemAt(k).uri) }
        if (uris.isEmpty()) d?.data?.let { uris.add(it) }
        thread {
            val paths = JSArray()
            var problem: Exception? = null
            val a = invoke.parseArgs(PickArgs::class.java)
            val dir = (if (a.playlist) File(activity.cacheDir, "import") else File(activity.filesDir, "Music")).apply { mkdirs() }
            for (u in uris) {
                val part = File.createTempFile("import", ".part", dir)
                try {
                    val out = File(dir, nameOf(u))
                    val input = activity.contentResolver.openInputStream(u) ?: throw java.io.IOException("can't open the file")
                    input.use { i -> part.outputStream().use { i.copyTo(it) } }
                    // the same name and size is the same song picked again; another size keeps both
                    val dest = if (out.exists() && out.length() != part.length()) free(out) else out
                    if (!part.renameTo(dest)) throw java.io.IOException("can't save the file")
                    paths.put(dest.absolutePath)
                } catch (e: Exception) {
                    problem = e
                } finally {
                    part.delete()
                }
            }
            if (paths.length() == 0 && problem != null) invoke.reject("Couldn't copy the files: ${problem.message}")
            else invoke.resolve(JSObject().apply { put("paths", paths) })
        }
    }

    private fun nameOf(u: Uri): String {
        var name = ""
        activity.contentResolver.query(u, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { c -> if (c.moveToFirst()) name = c.getString(0) ?: "" }
        // the name comes from another app: keep the last part only, so it can't leave the folder
        name = File(name).name.replace(Regex("[\\x00-\\x1f/\\\\:*?\"<>|]"), "_").trim('.', ' ')
        return name.takeLast(120).ifEmpty { "song-${System.currentTimeMillis()}" }
    }

    private fun free(f: File): File {
        var n = 2
        while (true) {
            val g = File(f.parentFile, "${f.nameWithoutExtension} ($n).${f.extension}")
            if (!g.exists()) return g
            n++
        }
    }

    /** Back on the first page: leave the app running, like Home does. */
    @Command
    fun minimize(invoke: Invoke) {
        activity.runOnUiThread { activity.moveTaskToBack(true) }
        invoke.resolve()
    }
}
