import AVFoundation
import MediaPlayer
import Network
import SwiftRs
import Tauri
import UIKit
import UniformTypeIdentifiers
import WebKit

struct Song: Decodable {
  let key: String
  let url: String
  var title: String?
  var artist: String?
  var album: String?
  var art: String?
}

struct QueueArgs: Decodable {
  let items: [Song]
  let index: Int
  var pos: Double?
  var play: Bool?
}

struct SeekArgs: Decodable {
  let pos: Double
}

struct OptionArgs: Decodable {
  var `repeat`: String?
  var speed: Double?
  var volume: Double?
}

struct PickArgs: Decodable {
  /// Any file, for a playlist import; otherwise songs, which are kept.
  var playlist: Bool?
}

struct StateArgs: Decodable {
  /// Look without taking `started` and `failed`.
  var peek: Bool?
}

struct SleepArgs: Decodable {
  /// 0 turns the timer off.
  var seconds: Double?
  var endOfSong: Bool?
}

/// After this many songs in a row that can't play, stop instead of running through the queue.
private let maxFailures = 5

/// Everything here runs on the main thread.
class PlayerPlugin: Plugin, UIDocumentPickerDelegate {
  private let player = AVPlayer()
  private var items: [Song] = []
  private var index = 0
  private var wantsPlay = false
  private var ended = false
  private var resumeAfterInterruption = false

  private var started: [String] = []
  private var failed: [String] = []
  private var lastStarted = ""
  private var failures = 0
  private var problem = ""

  /// A stream stopped because the phone lost its connection: it goes on from `waitPos` when that is back.
  private var waiting = false
  private var waitPos = 0.0
  private var online = true
  private let network = NWPathMonitor()

  private var repeatMode = "off"
  private var speed: Float = 1

  private var sleepTimer: Timer?
  private var sleepEnd = false

  private var itemStatus: NSKeyValueObservation?
  private var playerStatus: NSKeyValueObservation?
  private var artwork: (from: String, image: MPMediaItemArtwork)?
  private var picking: Invoke?
  private var pickingPlaylist = false
  private var ready = false

  // MARK: setup

  /// The page fills the screen and keeps clear of the bars itself (env(safe-area-inset-*)); without this
  /// iOS shortens it by the same margins again and leaves a white strip below.
  @objc public override func load(webview: WKWebView) {
    webview.scrollView.contentInsetAdjustmentBehavior = .never
    webview.scrollView.bounces = false
  }

  /// The audio session and lock-screen controls are claimed by the first song, not at launch, so
  /// opening Frost doesn't stop what another app is playing.
  private func prepareOnce() {
    if ready { return }
    ready = true
    player.automaticallyWaitsToMinimizeStalling = true
    playerStatus = player.observe(\.timeControlStatus) { [weak self] _, _ in
      DispatchQueue.main.async {
        self?.noteStarted()
        self?.publish()
      }
    }
    network.pathUpdateHandler = { [weak self] path in
      guard let self = self else { return }
      self.online = path.status == .satisfied
      if self.online && self.waiting { self.load(at: self.waitPos) }
    }
    network.start(queue: .main)
    let nc = NotificationCenter.default
    nc.addObserver(
      self, selector: #selector(songEnded(_:)), name: .AVPlayerItemDidPlayToEndTime, object: nil)
    nc.addObserver(
      self, selector: #selector(songFailed(_:)), name: .AVPlayerItemFailedToPlayToEndTime,
      object: nil)
    nc.addObserver(
      self, selector: #selector(interrupted(_:)), name: AVAudioSession.interruptionNotification,
      object: nil)
    nc.addObserver(
      self, selector: #selector(routeChanged(_:)), name: AVAudioSession.routeChangeNotification,
      object: nil)
    nc.addObserver(
      self, selector: #selector(servicesReset), name: AVAudioSession.mediaServicesWereResetNotification,
      object: nil)
    remoteCommands()
  }

  private func activate() {
    let s = AVAudioSession.sharedInstance()
    do {
      // long-form audio: AirPlay and Bluetooth routes behave as for a music app
      try s.setCategory(.playback, mode: .default, policy: .longFormAudio)
      try s.setActive(true)
    } catch {
      problem = error.localizedDescription
    }
  }

  private func remoteCommands() {
    let c = MPRemoteCommandCenter.shared()
    c.playCommand.addTarget { [weak self] _ in self?.resume() ?? .commandFailed }
    c.pauseCommand.addTarget { [weak self] _ in
      self?.halt()
      return .success
    }
    c.togglePlayPauseCommand.addTarget { [weak self] _ in
      guard let self = self else { return .commandFailed }
      if self.wantsPlay {
        self.halt()
        return .success
      }
      return self.resume()
    }
    c.nextTrackCommand.addTarget { [weak self] _ in
      guard let self = self, self.step(1) else { return .noSuchContent }
      return .success
    }
    c.previousTrackCommand.addTarget { [weak self] _ in
      guard let self = self, !self.items.isEmpty else { return .noSuchContent }
      if self.position > 3 || !self.step(-1) { self.go(to: 0) }
      return .success
    }
    c.changePlaybackPositionCommand.addTarget { [weak self] e in
      guard let e = e as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
      self?.go(to: e.positionTime)
      return .success
    }
  }

  // MARK: playing

  private var position: Double {
    let t = player.currentTime().seconds
    return t.isFinite ? max(0, t) : 0
  }
  private var duration: Double {
    let d = player.currentItem?.duration.seconds ?? 0
    return d.isFinite ? d : 0
  }

  private func address(_ s: String) -> URL? {
    s.hasPrefix("/") ? URL(fileURLWithPath: s) : URL(string: s)
  }

  private func load(at pos: Double) {
    guard items.indices.contains(index) else { return }
    ended = false
    waiting = false
    waitPos = pos
    problem = ""
    lastStarted = ""
    guard let url = address(items[index].url) else {
      fail("bad address")
      return
    }
    let item = AVPlayerItem(url: url)
    item.audioTimePitchAlgorithm = .timeDomain
    itemStatus = item.observe(\.status) { [weak self] it, _ in
      DispatchQueue.main.async {
        guard let self = self, it === self.player.currentItem else { return }
        if it.status == .failed { self.fail(it.error?.localizedDescription ?? "can't be played") }
        self.publish()
      }
    }
    player.replaceCurrentItem(with: item)
    if pos > 0 { go(to: pos) }
    if wantsPlay { player.playImmediately(atRate: speed) }
    publish()
  }

  private func resume() -> MPRemoteCommandHandlerStatus {
    guard !items.isEmpty else { return .noSuchContent }
    activate()
    wantsPlay = true
    failures = 0
    if player.currentItem == nil || player.currentItem?.status == .failed {
      load(at: waiting ? waitPos : 0)
    } else {
      if ended { player.seek(to: .zero) }
      ended = false
      player.rate = speed
    }
    publish()
    return .success
  }

  private func halt() {
    wantsPlay = false
    player.pause()
    publish()
  }

  private func go(to pos: Double) {
    ended = false
    if waiting { waitPos = pos }
    player.seek(
      to: CMTime(seconds: pos, preferredTimescale: 1000), toleranceBefore: .zero,
      toleranceAfter: .zero
    ) { [weak self] _ in
      DispatchQueue.main.async { self?.publish() }
    }
  }

  /// Moves through the queue; false when there is nothing that way.
  private func step(_ by: Int) -> Bool {
    var to = index + by
    if !items.indices.contains(to) {
      guard repeatMode == "all", !items.isEmpty else { return false }
      to = by > 0 ? 0 : items.count - 1
    }
    index = to
    load(at: 0)
    return true
  }

  private func fail(_ why: String) {
    if !online && wantsPlay && items.indices.contains(index) && items[index].url.hasPrefix("http") {
      // a stream that failed before it sounded has no position yet: keep the one it was asked to start at
      if !waiting && position > 0 { waitPos = position }
      waiting = true
      publish()
      return
    }
    if items.indices.contains(index) { failed.append(items[index].key) }
    failures += 1
    let more = failures < maxFailures && wantsPlay && repeatMode != "one"
    if !(more && step(1)) {
      wantsPlay = false
      player.pause()
    }
    problem = why
    publish()
  }

  private func noteStarted() {
    guard player.timeControlStatus == .playing, items.indices.contains(index) else { return }
    let key = items[index].key
    if key != lastStarted {
      lastStarted = key
      failures = 0
      started.append(key)
    }
  }

  @objc private func songEnded(_ n: Notification) {
    DispatchQueue.main.async {
      guard let it = n.object as? AVPlayerItem, it === self.player.currentItem else { return }
      // keeps iOS from suspending the app in the gap before the next song sounds
      let task = UIApplication.shared.beginBackgroundTask(expirationHandler: nil)
      DispatchQueue.main.asyncAfter(deadline: .now() + 15) {
        UIApplication.shared.endBackgroundTask(task)
      }
      let stop = self.sleepEnd
      self.sleepEnd = false
      if stop { self.wantsPlay = false }
      if self.repeatMode == "one" {
        self.load(at: 0)
      } else if !self.step(1) {
        self.ended = true
        self.wantsPlay = false
        self.player.pause()
      }
      self.publish()
    }
  }

  @objc private func songFailed(_ n: Notification) {
    DispatchQueue.main.async {
      guard let it = n.object as? AVPlayerItem, it === self.player.currentItem else { return }
      let e = n.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
      self.fail(e?.localizedDescription ?? "playback stopped")
    }
  }

  /// Calls, alarms and Siri: pause, and carry on afterwards when iOS says that is wanted.
  @objc private func interrupted(_ n: Notification) {
    DispatchQueue.main.async {
      guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
        let type = AVAudioSession.InterruptionType(rawValue: raw)
      else { return }
      // old news about a time when iOS had the app suspended (reason 1), not a call: nothing to pause for
      if n.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt == 1 { return }
      if type == .began {
        self.resumeAfterInterruption = self.wantsPlay
        self.halt()
      } else {
        let o = n.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        if self.resumeAfterInterruption
          && AVAudioSession.InterruptionOptions(rawValue: o).contains(.shouldResume)
        {
          _ = self.resume()
        }
        self.resumeAfterInterruption = false
      }
    }
  }

  /// Headphones unplugged or a Bluetooth device gone: pause instead of playing out loud.
  @objc private func routeChanged(_ n: Notification) {
    DispatchQueue.main.async {
      let raw = n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ?? 0
      if AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable { self.halt() }
    }
  }

  @objc private func servicesReset() {
    DispatchQueue.main.async {
      let pos = self.position
      if self.wantsPlay { self.activate() }
      if !self.items.isEmpty { self.load(at: pos) }
    }
  }

  // MARK: lock screen

  private func nowPlaying() {
    let center = MPNowPlayingInfoCenter.default()
    guard items.indices.contains(index) else {
      center.nowPlayingInfo = nil
      return
    }
    let s = items[index]
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: s.title ?? "",
      MPMediaItemPropertyArtist: s.artist ?? "",
      MPMediaItemPropertyAlbumTitle: s.album ?? "",
      MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
      MPNowPlayingInfoPropertyPlaybackRate: player.timeControlStatus == .playing ? speed : 0,
      MPNowPlayingInfoPropertyDefaultPlaybackRate: speed,
    ]
    if duration > 0 { info[MPMediaItemPropertyPlaybackDuration] = duration }
    if let a = artwork, a.from == s.art { info[MPMediaItemPropertyArtwork] = a.image }
    center.nowPlayingInfo = info
    let c = MPRemoteCommandCenter.shared()
    c.nextTrackCommand.isEnabled = index + 1 < items.count || repeatMode == "all"
    loadArtwork(s.art ?? "")
  }

  private var artworkAsked = ""
  private func loadArtwork(_ from: String) {
    guard !from.isEmpty, from != artworkAsked, let url = address(from) else { return }
    artworkAsked = from
    let show: (Data?) -> Void = { data in
      guard let data = data, let image = UIImage(data: data) else { return }
      DispatchQueue.main.async {
        guard self.artworkAsked == from else { return }
        self.artwork = (from, MPMediaItemArtwork(boundsSize: image.size) { _ in image })
        self.nowPlaying()
      }
    }
    if url.isFileURL {
      DispatchQueue.global(qos: .utility).async { show(try? Data(contentsOf: url)) }
    } else {
      URLSession.shared.dataTask(with: url) { d, _, _ in show(d) }.resume()
    }
  }

  // MARK: state

  private func snapshot(drain: Bool = false) -> JSObject {
    let has = !items.isEmpty && items.indices.contains(index)
    var o: JSObject = [
      "active": has,
      "key": has ? items[index].key : "",
      "playing": has && wantsPlay,
      "buffering": has
        && (waiting || player.timeControlStatus == .waitingToPlayAtSpecifiedRate
          || (wantsPlay && player.currentItem?.status == .unknown)),
      "ended": ended,
      "pos": position,
      "dur": duration,
      "speed": Double(speed),
      "error": problem,
      "sleepLeft": max(0, sleepTimer?.fireDate.timeIntervalSinceNow ?? 0),
      "sleepEnd": sleepEnd,
      "pending": started.count + failed.count,
    ]
    if drain {
      o["started"] = started
      o["failed"] = failed
      started = []
      failed = []
    }
    return o
  }

  private func publish() {
    if ready { nowPlaying() }
    trigger("state", data: snapshot())
  }

  // MARK: commands

  @objc public func setQueue(_ invoke: Invoke) throws {
    let a = try invoke.parseArgs(QueueArgs.self)
    DispatchQueue.main.async {
      guard a.items.indices.contains(a.index) else {
        invoke.reject("The queue is empty")
        return
      }
      self.prepareOnce()
      self.items = a.items
      self.index = a.index
      self.failures = 0
      self.wantsPlay = a.play ?? true
      if self.wantsPlay { self.activate() }
      self.load(at: a.pos ?? 0)
      invoke.resolve(self.snapshot())
    }
  }

  /// Replaces everything around the current song without interrupting it.
  @objc public func updateQueue(_ invoke: Invoke) throws {
    let a = try invoke.parseArgs(QueueArgs.self)
    DispatchQueue.main.async {
      // if the song changed on this side meanwhile, the page hears about it and sends a new update
      if a.items.indices.contains(a.index), self.items.indices.contains(self.index),
        a.items[a.index].url == self.items[self.index].url
      {
        if self.lastStarted == self.items[self.index].key { self.lastStarted = a.items[a.index].key }
        self.items = a.items
        self.index = a.index
        self.nowPlaying()
      }
      invoke.resolve(self.snapshot())
    }
  }

  @objc public func play(_ invoke: Invoke) {
    DispatchQueue.main.async {
      _ = self.resume()
      invoke.resolve(self.snapshot())
    }
  }

  @objc public func pause(_ invoke: Invoke) {
    DispatchQueue.main.async {
      self.halt()
      invoke.resolve(self.snapshot())
    }
  }

  @objc public func stop(_ invoke: Invoke) {
    DispatchQueue.main.async {
      self.wantsPlay = false
      self.player.replaceCurrentItem(with: nil)
      self.items = []
      self.index = 0
      self.publish()
      invoke.resolve(self.snapshot())
    }
  }

  @objc public func seek(_ invoke: Invoke) throws {
    let a = try invoke.parseArgs(SeekArgs.self)
    DispatchQueue.main.async {
      self.go(to: a.pos)
      invoke.resolve(self.snapshot())
    }
  }

  @objc public func setOptions(_ invoke: Invoke) throws {
    let a = try invoke.parseArgs(OptionArgs.self)
    DispatchQueue.main.async {
      if let r = a.repeat { self.repeatMode = r }
      if let v = a.volume { self.player.volume = Float(min(1, max(0, v))) }
      if let s = a.speed {
        self.speed = Float(min(4, max(0.25, s)))
        if self.wantsPlay && self.player.rate != 0 { self.player.rate = self.speed }
      }
      if self.ready { self.nowPlaying() }
      invoke.resolve()
    }
  }

  @objc public func sleep(_ invoke: Invoke) throws {
    let a = try invoke.parseArgs(SleepArgs.self)
    DispatchQueue.main.async {
      self.sleepTimer?.invalidate()
      self.sleepTimer = nil
      self.sleepEnd = a.endOfSong ?? false
      if let s = a.seconds, s > 0 {
        self.sleepTimer = Timer.scheduledTimer(withTimeInterval: s, repeats: false) { [weak self] _ in
          self?.sleepTimer = nil
          self?.halt()
        }
      }
      invoke.resolve(self.snapshot())
    }
  }

  @objc public func state(_ invoke: Invoke) throws {
    let a = try invoke.parseArgs(StateArgs.self)
    DispatchQueue.main.async { invoke.resolve(self.snapshot(drain: !(a.peek ?? false))) }
  }

  /// The page draws behind iOS's bars itself.
  @objc public func bars(_ invoke: Invoke) {
    invoke.resolve()
  }

  /// iOS has no Home-like "send to back"; the page only asks for it on Android.
  @objc public func minimize(_ invoke: Invoke) {
    invoke.resolve()
  }

  // MARK: files

  private func musicDir() throws -> URL {
    try FileManager.default.url(
      for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
  }

  /// Songs copied into Frost's folder with the Files app or a computer.
  @objc public func deviceMusic(_ invoke: Invoke) {
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let known: Set<String> = [
          "mp3", "m4a", "aac", "flac", "wav", "ogg", "oga", "opus", "webm", "aif", "aiff",
        ]
        var paths: [String] = []
        let dir = try self.musicDir()
        let all = FileManager.default.enumerator(
          at: dir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])
        while let f = all?.nextObject() as? URL {
          if known.contains(f.pathExtension.lowercased()) { paths.append(f.path) }
        }
        invoke.resolve(["paths": paths])
      } catch {
        invoke.reject("Couldn't read Frost's folder: \(error.localizedDescription)")
      }
    }
  }

  @objc public func pickAudio(_ invoke: Invoke) throws {
    let a = try invoke.parseArgs(PickArgs.self)
    DispatchQueue.main.async {
      guard self.picking == nil, let top = self.manager.viewController else {
        invoke.reject("The file picker is already open")
        return
      }
      self.picking = invoke
      self.pickingPlaylist = a.playlist ?? false
      let p = UIDocumentPickerViewController(
        forOpeningContentTypes: self.pickingPlaylist ? [.item] : [.audio], asCopy: true)
      p.allowsMultipleSelection = true
      p.delegate = self
      top.present(p, animated: true)
    }
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    picking?.resolve(["paths": [String]()])
    picking = nil
  }

  func documentPicker(_ c: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let invoke = picking else { return }
    picking = nil
    // copies in the app's temporary folder are all a playlist import needs
    if pickingPlaylist {
      invoke.resolve(["paths": urls.map { $0.path }])
      return
    }
    DispatchQueue.global(qos: .userInitiated).async {
      let fm = FileManager.default
      var paths: [String] = []
      var why = ""
      for u in urls {
        do {
          let dir = try self.musicDir()
          var to = dir.appendingPathComponent(u.lastPathComponent)
          var n = 2
          while fm.fileExists(atPath: to.path) && !fm.contentsEqual(atPath: to.path, andPath: u.path) {
            let name = u.deletingPathExtension().lastPathComponent
            to = dir.appendingPathComponent("\(name) (\(n)).\(u.pathExtension)")
            n += 1
          }
          if !fm.fileExists(atPath: to.path) { try fm.moveItem(at: u, to: to) }
          paths.append(to.path)
        } catch {
          why = error.localizedDescription
        }
      }
      if paths.isEmpty && !why.isEmpty {
        invoke.reject("Couldn't copy the files: \(why)")
      } else {
        invoke.resolve(["paths": paths])
      }
    }
  }
}

@_cdecl("init_plugin_frost_player")
func initPlugin() -> Plugin {
  return PlayerPlugin()
}
