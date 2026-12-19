# Pure runtime contracts

`HistoryCodec.ts` is the canonical byte codec for persisted native agent history. The daemon and cloud import path share this implementation. It has no Effect, Node, storage, or framework dependencies.

Keep these modules inside `src/` so the daemon's existing `rootDir` and emitted `dist/` layout remain unchanged. Cloud adapters may import these pure contracts, but must not import daemon services or its dependency graph. `src/executor/HistoryCodec.ts` preserves the existing executor import path.
