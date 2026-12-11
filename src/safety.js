// The safety gate: what needs the partner's explicit go-ahead before the hands move.
//
// Three questions, in order:
//   1. May this run at all in the current mode? (read-only blocks everything but `move`)
//   2. Is it sensitive? (open / close / typing into a shell / dangerous hotkey / clipboard write)
//   3. If sensitive, did the partner already say yes — proven by a single-use ticket?
//
// A ticket is not a human signature: the model still decides to ask. What it does buy is
// that a confirmation cannot be guessed, reused, or carried over to another action, and
// that every confirmed action has a token that was issued for exactly that action.
import { createHash, randomBytes } from 'node:crypto'

/** Actions that change nothing and may therefore run even in read-only mode. */
export const READONLY_ALLOWED = new Set(['move'])

/** Control names that mean "this button finishes or destroys something". */
const DANGEROUS_CONTROL = /删除|移除|清空|卸载|格式化|恢复出厂|重置|注销|退出登录|提交|支付|付款|转账|下单|购买|确认订单|delete|remove|uninstall|format|reset|erase|wipe|submit|pay|purchase|checkout|transfer|sign out|log out/i

/**
 * Key combinations that are safe without asking. A single key (no modifier) is always
 * allowed: pressing "a" or "f5" on its own cannot close, launch or sign out anything.
 */
export const DEFAULT_SAFE_HOTKEYS = [
  'ctrl+a', 'ctrl+c', 'ctrl+v', 'ctrl+x', 'ctrl+z', 'ctrl+y', 'ctrl+s', 'ctrl+f',
  'ctrl+shift+s', 'ctrl+shift+v', 'ctrl+shift+f',
  'ctrl+tab', 'ctrl+shift+tab', 'ctrl+enter', 'shift+enter', 'alt+enter',
  'ctrl+insert', 'shift+insert',
]

const MODIFIERS = new Set(['ctrl', 'control', 'alt', 'shift', 'win', 'meta'])
const MODIFIER_ORDER = ['ctrl', 'alt', 'shift', 'win', 'meta']

/** Process names whose window turns "type" into "run a command". */
export const SHELL_PROCESSES = new Set([
  'cmd.exe', 'powershell.exe', 'pwsh.exe', 'windowsterminal.exe', 'conhost.exe',
  'mintty.exe', 'bash.exe', 'wsl.exe', 'ubuntu.exe', 'ssh.exe', 'putty.exe',
  'wt.exe', 'conemu64.exe', 'alacritty.exe', 'wezterm-gui.exe', 'hyper.exe',
])

/** How long an issued ticket stays usable. */
const TICKET_TTL_MS = 60_000

/** token → { action, signature, expires } */
const tickets = new Map()

function sha(value) {
  return createHash('sha1').update(value).digest('hex').slice(0, 16)
}

/** Only these arguments decide what a ticket is for; the rest cannot retarget it. */
const SIGNED_KEYS = [
  'app', 'window', 'keys', 'text', 'key', 'path', 'name', 'value', 'control',
  'x', 'y', 'imageX', 'imageY', 'toX', 'toY', 'deltaX', 'deltaY', 'action',
]

/**
 * A fingerprint of "what exactly is being authorised": the action, the arguments that
 * change its effect, and the target process/control the caller resolved.
 */
export function signatureOf(action, args = {}, context = {}) {
  const parts = [String(action)]
  for (const key of SIGNED_KEYS) {
    if (args?.[key] !== undefined && args?.[key] !== null) parts.push(`${key}=${String(args[key])}`)
  }
  if (context?.process) parts.push(`process=${context.process}`)
  if (context?.controlName) parts.push(`control=${context.controlName}`)
  return sha(parts.join('\u0001'))
}

function issueTicket(action, args, context) {
  const token = randomBytes(4).toString('hex')
  tickets.set(token, {
    action,
    signature: signatureOf(action, args, context),
    expires: Date.now() + TICKET_TTL_MS,
  })
  return token
}

/** Spend a ticket: right action, right target, unexpired, unused. */
export function consumeTicket(action, args, token, context = {}) {
  if (typeof token !== 'string' || !token) return false
  const entry = tickets.get(token)
  if (!entry) return false
  tickets.delete(token)
  if (entry.expires < Date.now()) return false
  if (entry.action !== action) return false
  return entry.signature === signatureOf(action, args, context)
}

/** Drop expired tickets; called on every issue so the map cannot grow forever. */
function prune() {
  const now = Date.now()
  for (const [token, entry] of tickets) if (entry.expires < now) tickets.delete(token)
}

export function pendingTickets() {
  prune()
  return tickets.size
}

/** `['Ctrl', 'Shift', 'S']` → `'ctrl+shift+s'`; modifiers in a fixed order. */
export function normalizeKeys(keys) {
  const list = (Array.isArray(keys) ? keys : String(keys).split('+'))
    .map(key => String(key).trim().toLowerCase())
    .filter(Boolean)
  const mods = MODIFIER_ORDER.filter(mod => list.includes(mod) || (mod === 'ctrl' && list.includes('control')))
  const rest = list.filter(key => !MODIFIERS.has(key))
  return [...mods, ...rest].join('+')
}

/** True when the process behind the target window is a command shell. */
export function isShellProcess(processName) {
  const name = String(processName ?? '').split(/[\\/]/).pop().toLowerCase()
  return SHELL_PROCESSES.has(name)
}

/** True when a control name reads like a destructive or committing button. */
export function controlNameLooksDangerous(name) {
  return DANGEROUS_CONTROL.test(String(name ?? ''))
}

/**
 * Why this hotkey is risky, or null when it is safe.
 *
 * A single key without modifiers is safe (it cannot close, launch or sign out anything).
 * A combination must appear in the safe list: an allowlist, because the set of
 * "harmless" combinations is small and stable while the set of harmful ones is not.
 *
 * @param {string|string[]} keys
 * @param {string[]} [safeHotkeys]
 * @returns {string|null} why it is risky
 */
export function hotkeyRisk(keys, safeHotkeys = DEFAULT_SAFE_HOTKEYS) {
  const normalized = normalizeKeys(keys)
  if (!normalized) return null
  const parts = normalized.split('+')
  const hasModifier = parts.some(part => MODIFIERS.has(part))
  if (!hasModifier) return null

  const safe = new Set((Array.isArray(safeHotkeys) ? safeHotkeys : DEFAULT_SAFE_HOTKEYS).map(entry => normalizeKeys(entry)))
  if (safe.has(normalized)) return null

  // Name the familiar ones so the refusal reads like a sentence, not a policy.
  if (normalized.includes('alt') && normalized.includes('f4')) return '会关掉当前前台窗口'
  if (normalized === 'ctrl+shift+esc') return '会打开任务管理器'
  if (normalized === 'ctrl+alt+delete') return '是安全注意序列（系统会拦下）'
  if (normalized === 'win+l') return '会锁屏'
  if (normalized === 'win+d') return '会最小化全部窗口'
  if (normalized === 'win+r') return '会打开运行对话框'
  if (normalized === 'win+x') return '会打开系统快捷菜单'
  if (normalized === 'win+e') return '会打开文件资源管理器'
  if (normalized === 'win+q' || normalized === 'win+s') return '会弹出搜索并抢走焦点'
  if (normalized === 'alt+tab') return '会把前台切到别的窗口'
  if (normalized === 'ctrl+w') return '会关掉当前标签页或窗口'
  return `不在免确认的快捷键名单里（${normalized}）`
}

/**
 * Is this action sensitive, and why?
 * Exported so the host gate (`tools/pre-execute`) and the tool body classify a call the
 * same way instead of growing two drifting copies of this table.
 * @returns {string|null} reason, or null when it may run without asking
 */
export function describeRisk(action, args, config, context = {}) {
  return sensitivity(action, args, config, context)
}

/**
 * Is this action sensitive, and why?
 * @returns {string|null} reason, or null when it may run without asking
 */
/**
 * Which categories of action need a human's go-ahead. Every one of them is a config key
 * (`sensitive.<key>`), because "how much should this machine ask me" is the user's call,
 * not a policy the plugin should hard-code. Defaults are the cautious reading of each risk.
 */
export const DEFAULT_SENSITIVE = {
  open: true,          // 启动程序：以用户身份运行任意 exe / 协议
  close: false,        // 关闭窗口：走 WM_CLOSE，程序自己会问"保存吗"，默认不问
  hotkey: true,        // 不在白名单里的组合键：可能锁屏、切走前台、关窗口
  shellType: true,     // 往终端打字：等于执行命令
  dangerousName: true, // 控件名像"删除/卸载/提交/支付"：一次点击就能造成后果
  passwordField: true, // 往密码框写值：凭据相关
  clipboardSet: true,  // 写剪贴板：可配合 ctrl+v 带进任何输入框
  controlPath: true,   // 带 control 的点击/打字：执行前不知道按钮叫什么，保守询问
}

/** Is one sensitive category switched on? Missing settings fall back to the defaults. */
export function sensitiveEnabled(config, key) {
  const table = config?.sensitive ?? {}
  const value = table[key]
  return value === undefined ? DEFAULT_SENSITIVE[key] !== false : value !== false
}

function sensitivity(action, args, config, context) {
  if (action === 'open' && sensitiveEnabled(config, 'open')) return '启动新程序'
  if (action === 'close' && sensitiveEnabled(config, 'close')) return '关闭窗口'

  if (action === 'hotkey' && sensitiveEnabled(config, 'hotkey')) {
    const why = hotkeyRisk(args?.keys ?? '', config?.safeHotkeys)
    if (why) return `这个快捷键${why}`
    return null
  }

  if (action === 'type') {
    const process = context?.process ?? ''
    if (sensitiveEnabled(config, 'shellType') && isShellProcess(process)) {
      return `往终端窗口（${process}）里打字等于执行命令`
    }
    if (sensitiveEnabled(config, 'dangerousName') && context?.controlName && controlNameLooksDangerous(context.controlName)) {
      return `输入的目标是「${context.controlName}」，看起来会提交或删除东西`
    }
    if (sensitiveEnabled(config, 'passwordField') && context?.password) {
      return '要往密码框里打字'
    }
    return null
  }

  if (action === 'uia:invoke') {
    const name = context?.controlName ?? ''
    if (sensitiveEnabled(config, 'dangerousName') && name && controlNameLooksDangerous(name)) {
      return `要按的按钮「${name}」看起来会删除或提交东西`
    }
    return null
  }

  if (action === 'uia:setvalue') {
    if (sensitiveEnabled(config, 'passwordField') && context?.password) return '要往密码框里写内容'
    const name = context?.controlName ?? ''
    if (sensitiveEnabled(config, 'dangerousName') && name && controlNameLooksDangerous(name)) {
      return `输入的目标是「${name}」，看起来会提交或删除东西`
    }
    return null
  }

  if (action === 'clipboard:set' && sensitiveEnabled(config, 'clipboardSet')) {
    return '改写剪贴板（可能被后续的 ctrl+v 带进任何输入框）'
  }

  return null
}

/**
 * Decide whether an action may run now.
 *
 * @param {string} action
 * @param {object} args
 * @param {{readOnly?:boolean, allowRisky?:boolean, safeHotkeys?:string[], clipboard?:string}} config
 * @param {{process?:string, controlName?:string}} [context] what the caller resolved about the target
 * @returns {{allow:boolean, reason?:string, confirmable?:boolean, token?:string, via?:string}}
 */
export function gate(action, args = {}, config = {}, context = {}) {
  if (config.readOnly && !READONLY_ALLOWED.has(action)) {
    return {
      allow: false,
      confirmable: false,
      reason: `插件现在处于只读模式（readOnly），只能看不能动：${action} 被拦下。让主人把 dsh-screen 配置里的 readOnly 关掉才能动手。`,
    }
  }

  const reason = sensitivity(action, args, config, context)
  if (!reason) return { allow: true }

  if (config.allowRisky === true) return { allow: true, via: 'allowRisky' }

  // `confirm: 'ask'` means the host already asked a human through tools/pre-execute —
  // the execute-side gate must not ask a second time. `off` skips asking entirely.
  // Anything else (including an absent setting) keeps the local ticket flow.
  if (config.confirm === 'off') return { allow: true, via: 'off' }
  if (config.confirm === 'ask') return { allow: true, via: 'ask' }

  if (consumeTicket(action, args, args?.confirmToken, context)) {
    return { allow: true, via: 'ticket' }
  }

  prune()
  return {
    allow: false,
    confirmable: true,
    reason,
    token: issueTicket(action, args, context),
  }
}

/** Format a refusal for the model, including how to confirm it properly. */
export function explainRefusal(verdict) {
  if (verdict?.allow) return ''
  if (!verdict?.confirmable) return `⛔ 安全闸拦下：${verdict?.reason ?? '这个动作被拒绝了'}`
  return [
    `⛔ 安全闸拦下：${verdict.reason}。`,
    `先跟主人说清楚你要做什么、为什么，等主人点头；然后带 confirmToken: "${verdict.token}" 重新调用。`,
    '这张票 60 秒内有效、只能用一次，而且只对这一次的动作有效——换个参数要重新申请。',
  ].join('')
}
