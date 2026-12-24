import { incrementSessions } from "./stats"

export type SessionStatus = "waiting" | "active" | "done"

export type Waiter = { resolve: () => void; reject: (err: Error) => void }

export type Channel = {
  id: string
  writable: WritableStream<Uint8Array>
  claimed: boolean
  sending: boolean
  createdAt: number
  relayedBytes: number
  signal: AbortSignal
  cancel: (reason: Error) => void
}

export type Session = {
  id: string
  uploadToken: string
  downloadToken: string
  fileName?: string
  fileSize?: number
  createdAt: number
  lastTouchedAt: number
  status: SessionStatus
  activeSenders: number
  channels: Map<string, Channel>
  receiverWaiters: Set<Waiter>
  sseCallbacks?: Set<(eventData: any) => void>
  receiverSseCallbacks?: Set<(eventData: any) => void>
}

const DEFAULT_MAX_RECEIVERS = 2000
const DEFAULT_MAX_SESSIONS = 50000
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000
const DEFAULT_REAPER_INTERVAL_MS = 60 * 1000

const sessionsById = new Map<string, Session>()
const sessionsByUploadToken = new Map<string, Session>()
const sessionsByDownloadToken = new Map<string, Session>()

export function getMaxReceivers() {
  return getEnvPositiveInt("MAX_RECEIVERS", DEFAULT_MAX_RECEIVERS)
}

export function getSessionCount() {
  return sessionsById.size
}

export function getActiveTransferCount() {
  let count = 0
  for (const session of sessionsById.values()) {
    if (session.activeSenders > 0) {
      count++
    }
  }
  return count
}

export function getMaxSessions() {
  return getEnvPositiveInt("MAX_SESSIONS", DEFAULT_MAX_SESSIONS)
}

export function createSession(now = Date.now()): Session | null {
  if (sessionsById.size >= getMaxSessions()) return null
  const id = randomId(10)
  const uploadToken = randomToken()
  const downloadToken = randomToken()
  const session: Session = {
    id,
    uploadToken,
    downloadToken,
    createdAt: now,
    lastTouchedAt: now,
    status: "waiting",
    activeSenders: 0,
    channels: new Map(),
    receiverWaiters: new Set(),
    sseCallbacks: new Set(),
    receiverSseCallbacks: new Set(),
  }

  sessionsById.set(id, session)
  sessionsByUploadToken.set(uploadToken, session)
  sessionsByDownloadToken.set(downloadToken, session)
  
  incrementSessions()
  
  return session
}

export function getSessionById(id: string) {
  const s = sessionsById.get(id)
  if (s) s.lastTouchedAt = Date.now()
  return s
}

export function hasSession(id: string) {
  return sessionsById.has(id)
}

export function getSessionByUploadToken(uploadToken: string) {
  const s = sessionsByUploadToken.get(uploadToken)
  if (s) s.lastTouchedAt = Date.now()
  return s
}

export function getSessionByDownloadToken(downloadToken: string) {
  const s = sessionsByDownloadToken.get(downloadToken)
  if (s) s.lastTouchedAt = Date.now()
  return s
}

export function deleteSession(session: Session) {
  for (const ch of session.channels.values()) ch.cancel(new Error("session_deleted"))
  session.channels.clear()
  sessionsById.delete(session.id)
  sessionsByUploadToken.delete(session.uploadToken)
  sessionsByDownloadToken.delete(session.downloadToken)
  session.sseCallbacks?.clear()
  session.receiverSseCallbacks?.clear()
}

export function notifyReceiverAvailable(session: Session) {
  for (const w of session.receiverWaiters) w.resolve()
  session.receiverWaiters.clear()
}

export function waitForReceiverWithTimeout(session: Session, timeoutMs: number, signal?: AbortSignal) {
  if (session.channels.size > 0) return Promise.resolve(true)

  return new Promise<boolean>((resolve) => {
    const waiter: Waiter = {
      resolve: () => {
        cleanup()
        resolve(true)
      },
      reject: () => {
        cleanup()
        resolve(false)
      },
    }

    const onAbort = () => {
      cleanup()
      resolve(false)
    }

    const cleanup = () => {
      session.receiverWaiters.delete(waiter)
      if (t) clearTimeout(t)
      if (signal) signal.removeEventListener("abort", onAbort)
    }

    session.receiverWaiters.add(waiter)

    let t: Timer | undefined
    if (timeoutMs > 0) {
      t = setTimeout(() => {
        cleanup()
        resolve(false)
      }, timeoutMs)
    }

    if (signal) signal.addEventListener("abort", onAbort, { once: true })
  })
}

export function startSessionReaper() {
  const ttlMs = getEnvPositiveInt("SESSION_TTL_MS", DEFAULT_SESSION_TTL_MS)
  const intervalMs = getEnvPositiveInt("REAPER_INTERVAL_MS", DEFAULT_REAPER_INTERVAL_MS)
  const run = () => {
    const now = Date.now()
    for (const session of sessionsById.values()) {
      // Expire abandoned non-sending channels that outlived the session TTL
      for (const [channelId, ch] of session.channels) {
        if (!ch.sending && now - ch.createdAt > ttlMs) {
          session.channels.delete(channelId)
          ch.cancel(new Error("channel_expired"))
        }
      }
      if (now - session.lastTouchedAt <= ttlMs) continue
      if (session.status === "active") continue
      if (session.activeSenders > 0) continue
      if (session.channels.size > 0) continue
      for (const w of session.receiverWaiters) w.reject(new Error("session_expired"))
      deleteSession(session)
    }
  }

  const t = setInterval(run, intervalMs)
  run()
  return () => clearInterval(t)
}

export function notifySessionEvent(session: Session, event: string, data: any) {
  if (session.sseCallbacks) {
    for (const callback of session.sseCallbacks) {
      callback({ event, data })
    }
  }
}

export function notifyReceiverEvent(session: Session, event: string, data: any) {
  if (session.receiverSseCallbacks) {
    for (const callback of session.receiverSseCallbacks) {
      callback({ event, data })
    }
  }
}

function getEnvPositiveInt(name: string, fallback: number) {
  const raw = Bun.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.floor(n)
}

function randomId(byteLen: number) {
  return base64url(crypto.getRandomValues(new Uint8Array(byteLen))).slice(0, 12)
}

function randomToken() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)))
}

function base64url(bytes: Uint8Array) {
  return bytes.toBase64({ alphabet: "base64url", omitPadding: true })
}
