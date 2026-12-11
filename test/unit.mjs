// Unit tests that never touch the desktop: the decisions, not the pixels.
//
// Run: node test/unit.mjs
import { gate, hotkeyRisk, describeRisk } from '../src/safety.js'
import { splitAppSpec } from '../src/app-spec.js'
import { sweepShots } from '../src/retention.js'
import { sweepAudit, configureAudit, record, auditFile } from '../src/audit.js'
import { mkdtempSync, writeFileSync, utimesSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
let failed = 0
function equal(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) { passed++; console.log(`✓ ${name}`) } else {
    failed++
    console.log(`✗ ${name}\n    期望 ${JSON.stringify(expected)}\n    实际 ${JSON.stringify(actual)}`)
  }
}

// ---- hotkeyRisk: single keys are free, combinations must be on the allowlist
equal('alt+f4 判为关窗口', /关掉/.test(hotkeyRisk('alt+f4') ?? ''), true)
equal('Win+L 判为锁屏', /锁屏/.test(hotkeyRisk('win+l') ?? ''), true)
equal('Win+D 判为最小化全部', /最小化/.test(hotkeyRisk('win+d') ?? ''), true)
equal('Ctrl+Shift+Esc 判为任务管理器', /任务管理器/.test(hotkeyRisk('ctrl+shift+esc') ?? ''), true)
equal('Ctrl+C 在名单里，免确认', hotkeyRisk('ctrl+c'), null)
equal('单个字母免确认（打不出任何后果）', hotkeyRisk('a'), null)
equal('大写也能认出来', /关掉/.test(hotkeyRisk('ALT+F4') ?? ''), true)
equal('数组写法也能认出来', /关掉/.test(hotkeyRisk(['Alt', 'F4']) ?? ''), true)
equal('Ctrl+W 不在名单里', Boolean(hotkeyRisk('ctrl+w')), true)
equal('Win+E 不在名单里', Boolean(hotkeyRisk('win+e')), true)
equal('Alt+Tab 不在名单里（会切走前台）', Boolean(hotkeyRisk('alt+tab')), true)
equal('Ctrl+S 在名单里', hotkeyRisk('ctrl+s'), null)

// ---- gate: read-only is a hard block, not a speed bump
const readOnlyClick = gate('click', {}, { readOnly: true })
equal('只读模式拦下点击', readOnlyClick.allow, false)
equal('只读模式不给确认票（问也没用）', readOnlyClick.confirmable, false)
equal('只读模式放行 move', gate('move', {}, { readOnly: true }).allow, true)
equal('只读模式拦下 UIA 写操作', gate('uia:setvalue', {}, { readOnly: true }).allow, false)
equal('只读模式拦下按按钮', gate('uia:invoke', {}, { readOnly: true }, { controlName: '新建' }).allow, false)
equal('只读模式拦下切前台', gate('focus', {}, { readOnly: true }).allow, false)
equal('只读模式拦下写剪贴板', gate('clipboard:set', { text: 'x' }, { readOnly: true }).allow, false)

// ---- gate: 一次性确认票
const first = gate('open', { app: 'notepad.exe' }, {})
equal('open 第一次被拦', first.allow, false)
equal('拦下时给出确认票', typeof first.token, 'string')
equal('写 confirmed: true 不再算数', gate('open', { app: 'notepad.exe', confirmed: true }, {}).allow, false)

const retarget = gate('open', { app: 'cmd.exe', confirmToken: first.token }, {})
equal('拿一张票去开别的程序——不放行', retarget.allow, false)

const usable = gate('open', { app: 'notepad.exe' }, {})
equal('带正确的票重调——放行', gate('open', { app: 'notepad.exe', confirmToken: usable.token }, {}).allow, true)
equal('同一张票第二次——不放行', gate('open', { app: 'notepad.exe', confirmToken: usable.token }, {}).allow, false)

// ---- gate: 危险目标识别
equal('allowRisky 时 open 直接过', gate('open', { app: 'notepad.exe' }, { allowRisky: true }).allow, true)
equal('close 默认不追问（走 WM_CLOSE，程序自己会问保存）', gate('close', { window: 'x' }, {}).allow, true)
equal('危险热键要确认', gate('hotkey', { keys: 'alt+f4' }, {}).allow, false)
equal('安全热键直接放行', gate('hotkey', { keys: 'ctrl+c' }, {}).allow, true)
equal('往 cmd 里打字要确认', gate('type', { text: 'dir' }, {}, { process: 'cmd.exe' }).allow, false)
equal('往 PowerShell 里打字要确认', gate('type', { text: 'dir' }, {}, { process: 'powershell.exe' }).allow, false)
equal('往记事本里打字免确认', gate('type', { text: 'hi' }, {}, { process: 'notepad.exe' }).allow, true)
equal('按「删除」按钮要确认', gate('uia:invoke', {}, {}, { controlName: '删除' }).allow, false)
equal('按「提交订单」按钮要确认', gate('uia:invoke', {}, {}, { controlName: '提交订单' }).allow, false)
equal('按普通按钮免确认', gate('uia:invoke', {}, {}, { controlName: '新建' }).allow, true)
equal('往密码框写值要确认', gate('uia:setvalue', {}, {}, { password: true }).allow, false)
equal('往普通输入框写值免确认', gate('uia:setvalue', {}, {}, { password: false }).allow, true)
equal('写剪贴板默认要确认', gate('clipboard:set', { text: 'x' }, {}).allow, false)
equal('sensitive.clipboardSet=false 时直接写', gate('clipboard:set', { text: 'x' }, { sensitive: { clipboardSet: false } }).allow, true)

// ---- gate: 确认方式（宿主审批 / 本地票据 / 不确认）
equal('confirm=ask：交给宿主问，插件侧放行', gate('open', { app: 'x' }, { confirm: 'ask' }).allow, true)
equal('confirm=off：完全不问', gate('open', { app: 'x' }, { confirm: 'off' }).allow, true)
equal('confirm=token：仍要确认票', gate('open', { app: 'x' }, { confirm: 'token' }).allow, false)
equal('没设置 confirm 时按 token 走（保守）', gate('open', { app: 'x' }, {}).allow, false)

// ---- describeRisk：宿主审批与工具体共用同一张分类表
equal('认得出往终端打字', Boolean(describeRisk('type', { text: 'x' }, {}, { process: 'cmd.exe' })), true)
equal('认得出危险按钮名', Boolean(describeRisk('uia:invoke', {}, {}, { controlName: '提交订单' })), true)
equal('认得出往密码框写值', Boolean(describeRisk('uia:setvalue', {}, {}, { password: true })), true)
equal('普通点击不敏感', describeRisk('click', {}, {}, {}), null)

// ---- 八类敏感动作各自可关
const off = (key) => ({ sensitive: { [key]: false } })
const token = { confirm: 'token' }
equal('关掉 open 就不再问', gate('open', { app: 'x' }, { ...token, ...off('open') }).allow, true)
equal('close 默认不问', gate('close', { window: 'x' }, token).allow, true)
equal('显式打开 close 又会问', gate('close', { window: 'x' }, { ...token, sensitive: { close: true } }).allow, false)
equal('关掉 hotkey', gate('hotkey', { keys: 'alt+f4' }, { ...token, ...off('hotkey') }).allow, true)
equal('关掉 shellType', gate('type', { text: 'x' }, { ...token, ...off('shellType') }, { process: 'cmd.exe' }).allow, true)
equal('关掉 dangerousName', gate('uia:invoke', {}, { ...token, ...off('dangerousName') }, { controlName: '删除' }).allow, true)
equal('关掉 passwordField', gate('uia:setvalue', {}, { ...token, ...off('passwordField') }, { password: true }).allow, true)
equal('关掉 clipboardSet', gate('clipboard:set', { text: 'x' }, { ...token, ...off('clipboardSet') }).allow, true)
equal('没关的仍会问（open 除外都关，只剩 open）', gate('open', { app: 'x' }, { ...token, sensitive: { close: false, hotkey: false } }).allow, false)

// ---- splitAppSpec: how an app string is split before ShellExecute
equal('裸 exe', splitAppSpec('notepad.exe'), { file: 'notepad.exe', params: null })
equal('URL 整体当文件', splitAppSpec('https://github.com/ql0423/dsh-screen'), { file: 'https://github.com/ql0423/dsh-screen', params: null })
equal('exe 加参数', splitAppSpec('notepad.exe C:\\tmp\\a.txt'), { file: 'notepad.exe', params: 'C:\\tmp\\a.txt' })
equal('带引号的路径', splitAppSpec('"C:\\Program Files\\App\\app.exe" --flag'), { file: 'C:\\Program Files\\App\\app.exe', params: '--flag' })
equal('空字符串', splitAppSpec(''), null)

// ---- sweepShots: retention only ever touches this plugin's own files
const dir = mkdtempSync(join(tmpdir(), 'dsh-screen-test-'))
const shot = (name, ageMs) => {
  const path = join(dir, name)
  writeFileSync(path, 'x')
  const seconds = (Date.now() - ageMs) / 1000
  utimesSync(path, seconds, seconds)
}
shot('look-20260101-000000-000.png', 2 * 3600 * 1000)
shot('screen-20260101-000000-000.png', 1000)
shot('after-20260101-000000-000.png', 1000)
writeFileSync(join(dir, 'unrelated.png'), 'x')
equal('超过保留期的截图被删掉', sweepShots(dir, { maxAgeMs: 3600 * 1000, maxFiles: 100 }), 1)
equal('文件夹里别人的 png 不动', readdirSync(dir).includes('unrelated.png'), true)
equal('超出数量的再删最旧的', sweepShots(dir, { maxAgeMs: Infinity, maxFiles: 1 }), 1)
rmSync(dir, { recursive: true, force: true })

// ---- sweepAudit: 审计日志按天留存，默认 7 天
const auditDir = mkdtempSync(join(tmpdir(), 'dsh-screen-audit-'))
configureAudit(auditDir, 7)
writeFileSync(join(auditDir, 'actions-20200101.jsonl'), '{}\n')
writeFileSync(join(auditDir, 'actions-20991231.jsonl'), '{}\n')
writeFileSync(join(auditDir, 'notes.txt'), 'x')
equal('过期审计日志被删', sweepAudit(7), 1)
equal('未来日期的文件不动', existsSync(join(auditDir, 'actions-20991231.jsonl')), true)
equal('非日志文件不动', existsSync(join(auditDir, 'notes.txt')), true)
record({ tool: 'test' })
equal('当天文件按日期命名', /actions-\d{8}\.jsonl$/.test(auditFile()), true)
equal('日志真的写进去了', existsSync(auditFile()), true)
rmSync(auditDir, { recursive: true, force: true })

console.log(`\n=== ${passed}/${passed + failed} 通过 ===`)
process.exit(failed ? 1 : 0)
