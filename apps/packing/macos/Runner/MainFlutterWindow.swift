import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow {
  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    // Parity with Windows: 800x560 minimum so every control stays
    // reachable; default frame comes from the xib.
    self.contentMinSize = NSSize(width: 800, height: 560)
    // Default above the 900px desktop breakpoint (xib ships 800x600,
    // which would open in the narrow bottom-nav shell).
    if self.frame.width < 1100 {
      self.setContentSize(NSSize(width: 1280, height: 720))
    }
    let windowFrame = self.frame
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)

    RegisterGeneratedPlugins(registry: flutterViewController)

    super.awakeFromNib()
  }
}
