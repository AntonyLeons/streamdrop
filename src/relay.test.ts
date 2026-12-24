import { expect, test } from "bun:test"
import { createApp } from "./app"
import { createSession, getMaxReceivers } from "./sessions"
import { MAX_REQUEST_BODY_SIZE } from "./server-config"

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms))
}

function extractCfg(html: string) {
  const marker = "window.__STREAMDROP__ = "
  const i = html.indexOf(marker)
  const start = i + marker.length
  const end = html.indexOf(";", start)
  return JSON.parse(html.slice(start, end))
}

async function fetchSessionCfg(base: string) {
  const res = await fetch(`${base}/`, { headers: { accept: "application/json" } })
  return (await res.json()) as any
}

test("receiver-first relay pipes bytes from upload to download", async () => {
  const app = createApp()
  const server = Bun.serve({ port: 0, fetch: app.fetch })
  const base = `http://localhost:${server.port}`

  try {
    const cfg = await fetchSessionCfg(base)

    const downloadResP = fetch(`${base}/d/${cfg.downloadToken}`)
    const channelId = await claimChannelId(base, cfg.uploadToken)
    expect(channelId).toBeTruthy()

    const payload = new TextEncoder().encode("hello-streamdrop")
    const uploadResP = fetch(`${base}/upload/${cfg.uploadToken}/${channelId}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: payload,
    })

    const downloadRes = await downloadResP
    const got = new Uint8Array(await downloadRes.arrayBuffer())
    expect(Buffer.from(got)).toEqual(Buffer.from(payload))

    const uploadRes = await uploadResP
    expect(uploadRes.status).toBe(200)
  } finally {
    server.stop(true)
  }
})

test("raw receiver-first relay pipes bytes and returns .bin filename", async () => {
  const app = createApp()
  const server = Bun.serve({ port: 0, fetch: app.fetch })
  const base = `http://localhost:${server.port}`

  try {
    const html = await fetch(`${base}/`).then((r) => r.text())
    const cfg = extractCfg(html)

    const downloadResP = fetch(`${base}/raw/d/${cfg.downloadToken}`)
    const channelId = await claimChannelId(base, cfg.uploadToken)
    expect(channelId).toBeTruthy()

    const payload = new TextEncoder().encode("hello-raw")
    const uploadResP = fetch(`${base}/raw/upload/${cfg.uploadToken}/${channelId}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: payload,
    })

    const downloadRes = await downloadResP
    expect(downloadRes.status).toBe(200)
    expect(downloadRes.headers.get("content-disposition")).toContain('filename="streamdrop.bin"')
    const got = new Uint8Array(await downloadRes.arrayBuffer())
    expect(Buffer.from(got)).toEqual(Buffer.from(payload))

    const uploadRes = await uploadResP
    expect(uploadRes.status).toBe(200)
  } finally {
    server.stop(true)
  }
})

test("raw relay streams request bodies larger than Bun's 128 MiB default", async () => {
  const app = createApp()
  const server = Bun.serve({
    port: 0,
    fetch: app.fetch,
    maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
  })
  const base = `http://localhost:${server.port}`
  const totalBytes = 129 * 1024 * 1024
  const chunkBytes = 1024 * 1024

  try {
    const cfg = await fetchSessionCfg(base)
    const downloadResP = fetch(`${base}/raw/d/${cfg.downloadToken}`)
    const channelId = await claimChannelId(base, cfg.uploadToken)
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const remaining = totalBytes - sent
        if (remaining <= 0) {
          controller.close()
          return
        }
        const length = Math.min(chunkBytes, remaining)
        controller.enqueue(new Uint8Array(length))
        sent += length
      },
    })

    const uploadResP = fetch(`${base}/raw/upload/${cfg.uploadToken}/${channelId}`, {
      method: "PUT",
      body,
    })
    const downloadRes = await downloadResP
    expect(downloadRes.status).toBe(200)

    const reader = downloadRes.body!.getReader()
    let received = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
    }

    expect(received).toBe(totalBytes)
    expect((await uploadResP).status).toBe(200)
  } finally {
    server.stop(true)
  }
})

test("GET /d/:token returns 429 when receiver limit is reached", async () => {
  const old = Bun.env.MAX_RECEIVERS
  Bun.env.MAX_RECEIVERS = "25"
  const app = createApp()
  try {
    const sessionRes = await app.request("/", { headers: { accept: "application/json" } })
    const cfg = (await sessionRes.json()) as any

    const pending: Promise<Response>[] = []
    const controllers: AbortController[] = []
    const max = getMaxReceivers()
    for (let i = 0; i < max; i++) {
      const ac = new AbortController()
      controllers.push(ac)
      pending.push(app.request(`/d/${cfg.downloadToken}`, { signal: ac.signal }) as Promise<Response>)
    }
    await sleep(20)

    const limitRes = await app.request(`/d/${cfg.downloadToken}`)
    expect(limitRes.status).toBe(429)
    expect(await limitRes.json()).toEqual({ error: "too_many_receivers" })

    for (const ac of controllers) ac.abort()
    await Promise.allSettled(pending)
  } finally {
    if (old === undefined) delete Bun.env.MAX_RECEIVERS
    else Bun.env.MAX_RECEIVERS = old
  }
})

test("receiver-first relay supports multiple sequential downloads (re-stream)", async () => {
  const app = createApp()
  const server = Bun.serve({ port: 0, fetch: app.fetch })
  const base = `http://localhost:${server.port}`

  try {
    const cfg = await fetchSessionCfg(base)

    const download1P = fetch(`${base}/d/${cfg.downloadToken}`)
    const ch1 = await claimChannelId(base, cfg.uploadToken)
    expect(ch1).toBeTruthy()

    const payload1 = new TextEncoder().encode("cycle1")
    const upload1P = fetch(`${base}/upload/${cfg.uploadToken}/${ch1}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: payload1,
    })
    const download1 = await download1P
    expect(Buffer.from(new Uint8Array(await download1.arrayBuffer()))).toEqual(Buffer.from(payload1))

    const upload1 = await upload1P
    expect(upload1.status).toBe(200)

    const download2P = fetch(`${base}/d/${cfg.downloadToken}`)
    const ch2 = await claimChannelId(base, cfg.uploadToken)
    expect(ch2).toBeTruthy()

    const payload2 = new TextEncoder().encode("cycle2")
    const upload2P = fetch(`${base}/upload/${cfg.uploadToken}/${ch2}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: payload2,
    })
    const download2 = await download2P
    expect(Buffer.from(new Uint8Array(await download2.arrayBuffer()))).toEqual(Buffer.from(payload2))

    const upload2 = await upload2P
    expect(upload2.status).toBe(200)
  } finally {
    server.stop(true)
  }
})

async function claimChannelId(base: string, uploadToken: string) {
  for (let i = 0; i < 50; i++) {
    const res = await fetch(`${base}/claim/${uploadToken}`, { method: "POST", headers: { accept: "application/json" } })
    if (res.status === 204) {
      await sleep(10)
      continue
    }
    if (!res.ok) throw new Error(`claim_failed_${res.status}`)
    const body = (await res.json()) as any
    if (body && typeof body.channelId === "string") return body.channelId
    throw new Error("claim_bad_body")
  }
  throw new Error("claim_timeout")
}

for (const action of ["delete session", "disconnect receiver"]) {
  test(`active relay stops on ${action}`, async () => {
    const app = createApp()
    const session = createSession()!
    const receiver = new AbortController()
    const download = await app.request(`/d/${session.downloadToken}`, { signal: receiver.signal })
    const channelId = download.headers.get("x-streamdrop-channel")
    const reader = download.body!.getReader()
    let cancelled = false
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1]))
        controller.enqueue(new Uint8Array([2]))
      },
      cancel() { cancelled = true },
    })
    const upload = app.request(`/upload/${session.uploadToken}/${channelId}`, { method: "PUT", body })
    expect((await reader.read()).value).toEqual(new Uint8Array([1]))

    if (action === "delete session") {
      const res = await app.request(`/session/${session.uploadToken}`, { method: "DELETE" })
      expect(res.status).toBe(200)
    } else {
      receiver.abort()
    }

    const result = await upload
    expect(result.status).toBe(409)
    expect(cancelled).toBe(true)
    await expect(reader.read()).rejects.toThrow()
    expect(session.channels.size).toBe(0)
    expect(session.activeSenders).toBe(0)
  })
}
