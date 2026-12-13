import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow, NSWindowDelegate {
  // Dart close guard channel (lib/app/desktop_close_guard.dart).
  private var windowChannel: FlutterMethodChannel?
  private var closeConfirmed = false
  private var closeConfirmInFlight = false

  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    // Parity with Windows: 800x560 minimum so every control stays
    // reachable; default frame comes from the xib.
    self.contentMinSize = NSSize(width: 800, height: 560)

    // Window frame restore (Build 11): AppKit's built-in frame
    // autosave persists size/position in user defaults and restores
    // it clamped to a visible screen. Only apply the 1280x720
    // default (above the 900px desktop breakpoint; the xib ships
    // 800x600, which would open in the narrow bottom-nav shell) when
    // no saved frame exists yet — never override a restored frame.
    let autosaveName = "EcoMateMainWindow"
    let hasSavedFrame =
      UserDefaults.standard.string(forKey: "NSWindow Frame \(autosaveName)")
      != nil
    if !hasSavedFrame && self.frame.width < 1100 {
      self.setContentSize(NSSize(width: 1280, height: 720))
    }
    let windowFrame = self.frame
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)
    self.setFrameAutosaveName(autosaveName)
    clampFrameToVisibleScreen()

    RegisterGeneratedPlugins(registry: flutterViewController)

    // Close-with-pending-sync guard: ask Dart before closing.
    windowChannel = FlutterMethodChannel(
      name: "ecomate/window",
      binaryMessenger: flutterViewController.engine.binaryMessenger)
    self.delegate = self

    super.awakeFromNib()
  }

  /// Keep the restored frame on a visible screen and at/above the
  /// 800x560 minimum (monitor unplugged, resolution changed, …).
  private func clampFrameToVisibleScreen() {
    guard let screen = self.screen ?? NSScreen.main else { return }
    let visible = screen.visibleFrame
    var frame = self.frame
    frame.size.width = min(max(frame.size.width, 800), visible.width)
    frame.size.height = min(max(frame.size.height, 560), visible.height)
    frame.origin.x = min(
      max(frame.origin.x, visible.minX), visible.maxX - frame.size.width)
    frame.origin.y = min(
      max(frame.origin.y, visible.minY), visible.maxY - frame.size.height)
    if frame != self.frame {
      self.setFrame(frame, display: true)
    }
  }

  /// Ask Dart whether the window may close (pending-sync warning).
  /// Completion true = close now. A second close attempt while the
  /// dialog is up force-closes (escape hatch if Dart ever hangs).
  func confirmClose(completion: @escaping (Bool) -> Void) {
    if closeConfirmed {
      completion(true)
      return
    }
    if closeConfirmInFlight {
      closeConfirmed = true
      completion(true)
      return
    }
    guard let channel = windowChannel else {
      completion(true)
      return
    }
    closeConfirmInFlight = true
    channel.invokeMethod("confirmClose", arguments: nil) {
      [weak self] result in
      guard let self = self else {
        completion(true)
        return
      }
      self.closeConfirmInFlight = false
      if let allowed = result as? Bool {
        if allowed {
          self.closeConfirmed = true
        }
        completion(allowed)
      } else {
        // Dart side missing/errored (FlutterError, not-implemented,
        // nil): never trap the user in the app.
        self.closeConfirmed = true
        completion(true)
      }
    }
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    if closeConfirmed {
      return true
    }
    confirmClose { [weak self] allowed in
      if allowed {
        self?.performClose(nil)
      }
    }
    return false
  }
}
