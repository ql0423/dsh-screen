// Screenshot retention: bounded by age and by count.
//
// A full-screen frame is the most sensitive thing this plugin writes, and for a long time
// nothing deleted them: they piled up in %TEMP% for as long as the machine lived. Kept
// free of FFI so it can be tested without a desktop.
import { readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/** Only files this plugin wrote are ever swept — never anything else in the folder. */
export const SHOT_FILE = /^(screen|look|after)-[\d-]+\.png$/

let lastSweep = 0

/**
 * Delete old screenshots.
 *
 * @param {string} dir
 * @param {{maxAgeMs?:number, maxFiles?:number}} options
 * @returns {number} how many files were removed
 */
export function sweepShots(dir, { maxAgeMs = 24 * 3600 * 1000, maxFiles = 200 } = {}) {
  let removed = 0
  try {
    const entries = readdirSync(dir)
      .filter(name => SHOT_FILE.test(name))
      .map(name => {
        const path = join(dir, name)
        try { return { path, mtime: statSync(path).mtimeMs } } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime)
    const now = Date.now()
    for (let index = 0; index < entries.length; index++) {
      const stale = index >= maxFiles || now - entries[index].mtime > maxAgeMs
      if (!stale) continue
      try { unlinkSync(entries[index].path); removed++ } catch { /* someone else got it */ }
    }
  } catch { /* the directory may not exist yet */ }
  return removed
}

/** Sweep at most once every five minutes, from whichever frame is grabbed next. */
export function maybeSweep(dir, options) {
  const now = Date.now()
  if (now - lastSweep < 5 * 60 * 1000) return
  lastSweep = now
  sweepShots(dir, options)
}
