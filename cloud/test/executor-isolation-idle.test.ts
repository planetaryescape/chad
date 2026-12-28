import { expect, it } from "vitest"
import {
  assertTargetAccount,
  assertTargetDatabase,
  IdleInspectionError,
  idleTarget,
  parseIdleReport,
} from "../scripts/executor-isolation-idle-core.ts"

const ok = (rows: ReadonlyArray<unknown>) => ({
  result: [{ success: true, results: rows }],
})

it("fails closed on missing, failed or malformed D1 query evidence and pinned identity mismatch", () => {
  expect(parseIdleReport(ok([]), ok([]))).toEqual({
    machineId: idleTarget.machineId,
    activeAttempts: 0,
    activeRequests: 0,
    attemptCounts: [],
    requestCounts: [],
    idle: true,
  })
  expect(
    parseIdleReport(
      ok([{ state: "Running", count: 1 }]),
      ok([{ state: "Pending", count: 2 }]),
    ),
  ).toMatchObject({
    activeAttempts: 1,
    activeRequests: 2,
    idle: false,
  })
  for (const response of [
    undefined,
    null,
    {},
    { result: undefined },
    { result: [] },
    { result: [{}] },
    { result: [{ success: false, results: [] }] },
    { result: [{ results: [] }] },
    { result: [{ success: true }] },
    { result: [{ success: true, results: null }] },
    { result: [{ success: true, results: "bad" }] },
    {
      result: [
        { success: true, results: [] },
        { success: true, results: [] },
      ],
    },
    {
      result: [{ success: true, results: [{ state: "Running", count: "1" }] }],
    },
    {
      result: [{ success: true, results: [{ state: "Running", count: -1 }] }],
    },
    {
      result: [{ success: true, results: [{ state: "Unknown", count: 0 }] }],
    },
  ]) {
    expect(
      () => parseIdleReport(response, ok([])),
      JSON.stringify(response),
    ).toThrow(IdleInspectionError)
  }
  expect(() => parseIdleReport(ok([]), { result: [] })).toThrow(
    IdleInspectionError,
  )
  expect(() => assertTargetAccount("another-account")).toThrow(
    IdleInspectionError,
  )
  expect(() => assertTargetAccount(idleTarget.accountId)).not.toThrow()
  expect(() =>
    assertTargetDatabase({
      uuid: "00000000-0000-0000-0000-000000000000",
      name: "other",
    }),
  ).toThrow(IdleInspectionError)
  expect(() =>
    assertTargetDatabase({
      uuid: idleTarget.databaseId,
      name: idleTarget.databaseName,
    }),
  ).not.toThrow()
})
