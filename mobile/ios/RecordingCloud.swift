import AuthenticationServices
import Combine
import Foundation
import UIKit

@MainActor
final class RecordingCloud: NSObject, ObservableObject, ASWebAuthenticationPresentationContextProviding {
    static let shared = RecordingCloud()
    @Published private(set) var connected = false
    @Published private(set) var busy = false
    @Published private(set) var status = ""
    @Published private(set) var pairingCode = ""
    private let transport: RecordingCloudTransport?
    private let approvalURL: URL?
    private let account: String?
    private var credential: RecordingCloudCredential?
    private var browser: ASWebAuthenticationSession?
    private var job: Task<Void, Never>?
    private var subscription: AnyCancellable?

    var configured: Bool { transport != nil && approvalURL != nil }

    private override init() {
        let cloudURL = Self.configuredURL("ChadRecordingCloudURL")
        approvalURL = Self.configuredURL("ChadRecordingApprovalURL")
        transport = cloudURL.map { RecordingCloudTransport(baseURL: $0) }
        account = cloudURL?.absoluteString
        super.init()
        if let account {
            do {
                credential = try RecordingCloudKeychain.read(account: account)
                connected = credential?.approved == true
            } catch {
                status = "Saved cloud access could not be read. Recordings remain on this phone."
            }
        }
        subscription = RecordingLibrary.shared.$recordings.sink { [weak self] _ in
            self?.scheduleSync()
        }
    }

    func connect() {
        guard configured, !busy, !connected else { return }
        busy = true
        status = "Preparing private backup access."
        job = Task { [weak self] in
            guard let self, let transport, let approvalURL, let account else { return }
            defer { busy = false }
            do {
                let token = try RecordingCloudKeychain.makeToken()
                let pair = try await transport.beginPair(token: token)
                guard !Task.isCancelled else { return }
                let pending = RecordingCloudCredential(deviceID: pair.id, token: token, approved: false)
                try RecordingCloudKeychain.save(pending, account: account)
                credential = pending
                pairingCode = pair.id.replacingOccurrences(of: "-", with: "").prefix(8).uppercased()
                var components = URLComponents(url: approvalURL.appendingPathComponent("recordings/connect"), resolvingAgainstBaseURL: false)
                components?.queryItems = [URLQueryItem(name: "pair", value: pair.id)]
                guard let url = components?.url else { throw RecordingCloudError.notConfigured }
                status = "Approve this phone in your browser. Check that the codes match."
                try await authorize(url, pairID: pair.id)
                let state = try await transport.pairStatus(pending)
                guard state.state == "approved" else { throw RecordingCloudError.unauthorized }
                var approved = pending
                approved.approved = true
                try RecordingCloudKeychain.save(approved, account: account)
                credential = approved
                connected = true
                pairingCode = ""
                status = "Private recording backup connected."
            } catch {
                if !Task.isCancelled { status = message(for: error) }
            }
            busy = false
            if connected { await syncNow() }
        }
    }

    func resume() {
        guard !busy else { return }
        if credential != nil {
            checkPendingApproval()
        }
    }

    func syncNow(retryFailures: Bool = true) async {
        guard !busy, connected, let credential, credential.approved, let transport else { return }
        busy = true
        defer { busy = false }
        let library = RecordingLibrary.shared
        library.refresh()
        let missing = library.recordings.filter { $0.backup == nil }
        let pending = missing.filter {
            retryFailures || ($0.backupFailure != .tooLarge && $0.backupFailure != .conflict)
        }
        if missing.isEmpty {
            status = "All saved recordings are backed up."
            return
        }
        var attempted: Set<String> = []
        do {
            for recording in pending {
                try Task.checkCancellation()
                attempted.insert(recording.id)
                status = "Backing up recording. The local original is kept."
                try library.markBackupPending(id: recording.id)
                let item = RecordingBackupItem(
                    id: recording.id,
                    kind: recording.kind.rawValue,
                    createdAt: Int64(recording.createdAt * 1_000),
                    linkedID: recording.linkedID,
                    url: try library.playbackURL(for: recording)
                )
                let receipt: RecordingCloudReceipt
                do {
                    receipt = try await transport.upload(item, credential: credential)
                } catch RecordingCloudError.tooLarge {
                    try library.markBackupPending(id: recording.id, failure: .tooLarge)
                    continue
                } catch RecordingCloudError.conflict {
                    try library.markBackupPending(id: recording.id, failure: .conflict)
                    continue
                }
                try library.markBackedUp(
                    id: recording.id,
                    backup: RecordingBackup(sha256: receipt.sha256, bytes: receipt.bytes, backedUpAt: receipt.backedUpAt)
                )
            }
            let remaining = library.recordings.filter { $0.backup == nil }
            status = remaining.isEmpty
                ? "Saved recordings are backed up. Local originals are kept."
                : "Some recordings remain local. Open a recording for its backup status."
            if remaining.contains(where: { !attempted.contains($0.id) && $0.backupFailure == nil }) {
                busy = false
                scheduleSync()
            }
        } catch {
            if case RecordingCloudError.unauthorized = error { connected = false }
            if !Task.isCancelled { status = message(for: error) }
        }
    }

    func disconnect() {
        guard !busy, let credential, let transport, let account else { return }
        busy = true
        job = Task { [weak self] in
            guard let self else { return }
            defer { busy = false }
            do {
                try await transport.revoke(credential)
                try RecordingCloudKeychain.clear(account: account)
                self.credential = nil
                connected = false
                status = "Phone access revoked. Local recordings and existing cloud backups are kept."
            } catch {
                status = "Access could not be revoked. Try again when connected."
            }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }

    private func scheduleSync() {
        guard connected, !busy else { return }
        job = Task { [weak self] in await self?.syncNow(retryFailures: false) }
    }

    private func checkPendingApproval() {
        guard let credential, let transport, let account else { return }
        busy = true
        job = Task { [weak self] in
            guard let self else { return }
            defer { busy = false }
            do {
                let state = try await transport.pairStatus(credential)
                if state.state == "approved" {
                    var approved = credential
                    approved.approved = true
                    try RecordingCloudKeychain.save(approved, account: account)
                    self.credential = approved
                    connected = true
                    status = "Private recording backup connected."
                    busy = false
                    await syncNow(retryFailures: false)
                } else if state.state == "revoked" || state.state == "expired" {
                    connected = false
                    status = "Phone access has expired or was revoked. Reconnect to resume backup."
                }
            } catch {
                status = "Cloud access needs attention. Local recordings are kept."
            }
        }
    }

    private func authorize(_ url: URL, pairID: String) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            var completed = false
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "chad-recordings") { [weak self] callback, _ in
                Task { @MainActor in
                    guard !completed else { return }
                    completed = true
                    self?.browser = nil
                    guard let callback, callback.scheme == "chad-recordings", callback.host == "connected",
                          URLComponents(url: callback, resolvingAgainstBaseURL: false)?
                            .queryItems?.first(where: { $0.name == "pair" })?.value == pairID else {
                        continuation.resume(throwing: RecordingCloudError.unauthorized)
                        return
                    }
                    continuation.resume()
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            browser = session
            if !session.start() {
                guard !completed else { return }
                completed = true
                browser = nil
                continuation.resume(throwing: RecordingCloudError.unavailable)
            }
        }
    }

    private static func configuredURL(_ key: String) -> URL? {
        guard let text = Bundle.main.object(forInfoDictionaryKey: key) as? String,
              let url = URL(string: text), url.scheme == "https", url.host != nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else { return nil }
        return url
    }

    private func message(for error: any Error) -> String {
        switch error {
        case RecordingCloudError.unauthorized:
            "Cloud authorization was not completed or access was revoked. Local recordings are kept."
        case RecordingCloudError.tooLarge:
            "This recording exceeds the 64 MiB cloud upload limit. The original is kept on this phone."
        case RecordingCloudError.conflict:
            "A different cloud recording already uses this ID. Neither version was replaced."
        default:
            "Cloud backup could not be verified. Local recordings are kept; retry when connected."
        }
    }
}
