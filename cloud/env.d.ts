declare namespace Cloudflare {
  interface Env {
    DB: D1Database
    OWNER_API_TOKEN: string
    TEST_MIGRATIONS: Array<{
      name: string
      queries: string[]
    }>
  }
}
