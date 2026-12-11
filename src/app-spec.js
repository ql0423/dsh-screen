// Splitting an `app` string before ShellExecute.
//
// Kept in its own module on purpose: it is pure string work with no FFI, so tests can
// exercise it without loading koffi or touching the desktop.
import { existsSync } from 'node:fs'

/**
 * Split an app spec into (file, parameters): "notepad.exe" → itself, "msedge.exe https://x"
 * → the exe plus its argument, and a quoted or existing path with spaces stays one file.
 *
 * @param {string} spec
 * @returns {{file: string, params: string|null}|null}
 */
export function splitAppSpec(spec) {
  const raw = String(spec ?? '').trim()
  if (!raw) return null
  const quoted = raw.match(/^"(.+?)"\s*(.*)$/)
  if (quoted) return { file: quoted[1], params: quoted[2] || null }
  if (/^[a-z]+:\/\//i.test(raw)) return { file: raw, params: null }
  const space = raw.indexOf(' ')
  if (space > 0) {
    const head = raw.slice(0, space)
    const rest = raw.slice(space + 1).trim()
    // "C:\Program Files\App\app.exe" — a real path with a space must not be split.
    try {
      if (!existsSync(head) && existsSync(raw)) return { file: raw, params: null }
    } catch { /* a URL-ish or odd string: split it */ }
    return { file: head, params: rest || null }
  }
  return { file: raw, params: null }
}
