import { createShutdownHandler } from "./shutdown"
import { createApp } from "./app"
import { startSessionReaper } from "./sessions"
import { MAX_REQUEST_BODY_SIZE } from "./server-config"

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err)
})

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason)
})

const port = Number(Bun.env.PORT ?? "3000")
const app = createApp()

const stopReaper = startSessionReaper()

const tlsCertPath = Bun.env.TLS_CERT?.trim()
const tlsKeyPath = Bun.env.TLS_KEY?.trim()
const tls =
  tlsCertPath && tlsKeyPath
    ? {
        cert: Bun.file(tlsCertPath),
        key: Bun.file(tlsKeyPath),
      }
    : undefined

try {
  const server = Bun.serve({
    port,
    fetch: app.fetch,
    idleTimeout: 0,
    maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
    // Native HTTP/2 (Bun 1.4.1+ / 1.5): serves h2 over ALPN when TLS is configured,
    // or h2c prior-knowledge alongside HTTP/1.1 on the same port behind reverse proxies.
    http2: true,
    ...(tls ? { tls } : {}),
    error(err) {
      console.error("Server Error:", err)
      return new Response("Internal Server Error", { status: 500 })
    },
  } as Parameters<typeof Bun.serve>[0])

  const shutdown = createShutdownHandler(server, stopReaper)
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)

  if (Bun.env.NODE_ENV !== "production") {
    const proto = tls ? "https" : "http"
    console.log(`streamdrop listening on ${proto}://localhost:${port} (HTTP/1.1 + HTTP/2)`)
  }
} catch (e) {
  stopReaper()
  console.error("streamdrop failed to start", e)
  throw e
}
