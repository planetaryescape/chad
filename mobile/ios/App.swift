import EffectSwiftUI
import SwiftUI
import UserNotifications

@main
struct ChadApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    private let script = Result {
        guard let url = Bundle.main.url(forResource: "app", withExtension: "js") else {
            throw CocoaError(.fileNoSuchFile)
        }
        return try String(contentsOf: url, encoding: .utf8)
    }

    @MainActor private static let registrations = [Root.registration, StoreBridge.registration]
    @MainActor private static let services = [
        StoreBridge.saveService, StoreBridge.ackService, StoreBridge.readService,
        SyncBridge.requestService, SyncBridge.fileService, SyncBridge.accountService,
    ]

    var body: some Scene {
        WindowGroup {
            switch script {
            case .success(let source):
                EffectSwiftUISurface(script: source, registrations: Self.registrations, services: Self.services)
                    .workspaceSignIn()
            case .failure(let error):
                Text("Cannot load app.js: \(error.localizedDescription)")
            }
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        Telemetry.start()
        #if DEBUG
        WorkspaceKeychain.seedFromEnvironment()
        #endif
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories([Nags.category])
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in
            Task { @MainActor in Nags.schedule(StoreFile.read()) }
        }
        return true
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        Telemetry.count("nag.shown_in_app")
        return [.banner, .sound, .list]
    }

    @MainActor
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let id = response.notification.request.content.userInfo["id"] as? String else { return }
        guard let action = Nags.Action(rawValue: response.actionIdentifier) else {
            Telemetry.count("nag.action", ["action": "opened"])
            return
        }
        Telemetry.count("nag.action", ["action": action.rawValue])
        StoreFile.apply(action, to: id)
        await Nags.scheduleAndWait(StoreFile.read())
        NotificationCenter.default.post(name: StoreFile.changed, object: nil)
    }
}
