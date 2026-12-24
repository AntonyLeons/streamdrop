import { base64urlDecode, createDecryptTransform } from "./crypto.js"

const cfg = window.__STREAMDROP__

const elStart = document.getElementById("start")
const elBar = document.getElementById("bar")
const elMeter = elBar ? elBar.parentElement : null
const elMeta = document.getElementById("meta")
const elHint = document.getElementById("hint")
const elError = document.getElementById("error")
const elCancel = document.getElementById("cancel")
const elThemeToggle = document.getElementById("theme-toggle")

const frag = location.hash.startsWith("#") ? location.hash.slice(1) : ""
const parts = frag.split(",")
const keyFrag = parts[0] ?? ""
// Last segment is a numeric byte-size appended by newer share links
const lastPart = parts[parts.length - 1] ?? ""
const hasSize = parts.length >= 3 && /^\d+$/.test(lastPart)
const nameParts = hasSize ? parts.slice(1, -1) : parts.slice(1)
let suggestedName = "streamdrop.bin"
if (nameParts.length > 0) {
  try {
    suggestedName = decodeURIComponent(nameParts.join(","))
  } catch {}
}
// Prefer size from URL fragment; fall back to server-side session value
const fileSize = hasSize ? parseInt(lastPart, 10) : (cfg.size || 0)

setMeta(`Waiting for ${suggestedName}${fileSize ? ` · ${prettyBytes(fileSize)}` : ""}. Click start when ready.`)

if (elHint) {
  elHint.textContent = keyFrag ? "Ready to decrypt and download." : "Requires a link with a key fragment."
}

let started = false
let activeAbortController = null

if (elThemeToggle) {
  const syncThemeToggle = () => {
    const isLight = document.documentElement.dataset.theme === "light"
    elThemeToggle.setAttribute("aria-pressed", isLight ? "true" : "false")
    elThemeToggle.setAttribute("aria-label", isLight ? "Switch to dark theme" : "Switch to light theme")
    elThemeToggle.title = isLight ? "Switch to dark theme" : "Switch to light theme"
  }

  syncThemeToggle()
  elThemeToggle.addEventListener("click", () => {
    const theme = document.documentElement.dataset.theme === "light" ? "dark" : "light"
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem("sd_theme", theme)
    } catch {}
    syncThemeToggle()
  })
}

elStart.addEventListener("click", async () => {
  clearError()

  const raw = getKeyBytes()
  if (!raw) return
  startOnce(raw)
})

async function tryWebRTCDownload(raw) {
  return new Promise((resolve, reject) => {
    let p2pSse = null
    let peerConnection = null
    let timeoutId = null
    let finished = false
    let plainBytes = 0
    let startTime = Date.now()

    const worker = new Worker("/static/download-worker.js", { type: "module" })

    const cleanup = () => {
      if (timeoutId) clearTimeout(timeoutId)
      if (p2pSse) p2pSse.close()
      if (peerConnection) {
        try { peerConnection.close() } catch {}
      }
    }

    const fail = (err) => {
      if (finished) return
      finished = true
      worker.postMessage({ type: "abort" })
      worker.terminate()
      cleanup()
      reject(err)
    }

    if (activeAbortController?.signal.aborted) {
      fail(new DOMException("Aborted", "AbortError"))
      return
    }
    activeAbortController?.signal.addEventListener("abort", () => {
      fail(new DOMException("Aborted", "AbortError"))
    }, { once: true })

    timeoutId = setTimeout(() => {
      fail(new Error("P2P negotiation timeout"))
    }, 8000)

    worker.onmessage = (event) => {
      const msg = event.data
      if (msg.type === "progress") {
        plainBytes = msg.bytes
        setMeta(fileSize ? `${prettyBytes(plainBytes)} of ${prettyBytes(fileSize)}` : `${prettyBytes(plainBytes)} decrypted`)
        const elapsed = (Date.now() - startTime) / 1000
        if (elapsed > 0.5) {
          const speed = plainBytes / elapsed
          if (fileSize) {
            const eta = Math.round((fileSize - plainBytes) / speed)
            const etaStr = eta > 0 ? ` · ${eta}s left` : ""
            elHint.textContent = `Downloading (P2P) · ${formatSpeed(speed)}${etaStr}`
            setBar(Math.min(1, plainBytes / fileSize))
          } else {
            elHint.textContent = `Downloading (P2P) · ${formatSpeed(speed)}`
            setBar(0.12 + Math.min(0.88, (Math.log10(1 + plainBytes) / 8) * 0.88))
          }
        } else if (!fileSize) {
          setBar(0.12 + Math.min(0.88, (Math.log10(1 + plainBytes) / 8) * 0.88))
        }
      } else if (msg.type === "complete") {
        finished = true
        worker.terminate()
        cleanup()
        
        const file = msg.file
        const url = URL.createObjectURL(file)
        sessionObjectUrls.add(url)
        const a = document.createElement("a")
        a.href = url
        a.download = suggestedName
        document.body.appendChild(a)
        a.click()
        a.remove()
        if (msg.opfsName) sessionOpfsFiles.add(msg.opfsName)
        
        setBar(1)
        setMeta(fileSize ? `${prettyBytes(plainBytes)} of ${prettyBytes(fileSize)} downloaded` : `${prettyBytes(plainBytes)} downloaded`)
        elHint.textContent = "Complete"
        elStart.disabled = false
        elStart.textContent = "Download again"
        elCancel.classList.add("hidden")
        if (elMeter) elMeter.classList.add("hidden")
        
        resolve(true)
      } else if (msg.type === "error") {
        fail(new Error(msg.message))
      }
    }

    ;(async () => {
      try {
      p2pSse = new EventSource(`/session/events/${cfg.downloadToken}`)
      
      peerConnection = new RTCPeerConnection({
        iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
      })

      peerConnection.onicecandidate = (event) => {
        if (event.candidate) {
          fetch(`/session/signal/${cfg.downloadToken}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ type: "candidate", candidate: event.candidate })
          }).catch(() => {})
        }
      }

      p2pSse.addEventListener("signal", async (e) => {
        try {
          const signal = JSON.parse(e.data)
          if (signal.type === "answer") {
            await peerConnection.setRemoteDescription(new RTCSessionDescription(signal))
          } else if (signal.type === "candidate" && signal.candidate) {
            await peerConnection.addIceCandidate(new RTCIceCandidate(signal.candidate))
          }
        } catch {}
      })

      const channel = peerConnection.createDataChannel("file-transfer")
      channel.binaryType = "arraybuffer"
      
      channel.onopen = async () => {
        if (timeoutId) {
          clearTimeout(timeoutId)
          timeoutId = null
        }
        
        elHint.textContent = "Connected (P2P)"
        if (elMeter) elMeter.classList.remove("hidden")
        setBar(0)
        
        startTime = Date.now()
        
        // Initialize the worker
        worker.postMessage({
          type: "init",
          keyBytes: raw,
          sessionId: cfg.id,
          suggestedName
        })
        
        channel.onmessage = (e) => {
          if (finished) return
          if (typeof e.data === "string" && e.data === "EOF") {
            worker.postMessage({ type: "eof" })
          } else {
            const buf = typeof e.data === "string" ? new TextEncoder().encode(e.data).buffer : e.data
            worker.postMessage({ type: "chunk", data: buf }, [buf])
          }
        }
        
        channel.onerror = (err) => fail(err)
        channel.onclose = () => { worker.postMessage({ type: "eof" }) }
      }

      peerConnection.onconnectionstatechange = () => {
        if (peerConnection.connectionState === "failed" || peerConnection.connectionState === "closed") {
          fail(new Error("P2P connection closed or failed"))
        }
      }

      const offer = await peerConnection.createOffer()
      await peerConnection.setLocalDescription(offer)
      
      const isWebKit = /iPad|iPhone|iPod/.test(navigator.userAgent) || 
                       (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ||
                       /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
      
      await fetch(`/session/signal/${cfg.downloadToken}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: offer.type,
          sdp: offer.sdp,
          browser: isWebKit ? "webkit" : "default"
        })
      })
      } catch (err) {
        fail(err)
      }
    })()
  })
}

async function run({ raw }) {
  elHint.textContent = "Connecting…"
  elStart.disabled = true
  elStart.textContent = "Running"
  elCancel.classList.remove("hidden")

  activeAbortController = new AbortController()
  const onCancel = () => activeAbortController.abort()
  elCancel.addEventListener("click", onCancel, { once: true })

  try {
    try {
      console.log("Attempting WebRTC P2P...")
      const success = await tryWebRTCDownload(raw)
      if (success) return
    } catch (e) {
      console.warn("WebRTC P2P failed, falling back to HTTP relay:", e)
    }

    let attempt = 0
    while (true) {
      attempt++
      if (activeAbortController.signal.aborted) return

      elHint.textContent = attempt > 1 ? `Reconnecting… (${attempt})` : "Connecting…"
      if (elMeter) elMeter.classList.remove("hidden")
      setBar(0)

      let res
      try {
        res = await fetch(`/d/${cfg.downloadToken}`, {
          method: "GET",
          headers: { accept: "application/octet-stream" },
          signal: activeAbortController.signal,
        })
      } catch {
        if (activeAbortController.signal.aborted) return
        await sleep(backoffMs(attempt))
        continue
      }

      if (!res.ok) {
        const err = await parseError(res)
        if (err === "done") {
          throw new Error("Transfer is finished. Ask the sender to start the transfer again.")
        }
        if (err === "not_found") {
          throw new Error("Session not found.")
        }
        // Retry on transient proxy/gateway errors (Cloudflare 524/502/503, etc.) and back-pressure
        if (err === "too_many_receivers" || res.status >= 500) {
          await sleep(backoffMs(attempt))
          continue
        }
        throw new Error(err || `download_failed_${res.status}`)
      }

      if (!res.body) {
        await sleep(backoffMs(attempt))
        continue
      }

      let plainBytes = 0
      let startTime = Date.now()

      // Initialize the worker for HTTP download
      const worker = new Worker("/static/download-worker.js", { type: "module" })
      let finished = false

      const completionPromise = new Promise((resResolve, resReject) => {
        worker.onmessage = (event) => {
          const msg = event.data
          if (msg.type === "progress") {
            plainBytes = msg.bytes
            setMeta(fileSize ? `${prettyBytes(plainBytes)} of ${prettyBytes(fileSize)}` : `${prettyBytes(plainBytes)} decrypted`)
            const elapsed = (Date.now() - startTime) / 1000
            if (elapsed > 0.5) {
              const speed = plainBytes / elapsed
              if (fileSize) {
                const eta = Math.round((fileSize - plainBytes) / speed)
                const etaStr = eta > 0 ? ` · ${eta}s left` : ""
                elHint.textContent = `Downloading · ${formatSpeed(speed)}${etaStr}`
                setBar(Math.min(1, plainBytes / fileSize))
              } else {
                elHint.textContent = `Downloading · ${formatSpeed(speed)}`
                setBar(0.12 + Math.min(0.88, (Math.log10(1 + plainBytes) / 8) * 0.88))
              }
            } else if (!fileSize) {
              setBar(0.12 + Math.min(0.88, (Math.log10(1 + plainBytes) / 8) * 0.88))
            }
          } else if (msg.type === "complete") {
            finished = true
            worker.terminate()
            resResolve({ file: msg.file, opfsName: msg.opfsName })
          } else if (msg.type === "error") {
            finished = true
            worker.terminate()
            resReject(new Error(msg.message))
          }
        }
      })

      worker.postMessage({
        type: "init",
        keyBytes: raw,
        sessionId: cfg.id,
        suggestedName
      })

      const reader = res.body.getReader()
      try {
        while (true) {
          if (activeAbortController.signal.aborted) {
            worker.postMessage({ type: "abort" })
            worker.terminate()
            return
          }
          const { value, done } = await reader.read()
          if (done) {
            worker.postMessage({ type: "eof" })
            break
          }
          if (value) {
            const buf =
              value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
                ? value.buffer
                : value.slice().buffer
            worker.postMessage({ type: "chunk", data: buf }, [buf])
          }
        }

        const { file, opfsName } = await completionPromise

        if (fileSize > 0 ? plainBytes !== fileSize : (!hasSize && plainBytes === 0)) {
          throw new Error(`Incomplete transfer: received ${plainBytes} bytes, expected ${fileSize} bytes`)
        }

        const url = URL.createObjectURL(file)
        sessionObjectUrls.add(url)
        const a = document.createElement("a")
        a.href = url
        a.download = suggestedName
        document.body.appendChild(a)
        a.click()
        a.remove()
        if (opfsName) sessionOpfsFiles.add(opfsName)
        setBar(1)
        setMeta(fileSize ? `${prettyBytes(plainBytes)} of ${prettyBytes(fileSize)} downloaded` : `${prettyBytes(plainBytes)} downloaded`)
        elHint.textContent = "Complete"
        elStart.disabled = false
        elStart.textContent = "Download again"
        elCancel.classList.add("hidden")
        if (elMeter) elMeter.classList.add("hidden")
        return
      } catch (e) {
        worker.postMessage({ type: "abort" })
        worker.terminate()
        if (activeAbortController.signal.aborted) return
        const msg = String(e?.message ?? e ?? "")
        if (msg.includes("bad_magic") || msg.includes("bad_chunk_index") || msg.includes("OperationError")) {
          await sleep(backoffMs(attempt))
          continue
        }
        throw e
      }
    }
  } finally {
    started = false
    elCancel.classList.add("hidden")
    elCancel.removeEventListener("click", onCancel)
    if (activeAbortController && activeAbortController.signal.aborted) {
      elHint.textContent = "Canceled"
      elStart.disabled = false
      elStart.textContent = "Start download"
    }
  }
}

function getKeyBytes() {
  if (!keyFrag) {
    showError("Missing key fragment. Use a link like /<id>#<key>.")
    return null
  }

  let raw
  try {
    raw = base64urlDecode(keyFrag)
  } catch {
    showError("bad_key")
    return null
  }
  if (raw.byteLength !== 32) {
    showError("bad_key_length")
    return null
  }
  return raw
}

function startOnce(raw) {
  if (started) return
  started = true
  run({ raw }).catch((e) => showError(String(e?.message ?? e ?? "error")))
}

function setBar(pct) {
  elBar.style.width = `${Math.round(pct * 100)}%`
}

function setMeta(text) {
  elMeta.textContent = text
}

window.addEventListener("beforeunload", (e) => {
  if (started && activeAbortController && !activeAbortController.signal.aborted) {
    e.preventDefault()
    e.returnValue = "You have an active download. Closing this page will stop it."
  }
})

// Best-effort cleanup of orphaned OPFS temp files left behind by older
// versions of this site (each download used to leak the full plaintext into
// OPFS and never delete it). The 24h TTL is safe for in-flight downloads or
// active upload shares in other tabs — only files older than a day are swept.
sweepStaleOpfs()

// OPFS files created during this tab's lifetime. We keep them alive for the
// entire session so the browser's download manager can stream from the Blob
// URL no matter how large the file or how slow the disk. All are cleaned up
// on pagehide; the 24h sweep above catches anything that escapes (tab crash,
// force-quit, etc.).
const sessionOpfsFiles = new Set()
const sessionObjectUrls = new Set()

window.addEventListener("pagehide", () => {
  for (const url of sessionObjectUrls) {
    URL.revokeObjectURL(url)
  }
  sessionObjectUrls.clear()
  if (sessionOpfsFiles.size === 0) return
  if (!navigator.storage?.getDirectory) return
  navigator.storage.getDirectory().then((root) => {
    for (const name of sessionOpfsFiles) {
      root.removeEntry(name).catch(() => {})
    }
    sessionOpfsFiles.clear()
  }).catch(() => {})
})

async function sweepStaleOpfs() {
  if (!navigator.storage?.getDirectory) return
  let root
  try {
    root = await navigator.storage.getDirectory()
  } catch {
    return
  }
  const ttlMs = 24 * 60 * 60 * 1000
  const now = Date.now()
  try {
    for await (const entry of root.values()) {
      if (entry.kind !== "file") continue
      const m = entry.name.match(/^sd(?:_enc)?_(\d+)_/)
      if (!m) continue
      const ts = Number(m[1])
      if (!Number.isFinite(ts) || now - ts < ttlMs) continue
      try { await root.removeEntry(entry.name) } catch {}
    }
  } catch {}
}

function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 B/s"
  const k = 1024
  const sizes = ["B/s", "KB/s", "MB/s", "GB/s"]
  const i = Math.max(0, Math.min(sizes.length - 1, Math.floor(Math.log(bytesPerSec) / Math.log(k))))
  return parseFloat((bytesPerSec / Math.pow(k, i)).toFixed(1)) + " " + sizes[i]
}

function setStep(name) {
  const steps = Array.from(document.querySelectorAll(".step"))
  for (const step of steps) {
    step.classList.remove("on")
    step.classList.remove("done")
  }
  const i = steps.findIndex((s) => s.getAttribute("data-step") === name)
  for (let j = 0; j < steps.length; j++) {
    if (j < i) steps[j].classList.add("done")
    if (j === i) steps[j].classList.add("on")
  }
}

function showError(msg) {
  elError.textContent = msg
  elError.classList.remove("hidden")
  elHint.textContent = "Error"
  started = false
  elStart.disabled = false
  elStart.textContent = "Start download"
}

function clearError() {
  elError.textContent = ""
  elError.classList.add("hidden")
}

function prettyBytes(n) {
  const u = ["B", "KB", "MB", "GB", "TB"]
  let v = n
  let i = 0
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 && i ? v.toFixed(1) : Math.round(v)} ${u[i]}`
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function backoffMs(attempt) {
  return Math.min(3000, 250 * Math.pow(1.6, Math.max(0, attempt - 1)))
}

async function safeText(res) {
  try {
    return await res.text()
  } catch {
    return ""
  }
}

async function parseError(res) {
  const ct = res.headers.get("content-type") || ""
  if (ct.includes("application/json")) {
    try {
      const body = await res.json()
      const e = body && typeof body.error === "string" ? body.error : ""
      if (e) return e
    } catch {}
  }
  return (await safeText(res)).trim()
}


document.addEventListener("click", async (e) => {
  const cliModalBtn = e.target?.closest?.('#btn-cli-modal') || e.target?.closest?.('#btn-cli-modal-dl')
  if (cliModalBtn) {
    const modal = document.getElementById("cli-modal")
    if (modal) {
      modal.classList.remove("hidden")
    }
    return
  }

  const tabBtn = e.target?.closest?.('.tab-btn')
  if (tabBtn) {
    const os = tabBtn.dataset.os
    const cliInstallCmd = document.getElementById("cli-install-cmd")
    const cliInstallKicker = document.getElementById("cli-install-kicker")
    
    if (cliInstallCmd) {
      if (os === "npm") {
        cliInstallCmd.value = "npm install -g streamdrop-cli"
        if (cliInstallKicker) cliInstallKicker.textContent = "Install with npm"
      } else if (os === "brew") {
        cliInstallCmd.value = "brew install AntonyLeons/tap/streamdrop-cli"
        if (cliInstallKicker) cliInstallKicker.textContent = "Install with Homebrew"
      } else if (os === "win") {
        cliInstallCmd.value = "scoop bucket add antonyleons https://github.com/AntonyLeons/scoop-bucket\nscoop install streamdrop-cli"
        if (cliInstallKicker) cliInstallKicker.textContent = "Install with Scoop"
      }
    }
    document.querySelectorAll(".tab-btn").forEach(btn => btn.classList.toggle("active", btn === tabBtn))
    return
  }

  const closeModalBtn = e.target?.closest?.('.close-modal') || (e.target?.classList.contains('modal-backdrop') ? e.target : null)
  if (closeModalBtn) {
    const modal = document.getElementById("cli-modal")
    if (modal) modal.classList.add("hidden")
    return
  }
  
  const btn = e.target?.closest?.("button[data-copy]")
  if (!btn) return

  let value = btn.dataset.copyValue
  if (!value) {
    const input = btn.previousElementSibling
    if (input && input.tagName === "INPUT") value = input.value
  }
  if (!value) return

  if (btn.textContent === "Copied") return
  try {
    await navigator.clipboard.writeText(value)
    const old = btn.textContent
    btn.style.minWidth = btn.offsetWidth + "px"
    btn.textContent = "Copied"
    setTimeout(() => { btn.textContent = old; btn.style.minWidth = "" }, 900)
  } catch {
    const input = btn.previousElementSibling
    if (input && input.tagName === "INPUT") {
      input.select()
      document.execCommand("copy")
    }
  }
})

window.addEventListener("unhandledrejection", (e) => showError(String(e.reason?.message ?? e.reason ?? "error")))
window.addEventListener("error", (e) => showError(String(e.error?.message ?? e.message ?? "error")))

const ua = navigator.userAgent
const isFacebookOrInstagram = /FBAN|FBAV|FB_IAB/i.test(ua) || /Instagram/i.test(ua) || /LinkedInApp/i.test(ua)
const isAndroid = /Android/i.test(ua)

if (isFacebookOrInstagram) {
  const elInAppWarn = document.getElementById("in-app-warning")
  if (elInAppWarn) {
    elInAppWarn.classList.remove("hidden")
    const elInAppText = document.getElementById("in-app-warning-text")
    if (elInAppText) {
      elInAppText.textContent = ""
      const strong = document.createElement("strong")
      strong.textContent = "Downloads are blocked inside Facebook/Instagram/LinkedIn!"
      elInAppText.appendChild(strong)
      if (isAndroid) {
        const currentUrlNoProtocol = window.location.href.replace(/^https?:\/\//, "")
        const intentUrl = `intent://${currentUrlNoProtocol}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(window.location.href)};end`
        elInAppText.appendChild(document.createTextNode(" Please open this page in Chrome to download files. "))
        const link = document.createElement("a")
        link.href = intentUrl
        link.style.display = "inline-block"
        link.style.marginTop = "8px"
        link.style.fontWeight = "bold"
        link.style.textDecoration = "underline"
        link.style.color = "inherit"
        link.textContent = "Tap here to open in Chrome \u2192"
        elInAppText.appendChild(link)
      } else {
        elInAppText.appendChild(
          document.createTextNode(" Please tap the menu icon (\u2022\u2022\u2022 or share) at the top/bottom and select "),
        )
        const safariStrong = document.createElement("strong")
        safariStrong.textContent = '"Open in Safari"'
        elInAppText.appendChild(safariStrong)
        elInAppText.appendChild(document.createTextNode(" to download this file."))
      }
    }
  }

  if (elStart) {
    if (isAndroid) {
      elStart.textContent = "Open in Chrome to download"
      elStart.addEventListener("click", (e) => {
        e.preventDefault()
        e.stopPropagation()
        const currentUrlNoProtocol = window.location.href.replace(/^https?:\/\//, '')
        const intentUrl = `intent://${currentUrlNoProtocol}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(window.location.href)};end`
        window.location.href = intentUrl
      }, { capture: true })
    } else {
      elStart.disabled = true
      elStart.textContent = "Downloads Blocked in WebView"
      elStart.style.opacity = "0.5"
      elStart.style.cursor = "not-allowed"
    }
  }
} else {
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const IOS_MAX_SIZE = 300 * 1024 * 1024 // 300 MB

  if (isIOS && fileSize > IOS_MAX_SIZE) {
    elError.textContent = `Warning: File size (${prettyBytes(fileSize)}) exceeds typical iOS Safari memory limits. StreamDrop will attempt to use OPFS for streaming, but if it fails, please use the CLI.`
    elError.classList.remove("hidden")
    if (elHint) elHint.textContent = "CLI Recommended for large files"
    if (elStart) {
      elStart.textContent = "Download anyway"
    }
    setMeta(`Ready to download ${suggestedName}${fileSize ? ` · ${prettyBytes(fileSize)}` : ""}`)
  } else {
    const autoKey = getKeyBytes()
    if (autoKey) {
      const isSafari = /^((?!chrome|android).)*safari/i.test(ua)
      if (isSafari || isIOS) {
        setMeta(`Ready to download ${suggestedName}${fileSize ? ` · ${prettyBytes(fileSize)}` : ""}`)
      } else {
        setMeta(`Starting ${suggestedName}…`)
        startOnce(autoKey)
      }
    }
  }
}
