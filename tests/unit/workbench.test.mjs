import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_SETTINGS, SessionTreeStore, matchTreeNodes, nodesToMessages } from '../.build/harness.mjs'
import {
  Services, registerAgentIpc, INVOKE, handlers, batchAgentEvents, agentActions, dataActions, deviceActions,
  importTopoPath, sanitizeMcpServers
} from '../.build/workbench.mjs'
import { tmpDirFactory } from '../harness/tmp.mjs'

const tmp = tmpDirFactory('ensp-workbench-')
const done = { type: 'done', reason: 'completed', ms: 100 }
const text = (delta) => ({ type: 'text', delta })
const root = (id) => ({ id, parentId: null, role: 'user', content: id, createdAt: 1 })

function workbench(run) {
  const dir = tmp()
  const sessionTree = new SessionTreeStore({ dir })
  const events = []
  // 跳过读取用户设置与启动真实连接的构造函数，仅替换模型事件源和窗口出口。
  const services = Object.assign(Object.create(Services.prototype), {
    active: new Map(),
    sessionTree,
    store: { getSettings: () => DEFAULT_SETTINGS },
    createRuntime: () => ({ kind: 'mock', runtime: { run } }),
    notify() {},
    send: (_channel, p) => events.push(p.event)
  })
  registerAgentIpc(services, () => null)
  return { dir, services, events, sessionTree }
}

function renderer(t, api) {
  globalThis.window = { api }
  t.after(() => { delete globalThis.window })
  let state = {
    settings: structuredClone(DEFAULT_SETTINGS),
    activeRootId: null, activeStartNodeId: null, agentRunning: false, messages: [], attachments: [],
    streamingText: null, devices: [], sessions: [], topology: { nodes: [], links: [], updatedAt: 0 }
  }
  const get = () => state
  const set = (p) => { state = { ...state, ...(typeof p === 'function' ? p(state) : p) } }
  set({ ...agentActions(set, get), ...dataActions(set, get), ...deviceActions(set, get) })
  return get
}

test('连续启用两个技能时只提交单项意图，旧响应与在途列表不覆盖最终集合', async (t) => {
  const enabled = new Set()
  const resolve = new Map()
  let oldList
  const get = renderer(t, { skill: {
    list: () => new Promise(done => { oldList = done }),
    setOneEnabled: (id, value) => {
      if (value) enabled.add(id)
      const rows = [...enabled].map(id => ({ id, enabled: true }))
      return new Promise(done => resolve.set(id, () => done(rows)))
    }
  } })
  const stale = get().loadSkills()
  const a = get().toggleSkill('a', true)
  const b = get().toggleSkill('b', true)
  resolve.get('b')()
  await b
  resolve.get('a')()
  oldList([])
  await Promise.all([a, stale])
  assert.deepEqual(get().skills.map(s => s.id), ['a', 'b'])
})

test('导入未识别到设备的工程保留当前画布', () => {
  const file = path.join(tmp(), 'empty.topo')
  fs.writeFileSync(file, '<topo><devices/></topo>')
  const services = { topology: { setFile: () => assert.fail('不能清空当前工程') } }
  assert.throws(() => importTopoPath(services, file), /未识别到任何设备/)
})

test('MCP 设置保存拒绝静默截短命令、地址或参数', () => {
  const cfg = { name: 'M', transport: 'stdio', command: 'node', args: ['node file.js', ''] }
  assert.deepEqual(sanitizeMcpServers([cfg], [])[0].args, cfg.args)
  assert.throws(() => sanitizeMcpServers([{ ...cfg, command: 'c'.repeat(513) }], []), /512/)
  assert.throws(() => sanitizeMcpServers([{ ...cfg, args: Array(33).fill('a') }], []), /32/)
  assert.throws(() => sanitizeMcpServers([{ ...cfg, args: ['a\0b'] }], []), /空字符/)
})

test('设置并发保存按字段接收最新成功值，旧密钥响应不覆盖新设置', async (t) => {
  const pending = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()]
  let i = 0
  const send = () => pending[i++].promise
  const get = renderer(t, { settings: { set: send, setApiKey: send } })
  const key = get().setProfileKey('p-demo', 'fixture')
  const older = get().updateSettings({ scanStart: 2001, scanEnd: 3000 })
  const newer = get().updateSettings({ scanStart: 2002 })
  const updated = { hasApiKey: true, configuredProfileIds: ['p-demo'] }
  pending[2].resolve({ settings: { scanStart: 2002 }, ...updated })
  await newer
  pending[1].resolve({ settings: { scanStart: 2001, scanEnd: 3000 }, hasApiKey: false, configuredProfileIds: [] })
  await older
  pending[0].resolve({ settings: DEFAULT_SETTINGS, hasApiKey: false, configuredProfileIds: [] })
  await key
  assert.equal(get().settings.scanStart, 2002)
  assert.equal(get().settings.scanEnd, 3000)
  assert.equal(get().hasApiKey, true)
  assert.deepEqual(get().configuredProfileIds, ['p-demo'])
})

test('写盘失败会返回具体原因并恢复之前的主题', async (t) => {
  globalThis.document = { documentElement: { dataset: {}, style: {} } }
  t.after(() => { delete globalThis.document })
  const get = renderer(t, { settings: { set: async () => { throw new Error('磁盘不可写') } } })
  const theme = get().settings.theme
  await get().setTheme(theme === 'dark' ? 'light' : 'dark')
  assert.equal(document.documentElement.dataset.theme, theme)
  const failed = await get().updateSettings({ scanStart: 2222 })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /磁盘不可写/)
  assert.equal(get().settings.scanStart, DEFAULT_SETTINGS.scanStart)
})

function isolatedAppData(t) {
  const appData = tmp()
  const prev = process.env.APPDATA
  process.env.APPDATA = appData
  t.after(() => {
    if (prev === undefined) delete process.env.APPDATA
    else process.env.APPDATA = prev
  })
  return appData
}

test('切换与恢复主目录写入设置失败时回滚启动路径，成功迁移仍保留源文件', async (t) => {
  const appData = isolatedAppData(t)
  const bootstrap = path.join(appData, 'ensp-auto', 'storage-bootstrap.json')
  const src = tmp()
  const dest = tmp()
  fs.writeFileSync(path.join(src, 'sample.txt'), 'original')
  const fail = () => { throw new Error('设置写入失败') }
  const services = Object.assign(Object.create(Services.prototype), {
    userDataDir: src, store: { getSettings: () => DEFAULT_SETTINGS }, updateSettings: fail
  })
  await assert.rejects(services.changeUserDataDir(dest, false), /设置写入失败/)
  assert.equal(fs.existsSync(bootstrap), false)
  services.updateSettings = () => {}
  const result = await services.changeUserDataDir(dest, true)
  assert.equal(result.success, true)
  assert.equal(result.needsRestart, true)
  assert.equal(fs.readFileSync(path.join(dest, 'sample.txt'), 'utf8'), 'original')
  assert.equal(fs.readFileSync(path.join(src, 'sample.txt'), 'utf8'), 'original')
  services.updateSettings = fail
  assert.throws(() => services.resetUserDataDir(), /设置写入失败/)
  assert.equal(JSON.parse(fs.readFileSync(bootstrap, 'utf8')).userDataDir, fs.realpathSync.native(dest))
  services.updateSettings = () => {}
  assert.equal(services.resetUserDataDir().success, true)
  assert.equal(fs.existsSync(bootstrap), false)
})

test('迁移发生冲突时不切换引导文件或重启，并阻止同时切换目录', async (t) => {
  const appData = isolatedAppData(t)
  const src = tmp()
  const target = tmp()
  const services = Object.assign(Object.create(Services.prototype), {
    userDataDir: src,
    updateSettings: () => assert.fail('不完整的迁移不能更改设置')
  })
  fs.writeFileSync(path.join(src, 'config.json'), 'source')
  fs.writeFileSync(path.join(target, 'config.json'), 'existing')
  fs.writeFileSync(path.join(src, 'extra.txt'), 'copied')
  const running = services.changeUserDataDir(target, true)
  await assert.rejects(services.changeUserDataDir(tmp(), false), /正在切换/)
  assert.throws(() => services.resetUserDataDir(), /正在切换/)
  const result = await running
  assert.equal(result.success, false)
  assert.equal(result.needsRestart, false)
  assert.deepEqual(result.conflicts, ['config.json'])
  assert.equal(result.migratedFiles, 1)
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), 'existing')
  assert.deepEqual(fs.readdirSync(appData), [])
  await assert.rejects(services.changeUserDataDir(src, true), /相同/)
})

test('任务落盘保留长指令和附件清单，收尾卡、缓存用量和最后一条正文重启后一致', async () => {
  const prompt = '先检查接口状态。'.repeat(30) + '不要下发配置。'
  const { dir, services, events } = workbench(async function* () {
    yield { type: 'usage', promptTokens: 100, outputTokens: 10, cacheReadTokens: 80,
      freshInputTokens: 20, measured: true, contextWindow: 1000, ratio: 0.1 }
    for (let i = 0; i < 100; i++) yield text('好')
    yield done
  })
  await services.startAgent('main', prompt, { attachments: [{ name: '日志.txt', size: 12, kind: 'text', preview: '不可落盘' }] })
  assert.equal(services.isAgentRunning('main'), false)
  assert.deepEqual(events.map((e) => e.type), ['session_bound', 'usage', 'text', 'done'])
  const reopened = new SessionTreeStore({ dir })
  const [meta] = reopened.list()
  assert.equal(meta.title, prompt.slice(0, 60))
  assert.deepEqual(reopened.resumable(), [])
  const nodes = reopened.getTree(meta.id)
  assert.equal(nodes.length, 2)
  assert.ok(nodes[0].content.startsWith(prompt + '\n\n📎 日志.txt'))
  assert.ok(!nodes[0].content.includes('不可落盘'))
  assert.equal(nodes[0].lastDoneNodeId, nodes[1].id)
  assert.equal(nodes[1].content, '好'.repeat(100))
  const finish = nodesToMessages(nodes).at(-1)
  assert.equal(finish.usage.cacheReadTokens, 80)
  assert.equal(finish.usage.freshInputTokens, 20)
  assert.equal(finish.model, events[0].model)
})

test('模型重试撤回失败的正文，界面与重启后的会话仅保留成功结果', async (t) => {
  const { dir, services, events } = workbench(async function* () {
    yield text('错误')
    yield text('结论')
    yield { type: 'discard_partial', chars: 4 }
    yield { type: 'retry', attempt: 1, maxAttempts: 2, delayMs: 0, reason: '503' }
    yield text('最新结果')
    yield done
  })
  await services.startAgent('main', '尝试读取')
  const get = renderer(t, { device: { list: async () => [] } })
  for (const event of events) get().applyAgentEvent({ event, runtime: 'react', sessionId: 'main' })
  const reopened = new SessionTreeStore({ dir })
  const nodes = reopened.getTree(reopened.list()[0].id)
  assert.deepEqual(nodes.filter((n) => n.role === 'assistant').map((n) => n.content), ['最新结果'])
  assert.deepEqual(get().messages.filter((m) => m.kind === 'assistant').map((m) => m.text), ['最新结果'])
})

test('正文按时间合并，遇到审批或收尾先发正文，无延迟残留', async () => {
  const events = []
  const batch = batchAgentEvents((e) => events.push(e))
  batch.push(text('甲'))
  batch.push(text('乙'))
  await new Promise((resolve) => setTimeout(resolve, 35))
  assert.deepEqual(events, [text('甲乙')])
  const gate = { type: 'gate_request', gateId: 'g' }
  batch.push(text('丙'))
  batch.push(gate)
  batch.push(text('丁'))
  batch.push(done)
  batch.flush()
  assert.deepEqual(events, [text('甲乙'), text('丙'), gate, text('丁'), done])
})

test('运行中不允许删除会话或截断分支，跨会话起点不会被当成合法父节点', async () => {
  const wait = Promise.withResolvers()
  const { services, sessionTree } = workbench(async function* () { await wait.promise; yield done })
  const a = sessionTree.createRoot('甲')
  const b = sessionTree.createRoot('乙')
  const other = sessionTree.append(b.id, { id: 'n-other', role: 'assistant', content: '旧回答' })
  await assert.rejects(services.startAgent('main', '继续', { rootId: a.id, startNodeId: other.id }), /起点/)
  assert.equal(sessionTree.getTree(b.id).length, 2)
  const running = services.startAgent('main', '继续', { rootId: a.id })
  await assert.rejects(handlers.get(INVOKE.sessionDelete)(null, { rootId: a.id }), /执行中/)
  await assert.rejects(handlers.get(INVOKE.sessionDeleteNode)(null, { rootId: a.id, nodeId: a.id, keepSelf: true }), /执行中/)
  wait.resolve()
  await running
})

test('重新生成第一条回答只保留一份用户指令，不发送当前草稿附件', async (t) => {
  const inputs = []
  const { services, sessionTree } = workbench(async function* (input) {
    inputs.push(input)
    yield text('第' + inputs.length + '次回答')
    yield done
  })
  await services.startAgent('main', '指令')
  const rootId = sessionTree.list()[0].id
  const get = renderer(t, {
    session: {
      get: async (id) => structuredClone(sessionTree.getTree(id)),
      todos: async () => [],
      deleteNode: (rootId, nodeId, keepSelf) => handlers.get(INVOKE.sessionDeleteNode)(null, { rootId, nodeId, keepSelf })
    },
    agent: { run: (id, text, opts) => services.startAgent(id, text, opts) }
  })
  await get().openSession(rootId)
  get().attachments = [{ name: '草稿.txt', path: 'draft' }]
  await get().regenerateMessage(get().messages[1].id)
  assert.equal(inputs.length, 2)
  assert.deepEqual(inputs[1].history, [])
  assert.deepEqual(inputs[1].attachments, [])
  assert.equal(get().attachments.length, 1)
  assert.deepEqual(sessionTree.getTree(rootId).map((n) => n.content), ['指令', '第2次回答'])
  assert.equal(get().messages.filter((m) => m.kind === 'user').length, 1)
})

test('写入正文异常时释放任务占用，失败事件只收尾一次', async () => {
  const { sessionTree, services, events } = workbench(async function* () { yield text('准备保存'); yield done })
  sessionTree.append = () => { throw new Error('磁盘写入失败') }
  await services.startAgent('main', '指令')
  assert.equal(services.isAgentRunning('main'), false)
  assert.deepEqual(events.filter((e) => e.type === 'done').map((e) => e.reason), ['failed'])
  assert.match(events.at(-2).message, /磁盘写入失败/)
})

test('历史请求并行加载，过期响应不能覆盖新会话或启动续跑', async (t) => {
  const pending = Promise.withResolvers()
  let askedTodos = false
  let sent = false
  const get = renderer(t, {
    session: { get: () => pending.promise, todos: async () => { askedTodos = true; return [] } },
    agent: { run: () => { sent = true } }
  })
  const resume = get().resumeSession('旧会话')
  assert.equal(askedTodos, true)
  get().newSession()
  pending.resolve([root('旧会话')])
  await resume
  assert.equal(sent, false)
  assert.equal(get().activeRootId, null)
  assert.deepEqual(get().messages, [])
})

test('截断旧回答期间切换会话，不重发旧指令也不覆盖当前消息', async (t) => {
  const wait = Promise.withResolvers()
  const started = Promise.withResolvers()
  let sent = false
  const get = renderer(t, {
    session: {
      get: async (id) => [root(id)], todos: async () => [],
      deleteNode: () => { started.resolve(); return wait.promise }
    },
    agent: { run: () => { sent = true } }
  })
  await get().openSession('a')
  const action = get().regenerateMessage('a')
  await started.promise
  await get().openSession('b')
  wait.resolve({ newTailId: 'a' })
  await action
  assert.equal(sent, false)
  assert.equal(get().messages[0].text, 'b')
})

test('恢复源布局写入失败时只读回已保存拓扑，不触发邻居采集，也不提示成功', async (t) => {
  const saved = { nodes: [{ id: 'a', srcX: 30, srcY: 40 }], links: [] }
  let refresh = false
  const get = renderer(t, {
    topology: {
      saveManual: async () => { throw new Error('只读') },
      get: async () => saved,
      refresh: () => { refresh = true }
    }
  })
  get().topology = structuredClone(saved)
  await get().restoreSourceLayout()
  assert.equal(refresh, false)
  assert.equal(get().topology, saved)
  assert.equal(get().messages.length, 1)
  assert.match(get().messages[0].text, /保存失败/)
})

test('长会话分支遍历及删除不依赖调用栈，按真实节点数校准过期索引', () => {
  const dir = tmp()
  const { id } = new SessionTreeStore({ dir }).createRoot('长链')
  const count = 15000
  const lines = Array.from({ length: count }, (_, i) => JSON.stringify({
    id: 'n-' + i, role: 'assistant', content: 'x', parentId: i ? 'n-' + (i - 1) : id, createdAt: i
  }))
  fs.appendFileSync(path.join(dir, 'tree-' + id + '.jsonl'), lines.join('\n') + '\n')
  const tree = new SessionTreeStore({ dir })
  assert.equal(tree.pathTo(id).length, count + 1)
  assert.equal(tree.subtree(id, id).length, count + 1)
  assert.equal(tree.deleteFromNode(id, 'n-1').removed, count - 1)
  assert.equal(tree.list()[0].nodeCount, 2)
})

test('缓存淘汰后可继续追加，损坏尾行不会吞掉下一条消息', () => {
  const dir = tmp()
  const tree = new SessionTreeStore({ dir })
  const { id } = tree.createRoot('会话')
  for (let i = 0; i < 9; i++) tree.createRoot(String(i))
  assert.ok(!tree.cachedRootIds().includes(id))
  fs.appendFileSync(path.join(dir, 'tree-' + id + '.jsonl'), '{"id":"未写完')
  tree.append(id, { id: 'n-new', role: 'assistant', content: '保留' }, id)
  tree.flushIndex()
  assert.deepEqual(new SessionTreeStore({ dir }).getTree(id).map((n) => n.content), ['会话', '保留'])
})

test('日志读写失败不留下内存幽灵节点或错误的收尾记录', () => {
  const dir = tmp()
  const tree = new SessionTreeStore({ dir })
  const { id } = tree.createRoot('会话')
  tree.append(id, { id: 'n-ok', role: 'assistant', content: '已保存' })
  tree.recordTurnFinish(id, id, { reason: 'completed', ms: 100 }, 'n-ok')
  const file = path.join(dir, 'tree-' + id + '.jsonl')
  fs.renameSync(file, file + '.bak')
  fs.mkdirSync(file)
  assert.throws(() => tree.append(id, { id: 'n-bad', role: 'assistant', content: '失败' }))
  assert.throws(() => tree.deleteFromNode(id, id, { keepSelf: true }))
  assert.equal(tree.getTree(id).length, 2)
  assert.equal(tree.getTree(id)[0].lastDoneNodeId, 'n-ok')
  assert.equal(tree.getById('n-bad'), undefined)
  assert.equal(tree.list()[0].nodeCount, 2)
  assert.deepEqual(tree.resumable(), [])
})

test('相同长前缀不能误删其他指令，旧版只存 60 字的根仍能匹配', () => {
  const prefix = 'a'.repeat(60)
  const user = [{ id: 'm1', kind: 'user', text: prefix + '继续' }]
  assert.equal(matchTreeNodes(user, [{ ...root('r'), content: prefix }]).get('m1'), 'r')
  assert.equal(matchTreeNodes(user, [{ ...root('r'), content: prefix + '停止' }]).size, 0)
  assert.equal(matchTreeNodes(user, [{ ...root('n'), parentId: 'r', content: prefix }]).size, 0)
})

test('重复创建和刷新索引不累积进程退出监听器，清空后不会重建空索引', () => {
  const initial = process.listenerCount('beforeExit')
  const stores = Array.from({ length: 12 }, () => new SessionTreeStore({ dir: tmp() }))
  assert.equal(process.listenerCount('beforeExit'), initial)
  for (const store of stores) {
    const r = store.createRoot('轮次')
    store.append(r.id, { id: 'n-1', role: 'assistant', content: '回答' })
  }
  assert.ok(process.listenerCount('beforeExit') <= initial + 1)
  for (const store of stores) store.flushIndex()
  assert.equal(process.listenerCount('beforeExit'), initial)
  const dir = tmp()
  const tree = new SessionTreeStore({ dir })
  tree.append(tree.createRoot('测试').id, { id: 'n-1', role: 'assistant', content: '测试' })
  tree.resetAll()
  tree.flushIndex()
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('过期设备列表不覆盖新列表，刷新期间收到的设备变更保留', async (t) => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const requests = [first, second]
  const get = renderer(t, { device: { list: () => requests.shift().promise } })
  const a = get().refreshDevices()
  const b = get().refreshDevices()
  const connected = { id: '127.0.0.1:2002', connected: true, port: 2002 }
  get().devices = [connected]
  second.resolve([{ ...connected, connected: false }, { id: '127.0.0.1:2001', connected: false, port: 2001 }])
  await b
  first.resolve([])
  await a
  assert.equal(get().devices.length, 2)
  assert.equal(get().devices[0], connected)
  assert.deepEqual(get().connectedIds, [connected.id])
})

test('并发 SSH 和 Telnet 握手乱序完成时，保留最新激活的终端和用户切换的标签页', async (t) => {
  const slow = Promise.withResolvers()
  const ssh = Promise.withResolvers()
  const get = renderer(t, { device: {
    list: async () => [], connect: () => slow.promise, ssh: { connect: () => ssh.promise }
  } })
  const first = get().connect(2001)
  const second = get().connectSsh({ credentialId: 'b' })
  ssh.resolve({ id: 'ssh-b' })
  await second
  slow.resolve({ id: 'telnet-a' })
  await first
  assert.equal(get().activeDeviceId, 'ssh-b')
  assert.equal(get().activeTab, 'terminal')
  const retry = get().connectSsh({ credentialId: 'b' })
  get().setActiveDevice('telnet-a')
  get().setTab('topology')
  await retry
  assert.equal(get().activeDeviceId, 'telnet-a')
  assert.equal(get().activeTab, 'topology')
})

test('批量连接后刷新失败仍解除忙状态，界面收到明确错误', async (t) => {
  const get = renderer(t, {
    device: { connect: async () => ({}), list: async () => { throw new Error('列表不可读') } }
  })
  get().devices = [{ id: '127.0.0.1:2001', connected: false, port: 2001 }]
  await get().connectAll()
  assert.equal(get().connectAllProgress, null)
  assert.match(get().scanError, /列表不可读/)
})

test('代理扫描结束后刷新设备，流式增量不替换历史消息，切模型不改变本轮标签', async (t) => {
  let loads = 0
  const get = renderer(t, { device: { list: async () => { loads++; return [] } } })
  const emit = (event) => get().applyAgentEvent({ event, runtime: 'react', sessionId: 'main' })
  emit({ type: 'session_bound', rootId: 'r', model: '本轮模型' })
  emit({ type: 'tool_start', callId: '1', name: 'scan_devices', args: {}, risk: 'read' })
  emit({ type: 'tool_end', callId: '1', ok: true, ms: 1, summary: '完成' })
  const history = get().messages
  emit(text('甲'))
  emit(text('乙'))
  assert.equal(get().messages, history)
  emit(done)
  assert.equal(get().messages.at(-1).model, '本轮模型')
  assert.equal(get().messages.at(-2).text, '甲乙')
  assert.equal(loads, 1)
})

test('自动布局等待下一帧时切换工程，不将旧坐标写到新工程', async (t) => {
  const frame = Promise.withResolvers()
  let writes = 0
  const incoming = { nodes: [{ id: 'r1', name: 'AR1', role: 'router' }], links: [] }
  const get = renderer(t, {
    topology: {
      importPath: async () => ({ topology: incoming }),
      saveManual: async () => { writes++; return incoming }
    }
  })
  globalThis.requestAnimationFrame = (fn) => { frame.resolve(fn); return 1 }
  t.after(() => { delete globalThis.requestAnimationFrame })
  get().settings.ensp.autoLayoutOnImport = true
  const pending = get().importTopoPath('a.topo')
  const resume = await frame.promise
  const newer = { nodes: [], links: [] }
  get().topology = newer
  resume()
  await pending
  assert.equal(writes, 0)
  assert.equal(get().topology, newer)
})
