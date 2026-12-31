declare namespace Cloudflare {
  interface Env {
    DB: D1Database
    RECORDINGS_DB: D1Database
    RECORDING_BUCKET: R2Bucket
    CHAT_MEDIA_BUCKET: R2Bucket
    OWNER_API_TOKEN: string
    TEST_MIGRATIONS: Array<{
      name: string
      queries: string[]
    }>
    TEST_RECORDING_MIGRATIONS: Array<{
      name: string
      queries: string[]
    }>
  }
}
