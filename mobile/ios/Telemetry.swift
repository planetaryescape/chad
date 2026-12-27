import Foundation
import Sentry

/// Nothing the owner typed may leave the phone: send fixed names, flags and counts only.
enum Telemetry {
    static func start() {
        guard let dsn = Bundle.main.object(forInfoDictionaryKey: "SentryDSN") as? String, !dsn.isEmpty else { return }
        SentrySDK.start { options in
            options.dsn = dsn
            #if targetEnvironment(simulator)
            options.environment = "simulator"
            #else
            options.environment = "device"
            #endif
            options.tracesSampleRate = 1
            options.sendDefaultPii = false
            // UI breadcrumbs and interaction spans can carry accessibility labels, which hold reminder titles.
            options.enableAutoBreadcrumbTracking = false
            options.enableUserInteractionTracing = false
            options.attachScreenshot = false
            options.attachViewHierarchy = false
        }
    }

    static func count(_ key: String, _ attributes: [String: any SentryAttributeValue] = [:]) {
        SentrySDK.metrics.count(key: key, value: 1, attributes: attributes)
    }

    static func gauge(_ key: String, _ value: Int) {
        SentrySDK.metrics.gauge(key: key, value: Double(value))
    }

    static func distribution(_ key: String, _ value: Double, unit: SentryUnit? = nil) {
        SentrySDK.metrics.distribution(key: key, value: value, unit: unit)
    }

    static func failure(_ operation: String, _ error: (any Error)? = nil) {
        let cause = error.map { $0 as NSError }
        SentrySDK.logger.error("Operation failed", attributes: ["operation": operation])
        SentrySDK.capture(error: NSError(
            domain: "chad.\(operation)",
            code: cause?.code ?? 0,
            userInfo: cause.map { [NSLocalizedDescriptionKey: "\($0.domain) \($0.code)"] } ?? [:]
        ))
    }

    static func traced<T>(_ operation: String, _ work: () throws -> T) throws -> T {
        let transaction = SentrySDK.startTransaction(name: operation, operation: operation)
        let started = ContinuousClock.now
        defer {
            distribution("\(operation).duration", (ContinuousClock.now - started) / .milliseconds(1), unit: .millisecond)
        }
        do {
            let result = try work()
            transaction.finish()
            return result
        } catch {
            transaction.finish(status: .internalError)
            failure(operation, error)
            throw error
        }
    }
}
