/**
 * v2.31：收尾验证提醒（verification loop）。
 *
 * 守的是「模型自己说完成不算数」这条线：成功下发配置后若没有任何成功的验证结果，
 * 在它准备收尾时提醒一次（仅一次），让它补验证或在结论里说明为什么没验证。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ReactRuntime,
  DEFAULT_SETTINGS,
  TOOLS,
  Type,
  CONFIG_WRITE_TOOLS,
  VERIFY_TOOLS,
  emptyVerifyTracker,
  observeVerifyOutcome,
  shouldNudgeVerify,
  markVerifyNudged,
  buildVerifyNudgeMessage
} from '../.build/harness.mjs'

test('台账集合里的工具名都真实存在（防止改名后提醒静默失效）', () => {
  const names = new Set(TOOLS.map((t) => t.name))
  for (const n of [...CONFIG_WRITE_TOOLS, ...VERIFY_TOOLS]) {
    assert.ok(names.has(n), `提醒台账引用了不存在的工具：${n}`)
  }
})

test('observeVerifyOutcome：成功写入记 pending（去重）；成功验证清空；失败不计', () => {
  let t = emptyVerifyTracker()
  t = observeVerifyOutcome(t, 'apply_config', true)
  t = observeVerifyOutcome(t, 'apply_config', true)
  assert.deepEqual(t.pending, ['apply_config'], '同一工具只记一次')

  t = observeVerifyOutcome(t, 'execute_task', true)
  assert.deepEqual(t.pending, ['apply_config', 'execute_task'])

  // 失败的验证不构成证据
  t = observeVerifyOutcome(t, 'verify_route', false)
  assert.deepEqual(t.pending, ['apply_config', 'execute_task'])

  // 失败的写入不需要验证
  const before = t
  t = observeVerifyOutcome(t, 'batch_configure', false)
  assert.equal(t, before, '失败写入不应改动台账')

  t = observeVerifyOutcome(t, 'verify_route', true)
  assert.deepEqual(t.pending, [])

  // 无关工具不影响台账
  const untouched = observeVerifyOutcome(t, 'read_attachment', true)
  assert.equal(untouched, t)
})

test('shouldNudgeVerify：非计划模式、还有下一轮、未提醒过、存在待验证 → 才提醒', () => {
  const pending = observeVerifyOutcome(emptyVerifyTracker(), 'apply_config', true)
  assert.equal(shouldNudgeVerify(pending, { planMode: false, hasNextRound: true }), true)
  assert.equal(shouldNudgeVerify(pending, { planMode: false, hasNextRound: false }), false, '没有下一轮就别提醒')
  assert.equal(shouldNudgeVerify(pending, { planMode: true, hasNextRound: true }), false, '计划模式不碰设备')
  assert.equal(shouldNudgeVerify(markVerifyNudged(pending), { planMode: false, hasNextRound: true }), false, '只提醒一次')
  assert.equal(shouldNudgeVerify(emptyVerifyTracker(), { planMode: false, hasNextRound: true }), false)
})

test('buildVerifyNudgeMessage：点名待验证工具，并给出「无法验证」的出口', () => {
  const msg = buildVerifyNudgeMessage(['apply_config', 'restore_snapshot'])
  assert.ok(msg.includes('apply_config'))
  assert.ok(msg.includes('restore_snapshot'))
  assert.ok(msg.includes('verify_ping'))
  assert.ok(msg.includes('未验证的项及原因'), '不能把模型逼进死循环 —— 必须允许说明后收尾')
})

// ————————————————————— 运行时 —————————————————————

function scriptedLlm(requests, script) {
  let mainCall = 0
  const sink = () => (model, ctx, opts) => {
    mainCall += 1
    requests.push({ model, ctx, opts, tools: ctx.tools, messages: [...ctx.messages] })
    const events = script[Math.min(mainCall - 1, script.length - 1)] ?? [{ type: 'done' }]
    const queue = [...events]
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            const ev = queue.shift()
            if (!ev) return { done: true, value: undefined }
            return { done: false, value: ev }
          }
        }
      },
      async result() {
        const calls = events
          .filter((e) => e.type === 'toolcall_end')
          .map((e) => ({
            type: 'toolCall',
            id: e.toolCall.id,
            name: e.toolCall.name,
            arguments: e.toolCall.arguments
          }))
        const text = events
          .filter((e) => e.type === 'text_delta')
          .map((e) => e.delta)
          .join('')
        return {
          role: 'assistant',
          content: [{ type: 'text', text }, ...calls],
          usage: {
            input: 10,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 11,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
          },
          stopReason: 'stop',
          timestamp: Date.now()
        }
      }
    }
  }
  return async (cfg) => ({
    provider: 'compat',
    modelId: cfg.model,
    models: {
      getModel: () => ({ id: cfg.model, contextWindow: 100000, maxTokens: 4096 }),
      stream: sink('stream'),
      streamSimple: sink('streamSimple')
    }
  })
}

const mkTool = (name, risk) => ({
  name,
  description: 'stub',
  risk,
  scope: 'local',
  schema: Type.Object({}, { additionalProperties: false }),
  summarize: () => name,
  handler: async () => ({ ok: true, data: { done: name }, meta: { ms: 1 } })
})

const callEvent = (id, name) => ({ type: 'toolcall_end', toolCall: { id, name, arguments: {} } })

async function drive(tools, script) {
  const requests = []
  const settings = structuredClone(DEFAULT_SETTINGS)
  const runtime = new ReactRuntime(
    {
      tools,
      getSettings: () => settings,
      getSkills: () => [],
      getCustomInstructions: () => '',
      buildContext: () => ({})
    },
    { apiKey: 'k', buildLlm: scriptedLlm(requests, script) }
  )
  const events = []
  for await (const ev of runtime.run({
    sessionId: 'main',
    text: '配置静态路由',
    signal: new AbortController().signal
  })) {
    events.push(ev)
  }
  return { requests, events }
}

test('运行时：写入后直接收尾 → 注入一次提醒并要求再跑一轮', async () => {
  const tools = [mkTool('apply_config', 'write'), mkTool('verify_route', 'read')]
  const { requests, events } = await drive(tools, [
    [callEvent('c1', 'apply_config'), { type: 'done' }],
    [{ type: 'text_delta', delta: '配置完成' }, { type: 'done' }],
    [{ type: 'text_delta', delta: '由于用户只要求配置，未做额外验证' }, { type: 'done' }]
  ])

  assert.equal(requests.length, 3, '应为：写入 → 准备收尾 → 被提醒后再回复')
  const last = requests[2].messages
  assert.ok(
    last.some((m) => m.role === 'user' && String(m.content).includes('没有成功的验证结果')),
    '提醒必须以 user 消息注入，模型才看得见'
  )
  assert.ok(
    events.some((e) => e.type === 'error' && e.recoverable === true && e.message.includes('尚未看到验证结果')),
    '界面要能看到提醒发生过'
  )
  const done = events.find((e) => e.type === 'done')
  assert.equal(done.reason, 'completed', '提醒后模型说明原因即可正常收尾，不能卡死')
})

test('运行时：写入后有成功验证 → 不提醒', async () => {
  const tools = [mkTool('apply_config', 'write'), mkTool('verify_route', 'read')]
  const { requests, events } = await drive(tools, [
    [callEvent('c1', 'apply_config'), { type: 'done' }],
    [callEvent('c2', 'verify_route'), { type: 'done' }],
    [{ type: 'text_delta', delta: '已配置并验证路由可达' }, { type: 'done' }]
  ])

  assert.equal(requests.length, 3)
  assert.ok(
    !JSON.stringify(requests[2].messages).includes('没有成功的验证结果'),
    '已验证就不应再提醒'
  )
  assert.ok(
    !events.some((e) => e.message?.includes('尚未看到验证结果')),
    '不应出现提醒事件'
  )
})

test('运行时：纯只读任务不提醒', async () => {
  const tools = [mkTool('run_show_command', 'read')]
  const { requests, events } = await drive(tools, [
    [callEvent('c1', 'run_show_command'), { type: 'done' }],
    [{ type: 'text_delta', delta: '接口正常' }, { type: 'done' }]
  ])
  assert.equal(requests.length, 2)
  assert.ok(!events.some((e) => e.message?.includes('尚未看到验证结果')))
})
