import CryptoKit
import Foundation

enum RecordingCloudError: Error {
    case unavailable, unauthorized, tooLarge, conflict, invalidResponse, notConfigured
}

struct RecordingCloudCredential: Codable, Sendable {
    let deviceID: String
    let token: String
    var approved: Bool
}

struct RecordingCloudPair: Decodable, Sendable {
    let id: String
    let expiresAt: Int64
}

struct RecordingCloudPairStatus: Decodable, Sendable {
    let state: String
}

struct RecordingBackupItem: Sendable {
    let id: String
    let kind: String
    let createdAt: Int64
    let linkedID: String?
    let url: URL
}

struct RecordingCloudReceipt: Decodable, Sendable {
    let id: String
    let sha256: String
    let bytes: Int64
    let backedUpAt: Int64
}

private final class RecordingRedirectPolicy: NSObject, URLSessionTaskDelegate {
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

actor RecordingCloudTransport {
    static let maximumBytes: Int64 = 64 << 20
    private let baseURL: URL
    private let session: URLSession

    init(baseURL: URL) {
        self.baseURL = baseURL
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 600
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        session = URLSession(configuration: configuration, delegate: RecordingRedirectPolicy(), delegateQueue: nil)
    }

    func beginPair(token: String) async throws -> RecordingCloudPair {
        let digest = SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
        let body = try JSONEncoder().encode(PairInput(tokenHash: digest, deviceName: "Chad iPhone"))
        var request = request("v1/pair", method: "POST")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let data = try await send(request)
        let pair = try decode(RecordingCloudPair.self, data)
        guard UUID(uuidString: pair.id) != nil,
              pair.expiresAt > Int64(Date.now.timeIntervalSince1970 * 1_000) else {
            throw RecordingCloudError.invalidResponse
        }
        return pair
    }

    func pairStatus(_ credential: RecordingCloudCredential) async throws -> RecordingCloudPairStatus {
        let data = try await send(request("v1/pair/\(credential.deviceID)/status", method: "POST", credential: credential))
        let status = try decode(RecordingCloudPairStatus.self, data)
        guard ["pending", "approved", "revoked", "expired"].contains(status.state) else {
            throw RecordingCloudError.invalidResponse
        }
        return status
    }

    func revoke(_ credential: RecordingCloudCredential) async throws {
        _ = try await send(request("v1/device", method: "DELETE", credential: credential))
    }

    func upload(_ item: RecordingBackupItem, credential: RecordingCloudCredential) async throws -> RecordingCloudReceipt {
        guard UUID(uuidString: item.id) != nil else { throw RecordingCloudError.invalidResponse }
        let digest = try hashFile(item.url)
        var request = request("v1/recordings/\(item.id)", method: "PUT", credential: credential)
        request.setValue(item.url.pathExtension == "m4a" ? "audio/mp4" : "audio/wav", forHTTPHeaderField: "Content-Type")
        request.setValue(String(digest.bytes), forHTTPHeaderField: "Content-Length")
        request.setValue(digest.sha256, forHTTPHeaderField: "x-chad-recording-sha256")
        request.setValue(item.kind, forHTTPHeaderField: "x-chad-recording-kind")
        request.setValue(String(item.createdAt), forHTTPHeaderField: "x-chad-recording-created-at")
        if let linkedID = item.linkedID {
            request.setValue(linkedID, forHTTPHeaderField: "x-chad-recording-linked-id")
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.upload(for: request, fromFile: item.url)
        } catch {
            throw RecordingCloudError.unavailable
        }
        try validate(response)
        let receipt = try decode(RecordingCloudReceipt.self, data)
        guard receipt.id == item.id, receipt.sha256 == digest.sha256,
              receipt.bytes == digest.bytes, receipt.backedUpAt > 0 else {
            throw RecordingCloudError.invalidResponse
        }
        return receipt
    }

    private struct PairInput: Encodable {
        let tokenHash: String
        let deviceName: String
    }

    private func request(_ path: String, method: String, credential: RecordingCloudCredential? = nil) -> URLRequest {
        var request = URLRequest(url: baseURL.appendingPathComponent(path))
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let credential {
            request.setValue("Bearer \(credential.token)", forHTTPHeaderField: "Authorization")
            request.setValue(credential.deviceID, forHTTPHeaderField: "x-chad-recording-device")
        }
        return request
    }

    private func send(_ request: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw RecordingCloudError.unavailable
        }
        try validate(response)
        guard data.count <= 64 << 10 else { throw RecordingCloudError.invalidResponse }
        return data
    }

    private func validate(_ response: URLResponse) throws {
        guard let response = response as? HTTPURLResponse else { throw RecordingCloudError.invalidResponse }
        switch response.statusCode {
        case 200...299: return
        case 401, 403: throw RecordingCloudError.unauthorized
        case 409: throw RecordingCloudError.conflict
        case 413: throw RecordingCloudError.tooLarge
        default: throw RecordingCloudError.unavailable
        }
    }

    private func decode<Value: Decodable>(_ type: Value.Type, _ data: Data) throws -> Value {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw RecordingCloudError.invalidResponse
        }
    }

    private func hashFile(_ url: URL) throws -> (sha256: String, bytes: Int64) {
        let file: FileHandle
        do {
            file = try FileHandle(forReadingFrom: url)
        } catch {
            throw RecordingCloudError.unavailable
        }
        defer { try? file.close() }
        var hasher = SHA256()
        var bytes: Int64 = 0
        do {
            while let part = try file.read(upToCount: 1 << 20), !part.isEmpty {
                bytes += Int64(part.count)
                guard bytes <= Self.maximumBytes else { throw RecordingCloudError.tooLarge }
                hasher.update(data: part)
            }
        } catch let error as RecordingCloudError {
            throw error
        } catch {
            throw RecordingCloudError.unavailable
        }
        guard bytes > 0 else { throw RecordingCloudError.invalidResponse }
        return (hasher.finalize().map { String(format: "%02x", $0) }.joined(), bytes)
    }
}
