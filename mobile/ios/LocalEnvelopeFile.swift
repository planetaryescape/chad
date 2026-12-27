import Foundation

#if os(iOS)
import Darwin
#elseif canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

enum LocalEnvelopeFile {
    static func replaceAtomically(_ url: URL, data: Data) throws {
        let files = FileManager.default
        let directory = url.deletingLastPathComponent()
        do {
            try files.createDirectory(at: directory, withIntermediateDirectories: true)
        } catch {
            throw LocalStoreError.io("cannot create envelope directory: \(error)")
        }
        let temporary = directory.appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).tmp")
        var needsCleanup = true
        do {
            #if os(iOS)
            try data.write(to: temporary, options: [.withoutOverwriting, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: temporary, options: [.withoutOverwriting])
            #endif
            let handle = try FileHandle(forWritingTo: temporary)
            try handle.synchronize()
            try handle.close()
            let outcome = temporary.path.withCString { oldPath in
                url.path.withCString { newPath in
                    rename(oldPath, newPath)
                }
            }
            guard outcome == 0 else {
                throw LocalStoreError.io("rename failed: \(String(cString: strerror(errno)))")
            }
            needsCleanup = false
            try syncDirectory(directory)
            let persisted = try Data(contentsOf: url)
            guard persisted == data else {
                throw LocalStoreError.writeUnverified("renamed envelope differs from written data")
            }
        } catch let error as LocalStoreError {
            if needsCleanup { try? files.removeItem(at: temporary) }
            throw error
        } catch {
            if needsCleanup { try? files.removeItem(at: temporary) }
            throw LocalStoreError.io("\(error)")
        }
    }

    private static func syncDirectory(_ directory: URL) throws {
        let descriptor = directory.path.withCString { open($0, O_RDONLY) }
        guard descriptor >= 0 else {
            throw LocalStoreError.writeUnverified("cannot open envelope directory for sync: \(String(cString: strerror(errno)))")
        }
        defer { close(descriptor) }
        guard fsync(descriptor) == 0 else {
            throw LocalStoreError.writeUnverified("cannot sync envelope directory: \(String(cString: strerror(errno)))")
        }
    }
}
