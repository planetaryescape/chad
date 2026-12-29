import EffectSwiftUI
import Foundation
import Security
import SwiftUI

/// The Workspace client key this phone syncs with, the Worker it syncs to and the
/// Cloudflare Access service token in front of it. It stays in the Keychain and in Swift;
/// the app's JavaScript sees only the client ID, which names this phone's sync actor.
struct WorkspaceCredential: Codable, Sendable, Equatable {
    let url: String
    let clientId: String
    let token: String
    let accessClientId: String?
    let accessClientSecret: String?

    var baseURL: URL? {
        guard let url = URL(string: url), let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil
        else { return nil }
        // Plain HTTP only reaches a development server on this machine.
        guard url.scheme == "https" || (url.scheme == "http" && ["127.0.0.1", "localhost"].contains(host))
        else { return nil }
        return url
    }

    var valid: Bool {
        baseURL != nil && !clientId.isEmpty && !token.isEmpty
            && (accessClientId?.isEmpty ?? true) == (accessClientSecret?.isEmpty ?? true)
    }
}

enum WorkspaceKeychain {
    private static let query: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword,
        kSecAttrService: "dev.planetaryescape.chad.workspace",
        kSecAttrAccount: "workspace",
    ]

    static func read() throws -> WorkspaceCredential? {
        var lookup = query
        lookup[kSecReturnData] = true
        lookup[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw URLError(.userAuthenticationRequired) }
        return try JSONDecoder().decode(WorkspaceCredential.self, from: data)
    }

    static func save(_ credential: WorkspaceCredential) throws {
        let changes: [CFString: Any] = [
            kSecValueData: try JSONEncoder().encode(credential),
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(query as CFDictionary, changes as CFDictionary)
        if status == errSecItemNotFound {
            var item = query
            for (key, value) in changes { item[key] = value }
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw URLError(.cannotCreateFile) }
        } else if status != errSecSuccess {
            throw URLError(.cannotWriteToFile)
        }
    }

    #if DEBUG
    /// Development builds accept a key at launch, for a simulator against a local server.
    static func seedFromEnvironment() {
        let environment = ProcessInfo.processInfo.environment
        guard let url = environment["CHAD_WORKSPACE_URL"],
              let clientId = environment["CHAD_WORKSPACE_CLIENT_ID"],
              let token = environment["CHAD_WORKSPACE_TOKEN"] else { return }
        try? save(WorkspaceCredential(
            url: url, clientId: clientId, token: token, accessClientId: nil, accessClientSecret: nil
        ))
    }
    #endif

    static func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw URLError(.cannotRemoveFile) }
    }
}

private final class RefuseRedirects: NSObject, URLSessionTaskDelegate {
    // A redirect here is an Access login page or a misconfigured host, never a sync reply.
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

/// Signs this phone in from the link in the QR code that
/// `cloud/scripts/provision-phone-client.ts` shows: `chad://workspace-sync#<base64url JSON>`.
/// The secret is in the fragment, so no server ever receives the link itself.
@MainActor
final class WorkspaceAccount: ObservableObject {
    static let shared = WorkspaceAccount()

    @Published private(set) var current: WorkspaceCredential?
    /// A sign-in link waiting for the owner to confirm it.
    @Published var pending: WorkspaceCredential?
    @Published private(set) var error = ""

    private init() { current = try? WorkspaceKeychain.read() }

    var host: String { current?.baseURL?.host ?? "" }

    func open(_ link: URL) {
        guard link.scheme == "chad", link.host == "workspace-sync" else { return }
        var text = (link.fragment ?? "").replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        text += String(repeating: "=", count: (4 - text.count % 4) % 4)
        guard let data = Data(base64Encoded: text),
              let credential = try? JSONDecoder().decode(WorkspaceCredential.self, from: data),
              credential.valid
        else {
            error = "This sign-in code is not valid. Make a new one on your computer."
            return
        }
        error = ""
        pending = credential
    }

    func confirm() {
        guard let credential = pending else { return }
        pending = nil
        do {
            try WorkspaceKeychain.save(credential)
            current = credential
            error = ""
        } catch {
            self.error = "This phone could not save the sign-in. Try the code again."
            Telemetry.failure("sync.sign_in", error)
        }
        NotificationCenter.default.post(name: StoreFile.changed, object: nil)
    }

    /// Stops syncing. Reminders and notes stay on this phone.
    func disconnect() {
        do {
            try WorkspaceKeychain.clear()
            current = nil
        } catch {
            self.error = "This phone could not remove its sign-in."
            Telemetry.failure("sync.sign_out", error)
        }
        NotificationCenter.default.post(name: StoreFile.changed, object: nil)
    }
}

struct WorkspaceSyncSection: View {
    @ObservedObject private var account = WorkspaceAccount.shared
    @State private var recoveryExport: String?
    @State private var recoveryError = ""

    var body: some View {
        Section("Sync") {
            if let current = account.current {
                LabeledContent("Connected to", value: account.host)
                LabeledContent("This phone", value: current.clientId)
                Text("Reminders and notes sync with the web board while Chad is open.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Button("Disconnect This Phone", role: .destructive) { account.disconnect() }
            } else {
                Text("Not connected. On your computer, run the phone sign-in script, then scan its QR code with the Camera app.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if !account.error.isEmpty {
                Text(account.error).font(.footnote).foregroundStyle(.red)
            }
            Button("Export Recovery Copies") {
                recoveryExport = nil
                do {
                    recoveryExport = try SyncBridge.exportRecovery()
                    recoveryError = ""
                } catch {
                    recoveryError = "Recovery files could not be read. Nothing was removed."
                }
            }
            if let recoveryExport {
                ShareLink("Share Recovery Export", item: recoveryExport)
                Text("Contains private task and note text, retained commands and displaced phone copies. Some may already be synced. Save the export somewhere private, compare it with the cloud and manually copy only the edits you want to keep. Exporting never sends commands or clears these files.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if !recoveryError.isEmpty {
                Text(recoveryError).font(.footnote).foregroundStyle(.red)
            }
        }
    }
}

extension View {
    /// Accepts sign-in links and asks before replacing where this phone syncs.
    func workspaceSignIn() -> some View {
        modifier(WorkspaceSignIn())
    }
}

private struct WorkspaceSignIn: ViewModifier {
    @ObservedObject private var account = WorkspaceAccount.shared

    func body(content: Content) -> some View {
        content
            .onOpenURL { account.open($0) }
            .alert(
                account.current == nil ? "Connect This Phone?" : "Replace This Phone's Connection?",
                isPresented: Binding(get: { account.pending != nil }, set: { if !$0 { account.pending = nil } }),
                presenting: account.pending
            ) { _ in
                Button("Connect") { account.confirm() }
                Button("Cancel", role: .cancel) { account.pending = nil }
            } message: { credential in
                Text("Reminders and notes on this phone will sync with \(credential.baseURL?.host ?? "") as \(credential.clientId). Only continue if you made this code yourself.")
            }
    }
}

enum SyncBridge {
    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 30
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        return URLSession(configuration: configuration, delegate: RefuseRedirects(), delegateQueue: nil)
    }()

    private static var folder: URL { URL.applicationSupportDirectory.appending(path: "sync") }
    private static let names = Set(["journal-tasks", "journal-notes", "snapshot-tasks", "snapshot-notes", "recovery-local"])

    /// A read-only, owner-requested export. Raw file text also preserves damaged
    /// JSON for manual recovery. Credentials are never included. No replay path.
    @MainActor static func exportRecovery() throws -> String {
        var files: [String: String] = [:]
        for name in names.sorted() {
            let url = folder.appending(path: "\(name).json")
            if FileManager.default.fileExists(atPath: url.path) {
                files["\(name).json"] = try String(contentsOf: url, encoding: .utf8)
            }
        }
        if FileManager.default.fileExists(atPath: StoreFile.url.path) {
            files["store.json"] = try String(contentsOf: StoreFile.url, encoding: .utf8)
        }
        let data = try JSONSerialization.data(withJSONObject: ["format": 1, "files": files], options: [.prettyPrinted, .sortedKeys])
        return String(decoding: data, as: UTF8.self)
    }

    private struct RequestInput: Decodable {
        let kind: String
        let body: String
    }
    private struct RequestOutput: Encodable {
        let status: Int
        let body: String
    }
    private struct FileInput: Decodable {
        let name: String
        let write: String?
    }
    private struct FileOutput: Encodable { let json: String? }
    private struct AccountInput: Decodable {}
    private struct AccountOutput: Encodable { let clientId: String? }

    @MainActor static let requestService = NativeServiceRegistration(name: "SyncRequest") { (input: RequestInput) in
        guard input.kind == "tasks" || input.kind == "notes" else { throw URLError(.badURL) }
        guard let credential = try WorkspaceKeychain.read(), let base = credential.baseURL else {
            return RequestOutput(status: 401, body: "")
        }
        var request = URLRequest(url: base.appending(path: "api/sync/\(input.kind)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(credential.token)", forHTTPHeaderField: "Authorization")
        request.setValue(credential.clientId, forHTTPHeaderField: "X-Chad-Client-Id")
        if let id = credential.accessClientId, let secret = credential.accessClientSecret {
            request.setValue(id, forHTTPHeaderField: "CF-Access-Client-Id")
            request.setValue(secret, forHTTPHeaderField: "CF-Access-Client-Secret")
        }
        request.httpBody = Data(input.body.utf8)
        let data: Data, response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            Telemetry.failure("sync.request", error)
            throw error
        }
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return RequestOutput(status: http.statusCode, body: String(decoding: data, as: UTF8.self))
    }

    /// One whole file per journal or snapshot, replaced atomically; an empty write removes it.
    @MainActor static let fileService = NativeServiceRegistration(name: "SyncFile") { (input: FileInput) in
        guard names.contains(input.name) else { throw URLError(.badURL) }
        let url = folder.appending(path: "\(input.name).json")
        if let json = input.write {
            if json.isEmpty {
                if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
            } else {
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                try Data(json.utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            }
            return FileOutput(json: json.isEmpty ? nil : json)
        }
        guard FileManager.default.fileExists(atPath: url.path) else { return FileOutput(json: nil) }
        return FileOutput(json: try String(contentsOf: url, encoding: .utf8))
    }

    @MainActor static let accountService = NativeServiceRegistration(name: "SyncAccount") { (_: AccountInput) in
        AccountOutput(clientId: try WorkspaceKeychain.read()?.clientId)
    }
}
