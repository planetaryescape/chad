import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { register } from "tsx/esm/api"
import { expect, it } from "vitest"

it("declares only selected client release resources and fails closed on missing deployed references", async () => {
  const unregister = register()
  try {
    const Alchemy = await import("alchemy")
    const Cloudflare = await import("@alchemy.run/cloudflare")
    const Cluster = await import("@alchemy.run/effect-cluster")
    const { ArtifactStore, createArtifactStore } =
      await import("alchemy/Artifacts")
    const { CredentialsStoreLive } = await import("alchemy/Auth/Credentials")
    const { ProfileStoreLive } = await import("alchemy/Auth/Profile")
    const { layerNonInteractive } = await import("alchemy/Interaction")
    const Output = await import("alchemy/Output")
    const Stack = await import("alchemy/Stack")
    const { PlatformServices } = await import("alchemy/Util/PlatformServices")
    const { ConfigProvider } = await import("effect")
    const { clientRelease } = await import("../alchemy.client.run.ts")
    const state = Alchemy.inMemoryState()
    const config = ConfigProvider.fromEnv({
      env: {
        OWNER_API_TOKEN: "client-release-plan-owner-fixture-token-0123456789",
        DASHBOARD_ORIGIN: "https://chad.example",
      },
    })
    const compiled = await Effect.runPromise(
      Stack.make({
        name: "ChadCloud",
        providers: Layer.mergeAll(Cloudflare.providers(), Cluster.providers()),
        state,
      })(clientRelease).pipe(
        Effect.scoped,
        Effect.provideService(Alchemy.Stage, "prod"),
        Effect.provideService(Alchemy.AlchemyContext, {
          dotAlchemy: "/tmp/opencode/client-release-plan-test",
          dev: false,
          adopt: false,
        }),
        Effect.provide(
          Layer.mergeAll(
            PlatformServices,
            FetchHttpClient.layer,
            layerNonInteractive(),
          ),
        ),
        Effect.provide(
          Layer.mergeAll(state, CredentialsStoreLive, ProfileStoreLive).pipe(
            Layer.provide(PlatformServices),
          ),
        ),
        Effect.provideServiceEffect(
          ArtifactStore,
          Effect.sync(createArtifactStore),
        ),
        Effect.provide(Layer.succeed(ConfigProvider.ConfigProvider, config)),
      ),
    )
    const declared = Object.keys(compiled.resources)
    expect(declared).toContain("PublicApi")
    expect(declared).toContain("ChadCloudPool")
    expect(declared).toContain("DashboardBuild")
    for (const preserved of [
      "WorkspaceDatabase",
      "DatabaseMigrations",
      "RecordingApi",
      "RecordingDatabase",
      "RecordingMigrations",
      "RecordingOriginals",
    ]) {
      expect(declared).not.toContain(preserved)
    }
    const databaseError = await Effect.runPromise(
      Effect.flip(Output.evaluate(compiled.output.databaseName, {})).pipe(
        Effect.provideContext(compiled.services),
        Effect.provide(state),
      ),
    )
    expect(databaseError).toBeInstanceOf(Output.InvalidReferenceError)
    if (databaseError instanceof Output.InvalidReferenceError) {
      expect(databaseError.resourceId).toBe("WorkspaceDatabase")
    }
    const recordingError = await Effect.runPromise(
      Effect.flip(Output.evaluate(compiled.output.recordingsUrl, {})).pipe(
        Effect.provideContext(compiled.services),
        Effect.provide(state),
      ),
    )
    expect(recordingError).toBeInstanceOf(Output.InvalidReferenceError)
    if (recordingError instanceof Output.InvalidReferenceError) {
      expect(recordingError.resourceId).toBe("RecordingApi")
    }
  } finally {
    unregister()
  }
})
