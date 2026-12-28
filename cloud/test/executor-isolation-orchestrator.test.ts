import { expect, it } from "vitest"
import {
  createCandidateArgs,
  verifyCandidate,
  type ContainerSnapshot,
} from "../scripts/executor-isolation-orchestrator.ts"

const secret = "ORCHESTRATOR_SECRET_SENTINEL"

const original: ContainerSnapshot = {
  id: "original-container-id",
  name: "chad-desktop-20261129",
  image: "immutable-image-sha256",
  user: "node",
  workdir: "/data",
  hostname: "28d792329d5a",
  running: false,
  networkMode: "pasta",
  ipcMode: "shareable",
  pidMode: "private",
  binds: ["chad-cloud-data-20261220:/data:rprivate,nosuid,nodev,rbind"],
  ports: {
    "8789/tcp": [{ HostIp: "127.0.0.1", HostPort: "4101" }],
  },
  ulimits: [{ Name: "RLIMIT_NOFILE", Soft: 524288, Hard: 524288 }],
  idMappings: { UidMap: ["0:1:1000", "1000:0:1"], GidMap: ["0:1:100"] },
  capAdd: [],
  capDrop: [],
  securityOpt: [],
  autoRemove: false,
  restartPolicy: "no",
  privileged: false,
  env: [
    { key: "CHAD_CLOUD_MACHINE_TOKEN", value: secret },
    { key: "CHAD_CLOUD_URL", value: "https://chad.local.pxp.sh" },
    { key: "HOME", value: "/data/home" },
  ],
}

it("builds secret-free candidate args with fixed immutable image, read-only gate mount and typed env stdin", () => {
  const { args, envFile } = createCandidateArgs({
    original,
    name: "chad-desktop-20261129",
    hostDir: "/home/guidefari/.local/state/chad-isolation",
  })
  const argText = args.join(" ")
  expect(argText).not.toContain(secret)
  expect(args).toContain("--env-file")
  expect(args).toContain("/dev/stdin")
  expect(args).toContain("--cap-drop")
  expect(args).toContain("ALL")
  expect(args).toContain("no-new-privileges:true")
  expect(args).toContain("/usr/local/bin/node")
  expect(args).toContain("/run/chad-isolation/gate.js")
  expect(args).toContain("/usr/bin/tini")
  expect(args).toContain("--hostname")
  expect(args).toContain("28d792329d5a")
  expect(args).toContain("immutable-image-sha256")
  expect(argText).toContain(
    "/home/guidefari/.local/state/chad-isolation:/run/chad-isolation:ro",
  )
  expect(argText).toContain("127.0.0.1:4101:8789/tcp")
  expect(argText).not.toContain("keep-id,")
  expect(envFile).toContain("CHAD_CLOUD_URL=https://chad.local.pxp.sh:18443\n")
  expect(envFile).toContain(`CHAD_CLOUD_MACHINE_TOKEN=${secret}\n`)

  const candidate: ContainerSnapshot = {
    ...original,
    id: "candidate-id",
    binds: [
      ...original.binds,
      "/home/guidefari/.local/state/chad-isolation:/run/chad-isolation:ro",
    ],
    capDrop: ["ALL"],
    securityOpt: ["no-new-privileges:true"],
  }
  expect(() =>
    verifyCandidate(
      original,
      candidate,
      "/home/guidefari/.local/state/chad-isolation",
    ),
  ).not.toThrow()
  expect(() =>
    verifyCandidate(
      original,
      { ...candidate, image: "other-image" },
      "/home/guidefari/.local/state/chad-isolation",
    ),
  ).toThrow()
  expect(() =>
    verifyCandidate(
      original,
      { ...candidate, hostname: "other-hostname" },
      "/home/guidefari/.local/state/chad-isolation",
    ),
  ).toThrow()
  expect(() =>
    verifyCandidate(
      original,
      {
        ...candidate,
        binds: [
          ...original.binds,
          "/home/guidefari/.local/state/chad-isolation:/run/chad-isolation",
        ],
      },
      "/home/guidefari/.local/state/chad-isolation",
    ),
  ).toThrow()
  expect(() =>
    verifyCandidate(
      original,
      { ...candidate, capDrop: [] },
      "/home/guidefari/.local/state/chad-isolation",
    ),
  ).toThrow()
  expect(() =>
    verifyCandidate(
      original,
      { ...candidate, idMappings: { UidMap: ["0:1:1"] } },
      "/home/guidefari/.local/state/chad-isolation",
    ),
  ).toThrow()
})
