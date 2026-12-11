// Append-only record of what the hands did.
//
// One file per day (`actions-YYYYMMDD.jsonl`) so "what happened last Tuesday" is a file
// lookup instead of a grep. Old files are pruned by age, because a log that only grows is
// a liability: it is structured metadata about the user's screen and it never expires.
//
// Local only, nothing leaves the machine. Text the model typed or read is never recorded
// verbatim — only lengths and identities — because an audit log that copies passwords is
// just a second place to leak them from.
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const DAY_FILE = /^actions-(\d{8})\.jsonl$/

let directory = ''
let retentionDays = 7
let currentDay = ''
let currentFile = ''

function dayStamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

/**
 * Point the log at a directory. An empty directory disables it entirely.
 * @param {string} dir
 * @param {number} days how many days of files to keep; <= 0 keeps everything
 */
export function configureAudit(dir, days = 7) {
  directory = dir || ''
  retentionDays = Number.isFinite(Number(days)) ? Number(days) : 7
  currentDay = ''
  currentFile = ''
}

/** The file currently being appended to (empty until the first record). */
export function auditFile() {
  return currentFile
}

/**
 * Delete day files older than the retention window. Only files matching our own naming
 * pattern are considered, so pointing the log at a shared folder is not destructive.
 * @returns {number} how many files were removed
 */
export function sweepAudit(days = retentionDays) {
  if (!directory) return 0
  const keep = Number(days)
  if (!Number.isFinite(keep) || keep <= 0) return 0
  const cutoff = dayStamp(new Date(Date.now() - keep * 24 * 3600 * 1000))
  let removed = 0
  try {
    for (const name of readdirSync(directory)) {
      const match = DAY_FILE.exec(name)
      if (!match) continue
      // The name carries the day, so a copied or restored file still expires by its date.
      if (match[1] >= cutoff) continue
      try {
        unlinkSync(join(directory, name))
        removed++
      } catch { /* someone else got it */ }
    }
  } catch { /* the directory may not exist yet */ }
  return removed
}

/**
 * One JSON line per event. Never throws: an audit log that can break an action is worse
 * than no audit log at all.
 */
export function record(entry) {
  if (!directory) return
  try {
    mkdirSync(directory, { recursive: true })
    const day = dayStamp()
    if (day !== currentDay) {
      // A new day: switch files, and take the chance to drop the ones that expired.
      currentDay = day
      currentFile = join(directory, `actions-${day}.jsonl`)
      sweepAudit(retentionDays)
    }
    appendFileSync(currentFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8')
  } catch { /* disk full, permissions, whatever: the action still matters more */ }
}

/** Whether the given day file exists (used by tests and by `screen_status`). */
export function auditLogSize() {
  if (!directory) return 0
  try {
    const file = currentFile || join(directory, `actions-${dayStamp()}.jsonl`)
    return statSync(file).size
  } catch {
    return 0
  }
}
