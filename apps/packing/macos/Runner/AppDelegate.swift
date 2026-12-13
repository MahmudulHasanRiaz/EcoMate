import Cocoa
import FlutterMacOS

@main
class AppDelegate: FlutterAppDelegate {
  override func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return true
  }

  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
    return true
  }

  // Cmd+Q gets the same pending-sync warning as the close button:
  // windowShouldClose is not called on quit, so ask Dart here and
  // reply when the user decides.
  override func applicationShouldTerminate(
    _ sender: NSApplication
  ) -> NSApplication.TerminateReply {
    guard
      let window = NSApp.windows.first(where: { $0 is MainFlutterWindow })
        as? MainFlutterWindow
    else {
      return .terminateNow
    }
    window.confirmClose { allowed in
      NSApp.reply(toApplicationShouldTerminate: allowed)
    }
    return .terminateLater
  }
}
