import EffectSwiftUI
import Foundation
import Security

/// The Workspace client key this phone syncs with. It stays in the Keychain and in Swift;
/// the app's JavaScript sees only the client ID, which names this phone's sync actor.
struct WorkspaceCredential: Codable, Sendable {
    let clientId: String
    let token: String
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
        guard let clientId = environment["CHAD_WORKSPACE_CLIENT_ID"],
              let token = environment["CHAD_WORKSPACE_TOKEN"] else { return }
        try? save(WorkspaceCredential(clientId: clientId, token: token))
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

enum SyncBridge {
    static var baseURL: URL? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: "ChadWorkspaceURL") as? String,
              let url = URL(string: value), let host = url.host, !host.isEmpty
        else { return nil }
        // Plain HTTP only reaches a development server on this machine.
        guard url.scheme == "https" || (url.scheme == "http" && ["127.0.0.1", "localhost"].contains(host))
        else { return nil }
        return url
    }

    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 30
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        return URLSession(configuration: configuration, delegate: RefuseRedirects(), delegateQueue: nil)
    }()

    private static var folder: URL { URL.applicationSupportDirectory.appending(path: "sync") }
    private static let names = Set(["journal-tasks", "journal-notes", "snapshot-tasks", "snapshot-notes"])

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
        guard let base = baseURL, let credential = try WorkspaceKeychain.read() else {
            return RequestOutput(status: 401, body: "")
        }
        var request = URLRequest(url: base.appending(path: "api/sync/\(input.kind)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(credential.token)", forHTTPHeaderField: "Authorization")
        request.setValue(credential.clientId, forHTTPHeaderField: "X-Chad-Client-Id")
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
