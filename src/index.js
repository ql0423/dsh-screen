/**
 * dsh-screen — desktop eyes and hands for DSH.
 *
 * Gives the agent the four things a human has when sitting at this PC: see the
 * screen, list and raise windows, read the UI Automation tree of an app, and
 * inject real mouse/keyboard input. No floating ball, no separate window — the
 * commands stay in DSH.
 */
import { z, hasHostRuntime } from './runtime.js'
import { join } from 'node:path'
import { createTools, approvalDecision } from './tools.js'
import { DEFAULT_SAFE_HOTKEYS, DEFAULT_SENSITIVE } from './safety.js'
import { screenMetrics } from './win32.js'
import { shotDir } from './capture.js'
import { sweepShots } from './retention.js'
import { configureAudit, sweepAudit, record as auditEvent } from './audit.js'
import { stopUiaWorker } from './uia.js'
import { stopOverlay, warmOverlay } from './overlay.js'

export const name = 'dsh-screen'

/** The tools service is all this plugin needs. */
export const inject = ['tools']

const DEFAULT_EXCLUDED_PROCESSES = [
  'keepass.exe', 'keepassxc.exe', '1password.exe', 'bitwarden.exe',
  'lastpass.exe', 'enpass.exe', 'dashlane.exe',
]

const DEFAULTS = {
  readOnly: false,
  allowRisky: false,
  shotDir: '',
  observeMaxWidth: 1280,
  observeMaxHeight: 900,
  typeDelayMs: 0,
  requireFreshLookSeconds: 120,
  settleMs: 180,
  maxSequenceSteps: 24,
  uiaMinControls: 3,
  overlay: true,
  overlayIdleMs: 3000,
  cancelOnEsc: true,
  safeHotkeys: DEFAULT_SAFE_HOTKEYS,
  freshLookScope: 'target',
  confirm: 'ask',
  sensitive: DEFAULT_SENSITIVE,
  audit: true,
  auditDir: '',
  auditRetentionDays: 7,
  shotRetentionHours: 24,
  shotMaxFiles: 200,
  excludeProcesses: DEFAULT_EXCLUDED_PROCESSES,
}

export const Config = hasHostRuntime
  ? z.object({
    readOnly: z.boolean().default(false).description('只读模式：能看不能动手'),
    allowRisky: z.boolean().default(false).description('危险动作（开程序/关窗口/系统快捷键）免确认；默认关'),
    shotDir: z.string().description('截图存哪儿，默认系统临时目录下的 dsh-screen/shots'),
    observeMaxWidth: z.number().default(1280).description('动作后自动截图的最大宽度'),
    observeMaxHeight: z.number().default(900).description('动作后自动截图的最大高度'),
    typeDelayMs: z.number().default(0).description('逐字输入时每个字符之间的间隔毫秒数'),
    requireFreshLookSeconds: z.number().default(120).description('动手前多久内必须看过屏幕；0 或负数 = 关掉这项检查'),
    settleMs: z.number().default(180).description('动作后等画面重绘多久再截图，默认 180 毫秒'),
    maxSequenceSteps: z.number().default(24).description('screen_sequence 一批最多几步'),
    uiaMinControls: z.number().default(3).description('screen_look 的 auto 模式里，UIA 至少给出几个可操作控件才不截图'),
    overlay: z.boolean().default(true).description('动手时在屏幕顶部显示「DSH 正在操作你的电脑」状态条'),
    overlayIdleMs: z.number().default(3000).description('最后一次动作之后，状态条再停留多久才消失（毫秒）'),
    cancelOnEsc: z.boolean().default(true).description('按住 Esc 中断正在跑的动作/批次（用户侧刹车，默认开）'),
    safeHotkeys: z.array(z.string()).default(DEFAULT_SAFE_HOTKEYS).description('免确认的快捷键组合白名单；单个按键永远免确认，不在名单里的组合要一次性确认票'),
    sensitive: z.object({
      open: z.boolean().default(true).description('启动程序要确认'),
      close: z.boolean().default(false).description('关闭窗口要确认（默认关：走 WM_CLOSE，程序自己会问是否保存）'),
      hotkey: z.boolean().default(true).description('不在白名单里的组合键要确认'),
      shellType: z.boolean().default(true).description('往终端窗口里打字要确认'),
      dangerousName: z.boolean().default(true).description('控件名像「删除/卸载/提交/支付」时要确认'),
      passwordField: z.boolean().default(true).description('往密码框写值或打字要确认'),
      clipboardSet: z.boolean().default(true).description('写剪贴板要确认'),
      controlPath: z.boolean().default(true).description('按控件路径点击/打字要确认'),
    }).description('每一类敏感动作是否询问；把某一项设为 false 就不再问这一类'),
    freshLookScope: z.union(['target', 'any']).default('target').description('“动手前先看”的范围：target=必须看过同一个窗口，any=看过任意窗口即可'),
    confirm: z.union(['ask', 'token', 'off']).default('ask').description('敏感动作怎么确认：ask=走宿主的审批弹窗（推荐），token=用插件发的一次性确认票，off=完全不确认'),
    audit: z.boolean().default(true).description('把每次动作记进本地审计日志（不记输入内容，只记长度）'),
    auditDir: z.string().description('审计日志目录，默认是截图目录的上一级；按天写 actions-YYYYMMDD.jsonl'),
    auditRetentionDays: z.number().default(7).description('审计日志保留几天，按文件日期清理；0 = 永久保留'),
    shotRetentionHours: z.number().default(24).description('截图保留多少小时，超过就自动删（0 = 不按时间删）'),
    shotMaxFiles: z.number().default(200).description('最多保留多少张截图，超出删最旧的'),
    excludeProcesses: z.array(z.string()).default(DEFAULT_EXCLUDED_PROCESSES).description('这些程序的窗口永远不截（整屏截图里会被涂黑）'),
  }).volatile()
  : undefined

/**
 * A `.volatile()` Config field arrives as a cosmokit reference (`{ get() }`), not the value
 * itself — that is what lets the Host edit it while the plugin keeps running. Detect it the
 * same way the framework does: a `get()` plus a symbol whose description names the tag.
 */
function isVolatileRef(value) {
  if (!value || typeof value !== 'object' || typeof value.get !== 'function') return false
  try {
    return Object.getOwnPropertySymbols(value).some(symbol => String(symbol).includes('cosmokit.volatile'))
  } catch {
    return false
  }
}

function unwrap(value) {
  return isVolatileRef(value) ? unwrap(value.get()) : value
}

/**
 * The resolved configuration, read through a live proxy so a Host edit to a volatile field
 * is visible on the next access instead of only after a plugin reload. Paths are derived
 * once (they create directories); everything else is read from the volatile source.
 */
function resolveConfig(config) {
  const source = isVolatileRef(config) ? config.get() : (config ?? {})
  const merged = { ...DEFAULTS }

  // Derived, non-live values: they have setup side effects.
  const configuredShotDir = unwrap(source.shotDir)
  merged.shotDir = configuredShotDir ? shotDir(configuredShotDir) : shotDir()
  merged.auditDir = unwrap(source.audit) === false
    ? ''
    : (unwrap(source.auditDir) || join(merged.shotDir, '..'))

  return new Proxy(merged, {
    get(target, prop) {
      if (typeof prop !== 'string' || !(prop in DEFAULTS)) return target[prop]
      const value = source[prop]
      if (value === undefined) return prop === 'sensitive'
        ? { ...DEFAULT_SENSITIVE }
        : target[prop]
      const plain = unwrap(value)
      // A partial `sensitive` mapping must not blank the categories it did not mention.
      return prop === 'sensitive' ? { ...DEFAULT_SENSITIVE, ...(plain ?? {}) } : plain
    },
  })
}

export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  const disposers = []

  // Audit log and retention are set up before anything can act, so the very first action
  // is already recorded and the first frame is not written into a folder nobody prunes.
  configureAudit(resolved.auditDir, resolved.auditRetentionDays)
  try {
    const dropped = sweepAudit(resolved.auditRetentionDays)
    if (dropped) ctx.logger?.info?.(`[dsh-screen] 清理了 ${dropped} 个过期审计日志`)
  } catch { /* retention is best-effort */ }
  try {
    const hours = Number(resolved.shotRetentionHours ?? 24)
    const removed = sweepShots(resolved.shotDir, {
      maxAgeMs: hours > 0 ? hours * 3600 * 1000 : Infinity,
      maxFiles: Math.max(1, Number(resolved.shotMaxFiles ?? 200)),
    })
    if (removed) ctx.logger?.info?.(`[dsh-screen] 清理了 ${removed} 张过期截图`)
  } catch { /* retention is best-effort, never a reason to fail the plugin */ }

  try {
    // Fail loudly at apply time rather than at the first click: if the FFI layer is
    // unavailable the plugin is useless, and a silent half-registration is worse.
    const metrics = screenMetrics()
    ctx.logger?.info?.(`[dsh-screen] ready: ${metrics.width}x${metrics.height}, ${metrics.monitors} monitor(s), shots in ${resolved.shotDir}`)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-screen] Win32 unavailable, tools will report the failure: ${error?.message ?? error}`)
  }

  if (resolved.overlay !== false) {
    // Warm the status pill now: it needs a second to start PowerShell and compile its form,
    // and a status line that shows up two seconds after the click is not a status line.
    try {
      warmOverlay()
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-screen] overlay unavailable, actions still work: ${error?.message ?? error}`)
    }
  }

  // Route sensitive calls through the host's approval seam: `tools/pre-execute` may return
  // `ask`, which the deployment answers with a human (or a machine) before dispatch. The
  // result is a real one-shot approval recorded in the session audit log, not a boolean the
  // model wrote for itself. Deployments without an answerer fail closed, which is why the
  // ticket flow stays available as an explicit fallback.
  if (resolved.confirm === 'ask') {
    try {
      ctx.on('tools/pre-execute', async (exec, next) => {
        const name = String(exec?.name ?? '')
        if (!name.startsWith('screen_')) return next()
        let why = null
        try {
          why = approvalDecision(name, exec.arguments ?? {}, resolved)
        } catch {
          return next() // classification failed: the tool body still fails closed
        }
        if (!why) return next()
        // Proof that the host gate ran, written where the user can find it.
        auditEvent({ tool: 'gate', verdict: 'ask', name, reason: why })
        return { kind: 'ask', reason: why, displayReason: { en: why, zh: why } }
      })
    } catch (error) {
      // An older host without the event would silently never ask; fall back to tickets.
      resolved.confirm = 'token'
      ctx.logger?.warn?.(`[dsh-screen] 接入宿主审批失败，改用确认票：${error?.message ?? error}`)
    }
  }

  for (const tool of createTools(ctx, resolved)) {
    // One colliding name must cost that one tool, never the rest of the set.
    try {
      const dispose = ctx.tools.register(tool)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-screen] could not register ${tool.name}: ${error?.message ?? error}`)
    }
  }

  const cleanup = () => {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* already gone with the plugin scope */ }
    }
    disposers.length = 0
    // Leave no stray PowerShell behind when the plugin goes away.
    try { stopUiaWorker() } catch { /* nothing warm to stop */ }
    try { stopOverlay() } catch { /* the pill was never shown */ }
  }
  try { ctx.on('dispose', cleanup) } catch { /* older host without a dispose event */ }
  return cleanup
}