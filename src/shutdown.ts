export function createShutdownHandler(
  server: { stop: () => Promise<void> },
  stopReaper: () => void,
  exit: (code: number) => void = (code) => process.exit(code),
  graceMs = 30_000,
) {
  let shuttingDown = false
  return async () => {
    if (shuttingDown) return
    shuttingDown = true
    stopReaper()

    // SSE streams and stalled transfers can otherwise keep the process alive indefinitely.
    const deadline = setTimeout(() => {
      console.warn("Shutdown deadline reached, closing remaining connections")
      exit(1)
    }, graceMs)
    try {
      await server.stop()
    } catch (error) {
      console.error("Failed to stop server", error)
      exit(1)
      return
    } finally {
      clearTimeout(deadline)
    }
    exit(0)
  }
}
