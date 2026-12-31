import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ReactRuntime,
  Type,
  DEFAULT_SETTINGS,
  CUSTOM_PROMPT_HEADING,
  activeProfile
} from '../.build/harness.mjs'

/**
 * 「设置项到底有没有进请求」的回归用例（第 2 轮 · 静默失败）。
 *
 * 为什么必须有这一层：这类缺陷的表现是「设置能编辑、能保存、重启后还在，但对代理完全无效」——
 * 没有任何报错，只会在长会话里以「代理怎么老是不听话」的形式出现（R53）。
 * 所以用桩 LLM 装配把真实下发的请求抓下来断言，而不是只测拼串函数的返回。
 */

const MARKER = 'UNIQUE-MARKER-42'

/** 桩 LLM 装配：把每次 stream 的 (model, ctx, opts) 与装配参数记下来，只回一个空 done */
function stubLlm(requests) {
  const sink = (via) => (model, ctx, opts) => {
    requests.push({ model, ctx, opts, via })
    let finished = false
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (finished) return { done: true, value: undefined }
            finished = true
            return { done: false, value: { type: 'done' } }
          }
        }
      },
      async result() {
        return {
          role: 'assistant',
          content: [{ type: 'text', text: '' }],
          api: 'openai-completions',
          provider: 'compat',
          model: 'stub-model',
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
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

function settingsWith(patch) {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    agent: { ...structuredClone(DEFAULT_SETTINGS.agent), ...patch }
  }
}

function depsFor(settings) {
  return {
    tools: [],
    getSettings: () => settings,
    getSkills: () => [],
    getCustomInstructions: () => settings.agent.systemPrompt,
    buildContext: () => ({})
  }
}

/** 跑一轮并把事件收干净 */
async function runOnce(settings) {
  const requests = []
  const runtime = new ReactRuntime(depsFor(settings), {
    apiKey: 'stub-key',
    buildLlm: stubLlm(requests)
  })
  const events = []
  for await (const ev of runtime.run({
    sessionId: 's-1',
    text: '看看设备',
    signal: new AbortController().signal
  })) {
    events.push(ev)
  }
  return { requests, events }
}

function testRuntime(stream, tools = []) {
  const settings = settingsWith({})
  settings.retry = { enabled: true, maxRetries: 1, baseDelayMs: 0 }
  settings.concurrency = { maxParallel: 2 }
  return new ReactRuntime({ ...depsFor(settings), tools }, {
    apiKey: 'stub',
    buildLlm: async (cfg) => {
      const handle = await stubLlm([])(cfg)
      return { ...handle, models: { ...handle.models, stream, streamSimple: stream } }
    }
  })
}

const runInput = (controller) => ({ sessionId: 'stub', text: '执行任务', signal: controller.signal })
const reply = (events, result = async () => ({ role: 'assistant', content: [], stopReason: 'stop' })) => ({
  async *[Symbol.asyncIterator]() { yield* events },
  result
})

test('预先停止不初始化模型，等待最终消息期间停止也不阻塞，迟到异常不触发重试', { timeout: 3000 }, async () => {
  const controller = new AbortController()
  controller.abort()
  let builds = 0
  const early = new ReactRuntime(depsFor(settingsWith({})), {
    apiKey: 'stub',
    buildLlm: async () => { builds++; throw new Error('不应初始化') }
  })
  const cancelled = await Array.fromAsync(early.run(runInput(controller)))
  assert.equal(builds, 0)
  assert.equal(cancelled.at(-1).reason, 'aborted')

  const started = Promise.withResolvers()
  const final = Promise.withResolvers()
  const running = new AbortController()
  const runtime = testRuntime(() => reply([{ type: 'done' }], () => {
    started.resolve()
    return final.promise
  }))
  const events = Array.fromAsync(runtime.run(runInput(running)))
  await started.promise
  running.abort()
  assert.equal((await events).at(-1).reason, 'aborted')
  final.reject(new Error('503 Service Unavailable'))
  await new Promise((resolve) => setImmediate(resolve))
})

test('停止忽略取消信号的模型，晚到的正文不能重启任务', { timeout: 3000 }, async () => {
  const controller = new AbortController()
  const waiting = Promise.withResolvers()
  const late = Promise.withResolvers()
  const runtime = testRuntime(() => ({
    async *[Symbol.asyncIterator]() {
      waiting.resolve()
      await late.promise
      yield { type: 'text_delta', delta: '迟到的输出' }
      yield { type: 'done' }
    }
  }))
  const run = Array.fromAsync(runtime.run(runInput(controller)))
  await waiting.promise
  controller.abort()
  const events = await run
  late.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events.filter((e) => e.type === 'done').map((e) => e.reason), ['aborted'])
  assert.ok(!events.some((e) => ['text', 'error', 'usage', 'retry'].includes(e.type)))
})

test('获取最终消息失败也可重试，撤回同次交错输出的正文，不执行失败尝试的工具', async () => {
  let attempts = 0
  const runtime = testRuntime(() => ++attempts === 1
    ? reply([
      { type: 'text_delta', delta: '错误' },
      { type: 'thinking_delta', delta: '仅第一次' },
      { type: 'thinking_end' },
      { type: 'text_delta', delta: '结论' },
      { type: 'toolcall_end', toolCall: { id: 'x', name: 'stub', arguments: {} } },
      { type: 'done' }
    ], async () => { throw new Error('503 Service Unavailable') })
    : reply([{ type: 'text_delta', delta: '成功' }, { type: 'done' }]))
  const events = await Array.fromAsync(runtime.run(runInput(new AbortController())))
  assert.equal(attempts, 2)
  assert.deepEqual(events.filter((e) => e.type === 'discard_partial'), [{ type: 'discard_partial', chars: 4 }])
  assert.ok(!events.some((e) => e.type === 'tool_start' || e.type === 'thinking'))
  assert.equal(events.at(-1).reason, 'completed')
})

const toolCall = (id) => ({ type: 'toolcall_end', toolCall: { id, name: 'stub', arguments: { deviceId: id } } })
const stubTool = (risk, handler) => ({
  name: 'stub', description: '本地测试', risk, handler, scope: 'device', concurrencySafe: risk === 'read',
  schema: Type.Object({ deviceId: Type.String() }), summarize: () => '测试'
})

test('批准和停止同时到达，代理不再执行已批准的工具', async () => {
  const controller = new AbortController()
  let calls = 0
  const runtime = testRuntime(() => reply([toolCall('a'), { type: 'done' }]), [
    stubTool('danger', async () => { calls++; return { ok: true, meta: { ms: 0 } } })
  ])
  const events = []
  for await (const ev of runtime.run(runInput(controller))) {
    events.push(ev)
    if (ev.type === 'gate_request') {
      runtime.resolveGate(ev.gateId, 'approve')
      controller.abort()
    }
  }
  assert.equal(calls, 0)
  assert.equal(events.find((e) => e.type === 'tool_end')?.errorCode, 'ABORTED')
  assert.equal(events.at(-1).reason, 'aborted')
})

test('并行批次停止后，尚未调度的工具也各收到一次结束事件', async () => {
  const controller = new AbortController()
  const calls = []
  const runtime = testRuntime(() => reply([toolCall('a'), toolCall('b'), toolCall('c'), { type: 'done' }]), [
    stubTool('read', async ({ deviceId }) => {
      calls.push(deviceId)
      controller.abort()
      return { ok: true, meta: { ms: 0 } }
    })
  ])
  const events = await Array.fromAsync(runtime.run(runInput(controller)))
  assert.deepEqual(calls, ['a'])
  const ends = events.filter((e) => e.type === 'tool_end')
  assert.deepEqual(ends.map((e) => e.callId).sort(), ['a', 'b', 'c'])
  assert.ok(ends.filter((e) => e.callId !== 'a').every((e) => e.errorCode === 'ABORTED'))
  assert.equal(events.at(-1).reason, 'aborted')
})

// ———————————————————— T2.1 自定义指令必须真的进 system prompt（R53） ————————————————————

test('T2.1 自定义指令随请求下发：设置里的标记文本出现在 systemPrompt 里', async () => {
  const { requests, events } = await runOnce(settingsWith({ systemPrompt: MARKER }))
  assert.equal(requests.length, 1, '应恰好发起一次模型请求')
  const prompt = requests[0].ctx.systemPrompt
  assert.ok(prompt.includes(MARKER), 'R53：用户写的自定义指令必须真的进请求')
  assert.ok(prompt.includes(CUSTOM_PROMPT_HEADING), '要带标题，模型才知道这是高优先级指令')
  const done = events.find((e) => e.type === 'done')
  assert.ok(done, '这一轮应正常收尾')
  assert.equal(done.reason, 'completed')
  assert.ok(typeof done.ms === 'number' && done.ms >= 0, 'v2.2：done 事件必须带本轮任务耗时 ms')
})

test('T2.1 清空自定义指令后标记消失（不是被兜底默认值塞回去）', async () => {
  const { requests } = await runOnce(settingsWith({ systemPrompt: '' }))
  const prompt = requests[0].ctx.systemPrompt
  assert.ok(!prompt.includes(MARKER))
  assert.ok(!prompt.includes(CUSTOM_PROMPT_HEADING), '空指令不应留下一个空标题块')
})

test('T2.1 提示词首尾仍完整（拼装没有截断基础规则）', async () => {
  const { requests } = await runOnce(settingsWith({ systemPrompt: MARKER }))
  const prompt = requests[0].ctx.systemPrompt
  assert.ok(prompt.length > 1500, `基础提示词应完整保留，实际仅 ${prompt.length} 字符`)
  assert.ok(prompt.startsWith('你是 eNSP 网络实验代理'), '基础提示词开头应在')
  assert.ok(prompt.includes('回答要求：'), '基础提示词结尾段应在')
  assert.ok(prompt.indexOf(MARKER) > prompt.indexOf('你是 eNSP 网络实验代理'), '自定义指令排在基础规则之后')
})

// ———————————————————— 同族：活跃档案的模型参数也必须进请求 ————————————————————

test('活跃档案的 model / temperature 真的进请求（不是写死的默认值）', async () => {
  const settings = settingsWith({})
  const profile = activeProfile(settings.agent)
  const patched = settingsWith({
    profiles: [{ ...profile, model: 'my-model-x', temperature: 0.31 }],
    activeProfileId: profile.id
  })
  const { requests } = await runOnce(patched)
  assert.equal(requests[0].model.id, 'my-model-x')
  assert.equal(requests[0].opts.temperature, 0.31)
})

test('切换活跃档案后，下一轮请求用的是新档案', async () => {
  const base = structuredClone(DEFAULT_SETTINGS.agent)
  const a = { ...structuredClone(base.profiles[0]), id: 'p-aaa', model: 'model-a' }
  const b = { ...structuredClone(base.profiles[0]), id: 'p-bbb', model: 'model-b' }

  const first = await runOnce(settingsWith({ profiles: [a, b], activeProfileId: 'p-aaa' }))
  assert.equal(first.requests[0].model.id, 'model-a')

  const second = await runOnce(settingsWith({ profiles: [a, b], activeProfileId: 'p-bbb' }))
  assert.equal(second.requests[0].model.id, 'model-b')
})

// ———————————————————— v2.3：逐模型思考能力真的进请求 ————————————————————

/** 用某一档档案跑一轮，返回该轮的请求记录 */
async function runWithProfile(provider, model, patch) {
  const base = structuredClone(DEFAULT_SETTINGS.agent.profiles[0])
  const p = { ...base, id: 'p-think', provider, model, ...patch }
  const { requests } = await runOnce(
    settingsWith({ profiles: [p], activeProfileId: 'p-think' })
  )
  return requests[0]
}

test('思考模式 off/on：走 streamSimple，且只有 on 才带强度档位', async () => {
  const off = await runWithProfile('deepseek', 'deepseek-flash', { thinking: 'off' })
  assert.equal(off.via, 'streamSimple', '关闭思考要靠 streamSimple 下发各家自己的关闭字段')
  assert.equal(off.opts.reasoning, undefined)

  const on = await runWithProfile('deepseek', 'deepseek-flash', {
    thinking: 'on',
    reasoningEffort: 'max'
  })
  assert.equal(on.via, 'streamSimple')
  assert.equal(on.opts.reasoning, 'max', '用户选的强度必须原样下发')
})

test('思考模式 auto：一个字都不发（走原始 stream 路径）', async () => {
  const auto = await runWithProfile('deepseek', 'deepseek-flash', { thinking: 'auto' })
  assert.equal(auto.via, 'stream')
  assert.equal(auto.opts.reasoning, undefined)
})

test('采样参数：模型不接受时不下发（Kimi K3 传 temperature 会报错）', async () => {
  const kimi = await runWithProfile('kimi', 'kimi-k3', { thinking: 'on', reasoningEffort: 'max' })
  assert.equal(kimi.opts.temperature, undefined, 'K3 的 temperature 不可修改，不能下发')
  assert.equal(kimi.opts.samplingParams, undefined, '未设置 Top P/K 时不应出现 samplingParams')

  const deepseek = await runWithProfile('deepseek', 'deepseek-flash', {
    thinking: 'auto',
    topP: 0.8,
    topK: 40
  })
  assert.equal(deepseek.opts.temperature, 0.2)
  assert.deepEqual(deepseek.opts.samplingParams, { top_p: 0.8, top_k: 40 })
})

test('未核实的服务商（自定义端点）：不声明思考能力，也不下发思考参数', async () => {
  const custom = await runWithProfile('custom', 'my-model', {
    thinking: 'on',
    reasoningEffort: 'max'
  })
  assert.equal(custom.via, 'stream')
  assert.equal(custom.opts.reasoning, undefined)
})

// ———————————————————— 事件流必须自然关闭（否则宿主 finally 永不执行） ————————————————————

test('run() 正常结束会关流：for await 能自然退出，不是靠消费方 break', async () => {
  // 宿主（services.startAgent）就是「for await 到自然结束」的写法，
  // 而 flushAssistant / 任务结束通知 / active.delete 全在它的 finally 里 ——
  // 流不关 = 会话永远显示「运行中」，下一次发送会被「该会话已有任务在运行」顶回来。
  const requests = []
  const runtime = new ReactRuntime(depsFor(settingsWith({ systemPrompt: '' })), {
    apiKey: 'k',
    buildLlm: stubLlm(requests)
  })

  let count = 0
  const drained = (async () => {
    for await (const _ev of runtime.run({
      sessionId: 's-close',
      text: '收尾',
      signal: new AbortController().signal
    })) {
      count += 1
    }
    return count
  })()

  const verdict = await Promise.race([
    drained.then((n) => `closed:${n}`),
    new Promise((resolve) => {
      const t = setTimeout(() => resolve('hung'), 2000)
      t.unref?.()
    })
  ])

  assert.notEqual(verdict, 'hung', '正常结束必须 close() 事件流')
  assert.ok(count >= 1, '至少应收到 done 事件')
})
