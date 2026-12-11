// Where PowerShell actually lives.
//
// A bare `powershell.exe` is resolved through the current directory and PATH, so an
// executable planted next to the working directory could win. The absolute System32 path
// cannot be shadowed that way. Executing a bundled script with that interpreter is the
// one thing here that must not depend on the environment.
import { existsSync } from 'node:fs'
import { join } from 'node:path'

let cached = null

/** Absolute path to Windows PowerShell, or the bare name if the usual location is gone. */
export function powershellPath() {
  if (cached) return cached
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const absolute = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    cached = existsSync(absolute) ? absolute : 'powershell.exe'
  } catch {
    cached = 'powershell.exe'
  }
  return cached
}
