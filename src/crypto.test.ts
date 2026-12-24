import { expect, test } from "bun:test"

function polyfillBase64() {
  ;(globalThis as any).btoa = (s: string) => Buffer.from(s, "binary").toString("base64")
  ;(globalThis as any).atob = (s: string) => Buffer.from(s, "base64").toString("binary")
}

polyfillBase64()

const cryptoMod = await import(new URL("../public/static/crypto.js", import.meta.url).toString())

test("encrypt->decrypt roundtrip (multi-chunk)", async () => {
  const plain = randomBytes(220_000)
  const file = makeFile(plain)
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"])

  const enc = cryptoMod.createEncryptStream({ stream: file.stream(), size: file.size, key, sessionId: "test", chunkSize: 64 * 1024 })
  const cipher = await readAll(enc)

  const key2 = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(await crypto.subtle.exportKey("raw", key)),
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  )

  // Write concurrently with reading to avoid TransformStream backpressure deadlock
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const w = writable.getWriter()
  const dec = readable.pipeThrough(cryptoMod.createDecryptTransform({ key: key2, sessionId: "test" })) as ReadableStream<Uint8Array>

  const [roundtrip] = await Promise.all([
    readAll(dec),
    (async () => { await w.write(cipher); await w.close() })(),
  ])

  expect(Buffer.from(roundtrip)).toEqual(Buffer.from(plain))
})

test("decrypt detects tampering", async () => {
  const plain = randomBytes(140_000)
  const file = makeFile(plain)
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"])

  const enc = cryptoMod.createEncryptStream({ stream: file.stream(), size: file.size, key, sessionId: "test2", chunkSize: 64 * 1024 })
  const cipher = await readAll(enc)
  const idx = Math.min(40, cipher.length - 1)
  cipher[idx] = (cipher[idx] ?? 0) ^ 0x01

  const key2 = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(await crypto.subtle.exportKey("raw", key)),
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  )

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const w = writable.getWriter()
  const dec = readable.pipeThrough(cryptoMod.createDecryptTransform({ key: key2, sessionId: "test2" })) as ReadableStream<Uint8Array>

  await expect(
    Promise.all([
      readAll(dec),
      (async () => { await w.write(cipher); await w.close() })(),
    ])
  ).rejects.toBeTruthy()
})

test("decrypt detects truncated trailing bytes", async () => {
  const plain = randomBytes(100_000)
  const file = makeFile(plain)
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"])

  const enc = cryptoMod.createEncryptStream({ stream: file.stream(), size: file.size, key, sessionId: "trunc", chunkSize: 64 * 1024 })
  const cipher = await readAll(enc)
  const truncated = cipher.slice(0, cipher.length - 10)

  const key2 = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(await crypto.subtle.exportKey("raw", key)),
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  )

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const w = writable.getWriter()
  const dec = readable.pipeThrough(cryptoMod.createDecryptTransform({ key: key2, sessionId: "trunc" })) as ReadableStream<Uint8Array>

  await expect(
    Promise.all([
      readAll(dec),
      (async () => { await w.write(truncated); await w.close() })(),
    ])
  ).rejects.toThrow("truncated_stream")
})

test("decrypt rejects invalid chunkSize and oversized cipherLen", async () => {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["decrypt"])

  // Zero chunkSize in header
  const badHeader = new Uint8Array(19)
  badHeader.set([0x53, 0x44, 0x31], 0)
  const { readable: r1, writable: w1 } = new TransformStream<Uint8Array, Uint8Array>()
  const writer1 = w1.getWriter()
  const dec1 = r1.pipeThrough(cryptoMod.createDecryptTransform({ key, sessionId: "bad1" })) as ReadableStream<Uint8Array>
  await expect(
    Promise.all([
      readAll(dec1),
      (async () => { await writer1.write(badHeader); await writer1.close() })(),
    ])
  ).rejects.toThrow("bad_chunk_size")

  // Valid header with chunkSize = 1024, followed by cipherLen = 999999
  const badFrame = new Uint8Array(19 + 8)
  badFrame.set([0x53, 0x44, 0x31], 0)
  new DataView(badFrame.buffer).setUint32(3, 1024, false)
  new DataView(badFrame.buffer).setUint32(19, 0, false)
  new DataView(badFrame.buffer).setUint32(23, 999999, false)
  const { readable: r2, writable: w2 } = new TransformStream<Uint8Array, Uint8Array>()
  const writer2 = w2.getWriter()
  const dec2 = r2.pipeThrough(cryptoMod.createDecryptTransform({ key, sessionId: "bad2" })) as ReadableStream<Uint8Array>
  await expect(
    Promise.all([
      readAll(dec2),
      (async () => { await writer2.write(badFrame); await writer2.close() })(),
    ])
  ).rejects.toThrow("bad_cipher_len")
})

test("encrypt->decrypt roundtrip works for 0-byte empty file", async () => {
  const plain = new Uint8Array(0)
  const file = makeFile(plain)
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"])

  const enc = cryptoMod.createEncryptStream({ stream: file.stream(), size: 0, key, sessionId: "empty", chunkSize: 64 * 1024 })
  const cipher = await readAll(enc)

  const key2 = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(await crypto.subtle.exportKey("raw", key)),
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  )

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const w = writable.getWriter()
  const dec = readable.pipeThrough(cryptoMod.createDecryptTransform({ key: key2, sessionId: "empty" })) as ReadableStream<Uint8Array>

  const [roundtrip] = await Promise.all([
    readAll(dec),
    (async () => { await w.write(cipher); await w.close() })(),
  ])

  expect(roundtrip.byteLength).toBe(0)
})

function randomBytes(n: number) {
  const out = new Uint8Array(n)
  crypto.getRandomValues(out)
  return out
}

function makeFile(bytes: Uint8Array) {
  const blob = new Blob([bytes])
  return {
    size: blob.size,
    stream: () => blob.stream(),
  }
}

async function readAll(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    if (!value) continue
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.byteLength
  }
  return out
}
