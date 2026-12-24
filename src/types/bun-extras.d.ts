// Type augmentations for Bun 1.4+ / 1.5 APIs so `bun --check` and `tsc`
// stay clean even when `@types/bun` in node_modules lags the runtime version.
export {}

declare module "bun" {
  interface FetchSessionInit {
    keepAlive?: boolean | { idleTimeout?: number; maxIdleSockets?: number }
    proxy?: string | { url: string; headers?: Record<string, string>; respectNoProxy?: boolean }
    tls?: Record<string, unknown>
    unix?: string
  }

  class FetchSession {
    constructor(init?: FetchSessionInit)
    fetch: typeof globalThis.fetch
  }
}

declare global {
  interface Uint8Array {
    toBase64(options?: { alphabet?: "base64" | "base64url"; omitPadding?: boolean }): string
  }

  interface Uint8ArrayConstructor {
    fromBase64(
      string: string,
      options?: { alphabet?: "base64" | "base64url"; lastChunkHandling?: "loose" | "strict" | "stop-before-partial" },
    ): Uint8Array<ArrayBuffer>
  }
}
