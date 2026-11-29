import { ActivityPage } from "#domain/activity"
import { HostSignal, HostStatus } from "#domain/host"
import { SentryAlert, SentryPage } from "#domain/sentry"

const available = (value: number) => HostSignal.cases.Available.make({ value })
const missing = HostSignal.cases.Unavailable.make({ reason: "missing" })

export const hostStatus = HostStatus.make({
  scope: "mounted_host_metrics_and_data_volume",
  now: 2000,
  freshness: "fresh",
  overall: "partial",
  latest: {
    at: 1000,
    memory: {
      totalBytes: available(8 * 1024 ** 3),
      availableBytes: available(2 * 1024 ** 3),
      availableRatio: available(0.25),
    },
    swap: {
      totalBytes: missing,
      usedRatio: missing,
      inPagesPerSecond: missing,
      outPagesPerSecond: missing,
    },
    cpu: {
      usageRatio: HostSignal.cases.Unavailable.make({ reason: "first_sample" }),
      onlineCpus: available(4),
      normalizedLoad: available(1.5),
    },
    pressure: {
      cpuSome: available(0.25),
      memorySome: missing,
      memoryFull: missing,
      ioSome: missing,
      ioFull: missing,
    },
    dataVolume: {
      totalBytes: available(100 * 1024 ** 3),
      availableBytes: available(40 * 1024 ** 3),
      usedRatio: available(0.6),
    },
  },
  dimensions: [{ id: "cpu", phase: "unknown" }],
  historySamples: 1,
  historySpanMs: 0,
})

export const activityCursor = { startedAt: 1000, sequence: 7 }

export const recentActivity = ActivityPage.make({
  turns: [
    {
      id: null,
      sessionId: null,
      origin: null,
      model: null,
      outcome: null,
      startedAt: 1000,
      endedAt: null,
    },
  ],
  next: activityCursor,
})

export const olderActivity = ActivityPage.make({
  turns: [
    {
      id: "turn-older",
      sessionId: "session-older",
      origin: "plugin",
      model: null,
      outcome: "answered",
      startedAt: 500,
      endedAt: 900,
    },
  ],
  next: null,
})

const pendingAlert = SentryAlert.make({
  source: "sentry",
  state: "firing",
  deliveryId: "delivery-pending",
  fingerprint: "org:project:issue",
  organization: "org",
  projectId: "1",
  project: "project",
  issueId: "2",
  eventId: "event-pending",
  observedAt: 1000,
  level: "error",
  environment: "production",
  dispatch: "pending",
})

export const sentryPage = SentryPage.make({
  alerts: [
    pendingAlert,
    SentryAlert.make({
      ...pendingAlert,
      deliveryId: "delivery-scheduled",
      eventId: "event-scheduled",
      dispatch: "scheduled",
    }),
  ],
  next: "delivery-scheduled",
})
