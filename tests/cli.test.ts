import { test, expect, beforeAll, afterAll } from "bun:test"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { rm, writeFile, readFile, mkdir, mkdtemp, readdir } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { existsSync } from "node:fs"
import { getSessionByDownloadToken } from "../src/sessions"
import { createApp } from "../src/app"

let testServer: any
let serverUrl: string
const bunPath = process.execPath
const cliScriptPath = join(process.cwd(), "cli", "index.ts")

beforeAll(async () => {
  const app = createApp()
  // Start local server for tests
  testServer = Bun.serve({
    fetch: app.fetch,
    port: 0, // Random open port
    idleTimeout: 255,
  })
  serverUrl = `http://localhost:${testServer.port}`
})

afterAll(async () => {
  if (testServer) testServer.stop()
})

test.each([1024, 0])("CLI receives %i bytes using the compact receive code", async (size) => {
  const testFileName = `cli-test-quotefree-${Date.now()}.bin`
  const testFilePath = join(tmpdir(), testFileName)
  const receivedFilePath = join(process.cwd(), testFileName)

  const testData = randomBytes(size)
  await writeFile(testFilePath, testData)

  let receiveCode = ""
  
  const sender = spawn(bunPath, [cliScriptPath, "send", testFilePath, "--server", serverUrl])
  
  await new Promise<void>((resolve, reject) => {
    let output = ""
    sender.stdout.on("data", (data) => {
      output += data.toString()
      const cleanOutput = output.replace(/\x1b\[[0-9;]*m/g, "")
      const match = cleanOutput.match(/Receive:\s+streamdrop receive ([^\s]+)/)
      if (match) {
        receiveCode = match[1]
        resolve()
      }
    })
    sender.on("error", reject)
  })

  expect(receiveCode).toBeTruthy()
  expect(receiveCode.split(":")).toEqual([expect.any(String), expect.any(String), testFileName])

  const receiver = spawn(bunPath, [cliScriptPath, "receive", receiveCode, "--server", serverUrl])
  
  await new Promise<void>((resolve, reject) => {
    receiver.on("close", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`Receiver exited with code ${code}`))
    })
    receiver.on("error", reject)
  })

  sender.kill()

  const receivedData = await readFile(receivedFilePath)
  expect(receivedData.length).toBe(testData.length)

  await rm(testFilePath, { force: true })
  await rm(receivedFilePath, { force: true })
}, 30000)

test("CLI outputs version and exits 0 on -v and --version", async () => {
  const cliPkgPath = join(process.cwd(), "cli", "package.json")
  const cliPkg = JSON.parse(await readFile(cliPkgPath, "utf8"))
  const expectedVersion = cliPkg.version

  const process1 = spawn(bunPath, [cliScriptPath, "-v"])
  let out1 = ""
  await new Promise<void>((resolve, reject) => {
    process1.stdout.on("data", (data) => out1 += data.toString())
    process1.on("close", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`Exit code ${code}`))
    })
    process1.on("error", reject)
  })
  expect(out1.trim()).toBe(expectedVersion)

  const process2 = spawn(bunPath, [cliScriptPath, "--version"])
  let out2 = ""
  await new Promise<void>((resolve, reject) => {
    process2.stdout.on("data", (data) => out2 += data.toString())
    process2.on("close", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`Exit code ${code}`))
    })
    process2.on("error", reject)
  })
  expect(out2.trim()).toBe(expectedVersion)
})

test("CLI fails gracefully with a human-readable error for 404", async () => {
  const fakeCode = "fakeId:fakeKey:fake.txt"
  
  const receiver = spawn(bunPath, [cliScriptPath, "receive", fakeCode, "--server", serverUrl])
  
  let errOutput = ""
  await new Promise<void>((resolve) => {
    receiver.stderr.on("data", (data) => errOutput += data.toString())
    receiver.on("close", resolve)
  })

  expect(errOutput).toContain("Error: File session not found or has expired.")
  expect(errOutput).not.toContain("session_page_failed_404")
  expect(errOutput).not.toContain("at fetchSessionCfg")
})
test("CLI sends and receives a file successfully", async () => {
  const testFileName = `cli-test-${Date.now()}.bin`
  const testFilePath = join(tmpdir(), testFileName)
  const receivedFilePath = join(process.cwd(), testFileName) // CLI downloads to CWD
  
  // Generate 2MB of random data
  const testData = randomBytes(2 * 1024 * 1024)
  await writeFile(testFilePath, testData)

  let shareUrl = ""
  
  // Start the sender
  const sender = spawn(bunPath, [cliScriptPath, "send", testFilePath, "--server", serverUrl])
  
  // Read sender output to get the share URL
  await new Promise<void>((resolve, reject) => {
    let output = ""
    sender.stdout.on("data", (data) => {
      output += data.toString()
      const cleanOutput = output.replace(/\x1b\[[0-9;]*m/g, "")
      const match = cleanOutput.match(/Share URL:\s+(http[^\s]+)/)
      if (match) {
        shareUrl = match[1]
        resolve()
      }
    })
    sender.stderr.on("data", (data) => console.error("Sender stderr:", data.toString()))
    sender.on("error", reject)
  })

  expect(shareUrl).toBeTruthy()

  // Start the receiver
  const receiver = spawn(bunPath, [cliScriptPath, "receive", shareUrl, "--server", serverUrl])
  
  await new Promise<void>((resolve, reject) => {
    receiver.on("close", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`Receiver exited with code ${code}`))
    })
    receiver.on("error", reject)
  })

  // Wait for sender to finish after receiver claims it
  await new Promise<void>((resolve) => {
    sender.on("close", () => resolve())
    // Or we can just kill it if it stays alive (though CLI doesn't exit automatically unless we add it, wait, does runSend exit? It has `while(true)`. Let's check.)
    // Actually, send loops forever waiting for MORE receivers. We need to kill it.
    sender.kill()
    resolve()
  })

  // Verify the received file matches original
  const receivedData = await readFile(receivedFilePath)
  expect(receivedData.length).toBe(testData.length)
  expect(receivedData.equals(testData)).toBe(true)

  // Cleanup
  await rm(testFilePath, { force: true })
  await rm(receivedFilePath, { force: true })
}, 30000)

test("CLI handles file overwrite protection correctly", async () => {
  const testFileName = `cli-test-overwrite-${Date.now()}.bin`
  const testFilePath = join(tmpdir(), testFileName)
  const receivedFilePath1 = join(process.cwd(), testFileName)
  const receivedFilePath2 = join(process.cwd(), `cli-test-overwrite-${Date.now()} (1).bin`) // We expect this, but the naming logic handles the base name

  const testData = randomBytes(1024)
  await writeFile(testFilePath, testData)

  let shareUrl = ""
  const sender = spawn(bunPath, [cliScriptPath, "send", testFilePath, "--server", serverUrl])
  
  await new Promise<void>((resolve, reject) => {
    let output = ""
    sender.stdout.on("data", (data) => {
      output += data.toString()
      const cleanOutput = output.replace(/\x1b\[[0-9;]*m/g, "")
      const match = cleanOutput.match(/Share URL:\s+(http[^\s]+)/)
      if (match) {
        shareUrl = match[1]
        resolve()
      }
    })
    sender.on("error", reject)
  })

  // Receiver 1
  const receiver1 = spawn(bunPath, [cliScriptPath, "receive", shareUrl, "--server", serverUrl])
  await new Promise<void>((resolve) => receiver1.on("close", resolve))
  expect(existsSync(receivedFilePath1)).toBe(true)

  // Receiver 2 (should create 'filename (1).bin')
  const receiver2 = spawn(bunPath, [cliScriptPath, "receive", shareUrl, "--server", serverUrl])
  await new Promise<void>((resolve) => receiver2.on("close", resolve))

  const expectedOverwrittenFile = receivedFilePath1.replace(".bin", " (1).bin")
  expect(existsSync(expectedOverwrittenFile)).toBe(true)

  sender.kill()
  
  await rm(testFilePath, { force: true })
  await rm(receivedFilePath1, { force: true })
  await rm(expectedOverwrittenFile, { force: true })
}, 30000)

test.each(["P2P", "HTTP"])("CLI streams and extracts a directory over %s", async (transport) => {
  const root = await mkdtemp(join(tmpdir(), "streamdrop-dir-"))
  const source = join(root, "folder with spaces")
  const destination = join(root, "received")
  const payload = randomBytes(300 * 1024)
  const app = createApp()
  let relayRequests = 0
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      // Disable signaling only for the receiver. The sender needs SSE to discover relay channels.
      const token = path.match(/^\/session\/events\/(.+)$/)?.[1]
      if (transport === "HTTP" && token && getSessionByDownloadToken(token)) {
        return new Response(null, { status: 503 })
      }
      if (path.startsWith("/upload/")) relayRequests++
      return app.fetch(req)
    },
  })
  const url = `http://localhost:${server.port}`
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)])
  try {
    await mkdir(join(source, "nested", "empty"), { recursive: true })
    await mkdir(destination)
    await writeFile(join(source, "hello.txt"), "hello world")
    await writeFile(join(source, "nested", "data.bin"), payload)
    await writeFile(join(source, "zero"), "")

    const sender = spawn(bunPath, [cliScriptPath, "send", ".", "--server", url], { cwd: source, signal })
    const shareUrl = await new Promise<string>((resolve, reject) => {
      let output = ""
      sender.stdout.on("data", chunk => {
        output += chunk.toString()
        const match = output.replace(/\x1b\[[0-9;]*m/g, "").match(/Share URL:\s+(http\S+)/)
        if (match) resolve(match[1]!)
      })
      sender.on("error", reject)
      sender.on("close", code => reject(new Error(`Sender exited before sharing (code ${code})`)))
    })

    const receiver = spawn(bunPath, [cliScriptPath, "receive", shareUrl], { cwd: destination, signal })
    let output = ""
    receiver.stdout.on("data", chunk => { output += chunk.toString() })
    receiver.stderr.on("data", chunk => { output += chunk.toString() })
    const code = await new Promise<number | null>((resolve, reject) => {
      receiver.on("error", reject)
      receiver.on("close", resolve)
    })
    expect(code, output).toBe(0)
    expect(relayRequests, output).toBe(transport === "HTTP" ? 1 : 0)
    if (transport === "P2P") expect(output).toContain("Connected (P2P)")

    const folder = join(destination, "folder with spaces")
    expect(await readFile(join(folder, "hello.txt"), "utf8")).toBe("hello world")
    expect((await readFile(join(folder, "nested", "data.bin"))).equals(payload)).toBe(true)
    expect(await readFile(join(folder, "zero"), "utf8")).toBe("")
    expect(await readdir(join(folder, "nested", "empty"))).toEqual([])
  } finally {
    controller.abort()
    server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

test("CLI respects STREAMDROP_SERVER environment variable", async () => {
  const testFileName = `cli-test-env-${Date.now()}.bin`
  const testFilePath = join(tmpdir(), testFileName)
  const receivedFilePath = join(process.cwd(), testFileName)

  const testData = randomBytes(1024)
  await writeFile(testFilePath, testData)

  let shareUrl = ""
  
  // Start the sender WITH STREAMDROP_SERVER env set, and WITHOUT --server flag
  const sender = spawn(bunPath, [cliScriptPath, "send", testFilePath], {
    env: {
      ...process.env,
      STREAMDROP_SERVER: serverUrl
    }
  })
  
  await new Promise<void>((resolve, reject) => {
    let output = ""
    sender.stdout.on("data", (data) => {
      output += data.toString()
      const cleanOutput = output.replace(/\x1b\[[0-9;]*m/g, "")
      const match = cleanOutput.match(/Share URL:\s+(http[^\s]+)/)
      if (match) {
        shareUrl = match[1]
        resolve()
      }
    })
    sender.on("error", reject)
  })

  expect(shareUrl).toBeTruthy()
  expect(shareUrl).toContain(serverUrl)

  // Start the receiver WITH STREAMDROP_SERVER env set, and WITHOUT --server flag
  const receiver = spawn(bunPath, [cliScriptPath, "receive", shareUrl], {
    env: {
      ...process.env,
      STREAMDROP_SERVER: serverUrl
    }
  })
  
  await new Promise<void>((resolve, reject) => {
    receiver.on("close", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`Receiver exited with code ${code}`))
    })
    receiver.on("error", reject)
  })

  sender.kill()

  const receivedData = await readFile(receivedFilePath)
  expect(receivedData.length).toBe(testData.length)

  await rm(testFilePath, { force: true })
  await rm(receivedFilePath, { force: true })
}, 30000)

test("CLI respects .streamdroprc configuration file", async () => {
  const { homedir } = await import("node:os")
  const rcPath = join(homedir(), ".streamdroprc")
  const backupRcPath = join(homedir(), ".streamdroprc.backup")
  let backedUp = false

  // Backup existing .streamdroprc if it exists
  if (existsSync(rcPath)) {
    const originalContent = await readFile(rcPath)
    await writeFile(backupRcPath, originalContent)
    backedUp = true
  }

  try {
    // Write test config to .streamdroprc
    await writeFile(rcPath, `SERVER=${serverUrl}\n`)

    const testFileName = `cli-test-rc-${Date.now()}.bin`
    const testFilePath = join(tmpdir(), testFileName)
    const receivedFilePath = join(process.cwd(), testFileName)

    const testData = randomBytes(1024)
    await writeFile(testFilePath, testData)

    let shareUrl = ""

    // Start the sender WITHOUT STREAMDROP_SERVER env and WITHOUT --server flag
    const envCopy = { ...process.env }
    delete envCopy.STREAMDROP_SERVER

    const sender = spawn(bunPath, [cliScriptPath, "send", testFilePath], {
      env: envCopy
    })

    await new Promise<void>((resolve, reject) => {
      let output = ""
      sender.stdout.on("data", (data) => {
        output += data.toString()
        const cleanOutput = output.replace(/\x1b\[[0-9;]*m/g, "")
        const match = cleanOutput.match(/Share URL:\s+(http[^\s]+)/)
        if (match) {
          shareUrl = match[1]
          resolve()
        }
      })
      sender.on("error", reject)
    })

    expect(shareUrl).toBeTruthy()
    expect(shareUrl).toContain(serverUrl)

    // Start the receiver WITHOUT env and WITHOUT flag
    const receiver = spawn(bunPath, [cliScriptPath, "receive", shareUrl], {
      env: envCopy
    })

    await new Promise<void>((resolve, reject) => {
      receiver.on("close", (code) => {
        if (code === 0) resolve()
        else reject(new Error(`Receiver exited with code ${code}`))
      })
      receiver.on("error", reject)
    })

    sender.kill()

    const receivedData = await readFile(receivedFilePath)
    expect(receivedData.length).toBe(testData.length)

    await rm(testFilePath, { force: true })
    await rm(receivedFilePath, { force: true })
  } finally {
    // Clean up .streamdroprc
    await rm(rcPath, { force: true })
    // Restore backup if it existed
    if (backedUp) {
      const backupContent = await readFile(backupRcPath)
      await writeFile(rcPath, backupContent)
      await rm(backupRcPath, { force: true })
    }
  }
}, 30000)


