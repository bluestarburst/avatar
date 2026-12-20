import AppKit
final class VerificationTarget: NSObject {
    private var clicks = 0
    let receipt: URL?
    weak var field: NSTextField?
    weak var window: NSWindow?
    init(receipt: URL?) { self.receipt = receipt }
    func save() {
        guard let receipt else { return }
        let state: [String: Any] = ["version": 1, "pid": ProcessInfo.processInfo.processIdentifier,
            "windowID": window?.windowNumber ?? 0, "bundleID": Bundle.main.bundleIdentifier ?? "",
            "clicks": clicks, "text": field?.stringValue ?? ""]
        do {
            let data = try JSONSerialization.data(withJSONObject: state, options: [.sortedKeys])
            try data.write(to: receipt, options: [.atomic])
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: receipt.path)
        } catch { fputs("Fixture state write failed\n", stderr) }
    }
    @objc func textChanged(_ notification: Notification) { save() }
    @objc func verifyClick(_ sender: NSButton) {
        clicks += 1
        sender.title = "Click verified (\(clicks))"
        save()
    }
}
// An opt-in independent readback of actual AppKit actions, never an input path.
let args = CommandLine.arguments
let receiptPath = args.count == 3 && args[1] == "--receipt" ? args[2] : (Bundle.main.object(forInfoDictionaryKey: "AvatarFixtureReceiptPath") as? String)
let receipt: URL? = receiptPath?.hasPrefix("/") == true ? URL(fileURLWithPath: receiptPath!) : nil
if args.count != 1 && receipt == nil { fputs("Use --receipt <absolute existing-parent path>\n", stderr); exit(2) }
let verificationTarget = VerificationTarget(receipt: receipt)
let app = NSApplication.shared
// A regular app participates in Hermes/CUA list_apps discovery. An accessory
// window can be captured by known name but is absent from that inventory.
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect:NSRect(x:300,y:280,width:640,height:400),styleMask:[.titled,.closable,.miniaturizable],backing:.buffered,defer:false)
window.title = "Assistant native CUA verification"
window.animationBehavior = .none
window.collectionBehavior = [.canJoinAllSpaces,.fullScreenAuxiliary]
window.isReleasedWhenClosed = false
let label = NSTextField(labelWithString:"Hermes computer-use verification fixture")
label.frame = NSRect(x:30,y:280,width:580,height:40)
window.contentView!.addSubview(label)
let button = NSButton(title:"Verification button",target:verificationTarget,action:#selector(VerificationTarget.verifyClick(_:)))
button.frame = NSRect(x:30,y:180,width:240,height:44)
window.contentView!.addSubview(button)
let field = NSTextField(string: "")
field.placeholderString = "Disposable guided input"
field.setAccessibilityLabel("Disposable guided input")
field.frame = NSRect(x:30,y:100,width:500,height:32)
window.contentView!.addSubview(field)
verificationTarget.field = field
verificationTarget.window = window
NotificationCenter.default.addObserver(verificationTarget, selector:#selector(VerificationTarget.textChanged(_:)), name:NSTextField.textDidChangeNotification, object:field)
app.finishLaunching()
window.orderFrontRegardless()
verificationTarget.save()
Timer.scheduledTimer(withTimeInterval:900,repeats:false) { _ in app.terminate(nil) }
app.run()
