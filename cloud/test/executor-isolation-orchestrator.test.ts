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
  createCommand: ["podman", "create", "--name", "chad-desktop-20261129"],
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

  const normalizedDropAll = [
    "CAP_CHOWN",
    "CAP_DAC_OVERRIDE",
    "CAP_FOWNER",
    "CAP_FSETID",
    "CAP_KILL",
    "CAP_NET_BIND_SERVICE",
    "CAP_SETFCAP",
    "CAP_SETGID",
    "CAP_SETPCAP",
    "CAP_SETUID",
    "CAP_SYS_CHROOT",
  ]
  const candidateCommand = [
    "podman",
    "create",
    "--name",
    "chad-desktop-20261129",
    "--security-opt",
    "no-new-privileges:true",
    "--cap-drop",
    "ALL",
    "--env-file",
    "/dev/stdin",
    "--hostname",
    "28d792329d5a",
  ]
  const candidate: ContainerSnapshot = {
    ...original,
    id: "candidate-id",
    binds: [
      ...original.binds,
      "/home/guidefari/.local/state/chad-isolation:/run/chad-isolation:ro",
    ],
    capDrop: normalizedDropAll,
    securityOpt: ["no-new-privileges"],
    createCommand: candidateCommand,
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

it("accepts captured Podman normalization for capability drop, no-new-privileges and env-file stdin while rejecting weakened metadata", () => {
  const hostDir = "/home/guidefari/.local/state/chad-isolation"
  const normalizedDropAll = [
    "CAP_CHOWN",
    "CAP_DAC_OVERRIDE",
    "CAP_FOWNER",
    "CAP_FSETID",
    "CAP_KILL",
    "CAP_NET_BIND_SERVICE",
    "CAP_SETFCAP",
    "CAP_SETGID",
    "CAP_SETPCAP",
    "CAP_SETUID",
    "CAP_SYS_CHROOT",
  ]
  const baseCommand = [
    "podman",
    "create",
    "--name",
    "chad-desktop-20261129",
    "--security-opt",
    "no-new-privileges:true",
    "--cap-drop",
    "ALL",
    "--env-file",
    "/dev/stdin",
  ]
  const candidate: ContainerSnapshot = {
    ...original,
    id: "candidate-id",
    binds: [...original.binds, `${hostDir}:/run/chad-isolation:ro`],
    capDrop: normalizedDropAll,
    securityOpt: ["no-new-privileges"],
    createCommand: baseCommand,
  }
  expect(() => verifyCandidate(original, candidate, hostDir)).not.toThrow()
  expect(() =>
    verifyCandidate(
      original,
      {
        ...candidate,
        binds: [
          ...original.binds,
          `${hostDir}:/run/chad-isolation:ro,rprivate,rbind`,
        ],
      },
      hostDir,
    ),
  ).not.toThrow()
  expect(() =>
    verifyCandidate(
      original,
      { ...candidate, securityOpt: ["no-new-privileges:true"] },
      hostDir,
    ),
  ).not.toThrow()
  for (const weakened of [
    {
      ...candidate,
      binds: [
        ...original.binds,
        `${hostDir}:/run/chad-isolation:rw,rprivate,rbind`,
      ],
    },
    {
      ...candidate,
      binds: [...original.binds, `${hostDir}:/run/other:ro,rprivate,rbind`],
    },
    { ...candidate, securityOpt: ["no-new-privileges:false"] },
    { ...candidate, capDrop: normalizedDropAll.slice(1) },
    { ...candidate, capAdd: ["CAP_NET_ADMIN"] },
    {
      ...candidate,
      createCommand: baseCommand.filter((token) => token !== "ALL"),
    },
    {
      ...candidate,
      createCommand: [...baseCommand, "--cap-add", "NET_ADMIN"],
    },
    {
      ...candidate,
      createCommand: [
        ...baseCommand,
        "--env",
        `CHAD_CLOUD_MACHINE_TOKEN=${secret}`,
      ],
    },
    {
      ...candidate,
      createCommand: ["podman", "create", "--env-file", "/tmp/not-stdin"],
    },
  ]) {
    expect(() => verifyCandidate(original, weakened, hostDir)).toThrow()
  }
  let leaked: unknown
  try {
    verifyCandidate(
      original,
      {
        ...candidate,
        createCommand: [
          ...baseCommand,
          "--env",
          `CHAD_CLOUD_MACHINE_TOKEN=${secret}`,
        ],
      },
      hostDir,
    )
  } catch (error) {
    leaked = error
  }
  expect(leaked).toBeInstanceOf(Error)
  expect(String(leaked)).not.toContain(secret)
})
