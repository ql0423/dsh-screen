/**
 * The "I am driving your computer" pill.
 *
 * Why it exists: while the agent works, it usually raises other windows, so the user is
 * looking at some other app and cannot see DSH's progress. A status line that says the
 * machine is being driven is not decoration — without it the user cannot tell a stuck
 * agent from an idle one.
 *
 * It lives in a separate PowerShell process (a WinForms pill) because the host has no
 * window of its own to draw into. The helper is always-on-top, click-through, never
 * takes focus, and is kept out of Alt+Tab. If it cannot start, actions still work:
 * losing the indicator must never make the plugin unusable.
 *
 * The helper acknowledges each `show` once the window is actually on screen. That matters
 * on a cold start: WinForms takes one to two seconds to compile, and a hide timer started
 * when the line was written would swallow most of the pill's visible life — which is
 * exactly the "it flashes by" complaint.
 */
import { spawn } from 'node:child_process'
import { powershellPath } from './pwsh.js'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

/** How long the pill stays after the last action, unless the plugin config says otherwise. */
export const OVERLAY_IDLE_DEFAULT = 3000

/** If an older helper never acknowledges, hide on this schedule instead of never. */
const ACK_TIMEOUT_MS = 2500

let child = null
let hideTimer = null
let ackTimer = null
let reapTimer = null
let lastError = ''
let lastPulseAt = 0
let outBuffer = ''
/** The pulse waiting for the helper's `shown` acknowledgement. */
let pending = null
let pulseSeq = 0

/** The helper takes a second or two to compile its WinForms bits; idle it away after a while. */
const IDLE_KILL_MS = 10 * 60 * 1000

function alive() {
  return Boolean(child) && !child.killed && child.exitCode === null
}

function onShown() {
  if (ackTimer) {
    clearTimeout(ackTimer)
    ackTimer = null
  }
  const wait = pending
  pending = null
  scheduleHide(wait ? wait.idleMs : OVERLAY_IDLE_DEFAULT)
}

function ensureChild() {
  if (alive()) return child
  try {
    // The interpreter is an absolute path: a bare name would be resolved through PATH.
    // -ExecutionPolicy Bypass only lifts the policy for this bundled script, whose path
    // is fixed inside the package; nothing here is generated or downloaded.
    child = spawn(powershellPath(), [
      '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'overlay.ps1'),
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (error) {
    lastError = error?.message ?? String(error)
    child = null
    return null
  }
  child.on('error', (error) => {
    lastError = error?.message ?? String(error)
    child = null
  })
  child.on('exit', () => { child = null })
  // stdout carries the `shown` acknowledgements; stderr is kept for diagnostics only, so
  // the pill never shouts into the chat.
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk) => {
    outBuffer += chunk
    let index = outBuffer.indexOf('\n')
    while (index >= 0) {
      const line = outBuffer.slice(0, index).trim()
      outBuffer = outBuffer.slice(index + 1)
      if (line === 'shown') onShown()
      index = outBuffer.indexOf('\n')
    }
  })
  child.stderr?.on('data', (chunk) => { lastError = String(chunk).slice(0, 300) })
  child.stdin?.on('error', () => { /* the helper died; the next pulse restarts it */ })
  armReaper()
  return child
}

/** Keep one idle PowerShell around at most, and only while the plugin is actually in use. */
function armReaper() {
  if (reapTimer) return
  reapTimer = setInterval(() => {
    if (!alive()) {
      clearInterval(reapTimer)
      reapTimer = null
      return
    }
    if (Date.now() - lastPulseAt > IDLE_KILL_MS) {
      stopOverlay()
    }
  }, 60 * 1000)
  reapTimer.unref?.()
}

/**
 * Start the pill before the first action, so the very first pulse is not two seconds late.
 * Safe to call when the overlay is disabled: it simply never gets called.
 */
export function warmOverlay() {
  lastPulseAt = Date.now()
  return Boolean(ensureChild())
}

function send(line) {
  const proc = child
  if (!alive() || !proc.stdin?.writable) return false
  try {
    proc.stdin.write(`${line}\n`)
    return true
  } catch (error) {
    lastError = error?.message ?? String(error)
    return false
  }
}

function scheduleHide(idleMs) {
  if (hideTimer) clearTimeout(hideTimer)
  hideTimer = setTimeout(() => {
    hideTimer = null
    send('hide')
  }, Math.max(400, idleMs))
  hideTimer.unref?.()
}

/**
 * Show the pill now, and keep it up until the actions stop for `idleMs` — counted from the
 * moment the window is actually visible, not from the moment the line was written.
 * Every action calls this, so a burst of steps keeps one pill up instead of flickering.
 */
export function pulseOverlay(text, idleMs = OVERLAY_IDLE_DEFAULT) {
  lastPulseAt = Date.now()
  const seq = ++pulseSeq
  // A new action extends the pill: drop the pending hide before asking for a fresh show.
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
  pending = { seq, idleMs }
  ensureChild()
  if (!send(`show ${Buffer.from(text, 'utf8').toString('base64')}`)) {
    pending = null
    return false
  }
  if (ackTimer) clearTimeout(ackTimer)
  ackTimer = setTimeout(() => {
    ackTimer = null
    if (pending && pending.seq === seq) {
      pending = null
      scheduleHide(idleMs)
    }
  }, ACK_TIMEOUT_MS)
  ackTimer.unref?.()
  return true
}

export function hideOverlay() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
  if (ackTimer) {
    clearTimeout(ackTimer)
    ackTimer = null
  }
  pending = null
  send('hide')
}

/** Stop the helper process; called when the plugin is disposed. */
export function stopOverlay() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
  if (ackTimer) {
    clearTimeout(ackTimer)
    ackTimer = null
  }
  pending = null
  const proc = child
  if (!proc) return
  try { proc.stdin?.write('quit\n') } catch { /* it is already gone */ }
  const killer = setTimeout(() => {
    try { proc.kill() } catch { /* nothing left to kill */ }
  }, 1000)
  killer.unref?.()
  child = null
}

export function overlayStatus() {
  return { running: alive(), error: lastError }
}
