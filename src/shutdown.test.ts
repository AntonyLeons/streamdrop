import { expect, test } from "bun:test"
import { createShutdownHandler } from "./shutdown"

test("shutdown drains an in-flight response and ignores repeated signals", async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const server = Bun.serve({
    port: 0,
    async fetch() {
      started.resolve()
      await release.promise
      return new Response("complete")
    },
  })
  const exits: number[] = []
  let reaperStops = 0
  const shutdown = createShutdownHandler(server, () => { reaperStops++ }, code => exits.push(code))
  try {
    const response = fetch(`http://localhost:${server.port}/`, { keepalive: false })
    await started.promise
    const draining = shutdown()
    await shutdown()
    expect(reaperStops).toBe(1)
    expect(exits).toEqual([])
    release.resolve()
    expect(await (await response).text()).toBe("complete")
    await draining
    expect(exits).toEqual([0])
  } finally {
    release.resolve()
    server.stop(true)
  }
})

test("shutdown enforces a deadline when connections never drain", async () => {
  const exited = Promise.withResolvers<number>()
  const server = { stop: () => new Promise<void>(() => {}) }
  const shutdown = createShutdownHandler(server, () => {}, exited.resolve, 10)
  void shutdown()
  expect(await exited.promise).toBe(1)
})
