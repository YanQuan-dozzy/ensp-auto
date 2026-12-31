// 生产构建 + 真实沙箱 preload。仅在测试用户目录运行，IPC 使用固定的离线演示数据。
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')

const root = path.resolve(__dirname, '../..')
const userData = path.join(root, 'tests/.build/smoke-profile')
fs.mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)
app.disableHardwareAcceleration()

async function smoke() {
  const { DEFAULT_SETTINGS } = await import(pathToFileURL(path.join(root, 'tests/.build/harness.mjs')).href)
  const device = { id: '127.0.0.1:2001', name: 'AR1', port: 2001, connected: true, encoding: 'utf8' }
  const topology = {
    nodes: [{ id: 'ar1', name: 'AR1', role: 'router', x: 120, y: 120 }],
    links: [], updatedAt: 1
  }
  const skills = ['ospf', 'vlan'].map(id => ({
    id, name: id.toUpperCase(), description: id + ' 检查', scope: [], enabled: false, builtin: false, updatedAt: 1
  }))
  const replies = {
    'settings:get': { settings: DEFAULT_SETTINGS, hasApiKey: false, configuredProfileIds: [] },
    'device:list': [device], 'topology:get': topology,
    'session:list': [], 'session:resumable': [], 'skills:list': skills, 'mcp:servers': [],
    'goals:get': { goals: [] }, 'app:info': { version: 'test' },
    'app:storage': { userDataDir: 'source', entries: [], totalBytes: 0 },
    'app:pick-dir': 'destination',
    'app:change-user-data-dir': {
      success: false, needsRestart: false, error: '部分数据未复制，仍在使用原目录',
      conflicts: ['config.json'], failedFiles: ['session.jsonl'], migratedFiles: 1
    },
    'window:is-maximized': false, 'window:is-always-on-top': false,
    'terminal:buffer': { encoding: 'utf8', seq: 1, segments: [{ seq: 1, data: 'Banner-1\r\n', fromAgent: false }] },
    'terminal:resize': true, 'agent:run': { started: true }
  }
  for (const [key, value] of Object.entries(replies)) ipcMain.handle(key, () => value)
  let releaseFirst
  const firstSkill = new Promise(resolve => { releaseFirst = resolve })
  ipcMain.handle('skills:get', async (_e, { id }) => {
    if (id === 'ospf') await firstSkill
    return { ...skills.find(s => s.id === id), content: '# ' + id }
  })
  ipcMain.handle('skills:set-enabled', (e, { id, enabled }) => {
    const item = skills.find(s => s.id === id)
    item.enabled = enabled
    e.sender.send('skills:updated', skills)
    return skills
  })
  let relaunches = 0
  ipcMain.handle('app:relaunch', () => { relaunches++ })
  const win = new BrowserWindow({
    show: false, width: 1480, height: 920,
    webPreferences: {
      preload: path.join(root, 'out/preload/index.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false
    }
  })
  const wc = win.webContents
  const errors = []
  wc.on('console-message', (details) => {
    if (details.level === 'error') errors.push(details.message)
  })
  wc.on('preload-error', (_e, _file, error) => errors.push(error.message))
  const evaluate = (expression) => wc.executeJavaScript(expression)
  async function until(expression) {
    const timeout = Date.now() + 8000
    do {
      if (await evaluate(expression)) return
      await delay(40)
    } while (Date.now() < timeout)
    throw new Error('等待超时 ' + expression + '\n' + errors.join('\n') + '\n' + await evaluate('document.body.innerText.slice(0, 600)'))
  }
  const emit = (event) => wc.send('agent:event', { sessionId: 'main', runtime: 'mock', event })
  await win.loadFile(path.join(root, 'out/renderer/index.html'))
  await until("document.body.innerText.includes('未连接设备终端') && !!document.querySelector('.device-item')")
  const resources = await evaluate("performance.getEntriesByType('resource').map((r) => r.name)")
  assert.ok(!resources.some((url) => /TerminalPane-|TopologyCanvas-|FormattedMarkdown-|autoLayout-|McpDialog-/.test(url)))
  await evaluate(`{
    const box = document.querySelector('.agent-input-box textarea')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, '测试')
    box.dispatchEvent(new Event('input', { bubbles: true }))
  }`)
  await until("!document.querySelector('.agent-send-btn').disabled")
  await evaluate("document.querySelector('.agent-send-btn').click()")
  await until("document.querySelector('.agent-input-box textarea').placeholder.includes('执行中')")
  emit({ type: 'session_bound', rootId: 's-00000001' })
  emit({ type: 'text', delta: '**第一段' })
  await until("document.querySelector('.md-streaming')?.textContent === '**第一段'")
  emit({ type: 'text', delta: '完成**' })
  await until("document.querySelector('.md-streaming')?.textContent === '**第一段完成**'")
  emit({ type: 'done', reason: 'completed', ms: 120 })
  await until("document.querySelector('.md-body strong')?.textContent === '第一段完成'")
  assert.equal(await evaluate("document.querySelectorAll('.turn-final-response').length"), 1)
  await evaluate("document.querySelector('.device-item').click()")
  await until("!!document.querySelector('.terminal-host .xterm')")
  const screen = "document.querySelector('.terminal-host .xterm-rows')?.textContent"
  await until(`${screen}?.includes('Banner-1')`)
  const sendTerminal = (seq, chunk) => wc.send('terminal:data', {
    deviceId: device.id, fromAgent: false, encoding: 'utf8', seq, chunk: Buffer.from(chunk)
  })
  sendTerminal(1, 'Banner-1\r\n')
  const bytes = Buffer.from('接口状态正常')
  sendTerminal(2, bytes.subarray(0, 2))
  sendTerminal(3, bytes.subarray(2))
  await until(`${screen}?.includes('接口状态正常')`)
  assert.equal((await evaluate(screen)).split('Banner-1').length, 2)
  wc.send('terminal:cleared', { deviceId: device.id, seq: 3 })
  sendTerminal(3, 'stale')
  sendTerminal(4, 'AfterClear')
  await until(`${screen}?.includes('AfterClear')`)
  assert.doesNotMatch(await evaluate(screen), /Banner-1|接口状态正常|stale/)
  await evaluate("document.querySelector('.tab[title^=拓扑画布]').click()")
  await until("!!document.querySelector('.react-flow__node')")
  await evaluate("document.querySelector('.tab[title^=技能库]').click()")
  await until("document.querySelectorAll('.skills-panel .skill-item').length === 2")
  await evaluate("document.querySelectorAll('.skill-item').forEach(el => el.click())")
  const skillBody = "document.querySelector('.skills-editor-content textarea')?.value"
  await until(`${skillBody} === '# vlan'`)
  releaseFirst()
  await evaluate("document.querySelectorAll('.skill-toggle input').forEach(el => el.click())")
  await until("document.querySelectorAll('.skill-toggle input:checked').length === 2")
  assert.ok(skills.every(s => s.enabled))
  assert.equal(await evaluate(skillBody), '# vlan')
  await evaluate("document.querySelector('button[title^=设置]').click()")
  await until("!!document.querySelector('.nav-item')")
  const clickButton = async (text) => {
    const button = `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)})`
    await until(`!!(${button})`)
    await evaluate(`(${button}).click()`)
  }
  await clickButton('通用')
  await clickButton('选择目录')
  await clickButton('复制数据并重启')
  await until("document.body.innerText.includes('仍在使用原目录')")
  await evaluate("document.querySelector('[role=alert] summary').click()")
  await until("document.body.innerText.includes('config.json') && document.body.innerText.includes('session.jsonl')")
  assert.equal(relaunches, 0)
  await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await until("!document.querySelector('[aria-label=更改数据主目录]') && !!document.querySelector('[aria-label=设置]')")
  assert.deepEqual(errors, [])
  console.log('Electron 离线验证通过，已检查首屏、流式正文、Markdown、终端回放去重、中文分片、清屏、拓扑、技能切换与启用和迁移提示。')
}

app.whenReady().then(smoke).then(
  () => app.exit(0),
  (error) => { console.error(error); app.exit(1) }
)
