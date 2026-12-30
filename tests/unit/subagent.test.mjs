/**
 * v2.32：只读调查子代理（context isolation）。
 *
 * 守的线：
 *  1. **只读白名单**：子代理工具表只含只读工具 + tool_search，绝不包含写工具/委派自身；
 *  2. **上下文隔离**：子代理用专用系统提示，看不到主对话历史；
 *  3. **只回传压缩结论**：长报告被截断；失败时保留部分报告作为 raw；
 *  4. **运行时集成**：主代理调 delegate_investigation → 子运行独立请求 → 结论回到主对话。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ReactRuntime,
  DEFAULT_SETTINGS,
  TOOLS,
  Type,
  delegateInvestigation,
  SUBAGENT_TOOL_NAME,
  SUBAGENT_MAX_ROUNDS,
  SUBAGENT_REPORT_MAX_CHARS,
  SUBAGENT_READONLY_TOOLS,
  subagentTools,
  capSubagentReport,
  buildSubagentSystemPrompt
} from '../.build/harness.mjs'

test('只读白名单：子代理拿不到写工具、委派自身、提问与待办', () => {
  const names = subagentTools(TOOLS).map((t) => t.name)
  const all = new Set(TOOLS.map((t) => t.name))
  for (const n of SUBAGENT_READONLY_TOOLS) assert.ok(all.has(n), `白名单引用了不存在的工具：${n}`)
  assert.ok(names.includes('run_show_command'))
  assert.ok(names.includes('verify_route'))
  assert.ok(names.includes('tool_search'), '子代理需要按需加载验证类工具')
  for (const forbidden of [
    'apply_config',
    'execute_task',
    'batch_configure',
    'restore_snapshot',
    'save_config_snapshot',
    'reset_saved_configuration',
    'rollback_task',
    'connect_device',
    'disconnect_device',
    'register_device',
    'auto_discover_devices',
    'unregister_device',
    'ssh_connect',
    'refresh_topology',
    'import_topology_file',
    'save_topo_file',
    'rename_device',
    'answer_device_prompt',
    SUBAGENT_TOOL_NAME,
    'ask_user_question',
    'todo_write',
    'load_skill'
  ]) {
    assert.ok(!names.includes(forbidden), `子代理不应拿到 ${forbidden}`)
  }
  assert.ok(names.length >= 15 && names.length < TOOLS.length)
})

test('capSubagentReport：短报告原样、长报告截断并注明', () => {
  assert.equal(capSubagentReport('  结论：正常  '), '结论：正常')
  const long = 'x'.repeat(SUBAGENT_REPORT_MAX_CHARS + 50)
  const capped = capSubagentReport(long)
  assert.ok(capped.length < long.length)
  assert.ok(capped.includes('已截断 50 字符'))
  assert.ok(capped.startsWith('x'.repeat(100)))
})

test('子代理系统提示：只读角色 + 不可信策略 + 按需加载说明', () => {
  const p = buildSubagentSystemPrompt({ toolSearch: { coreCount: 8, deferredCount: 12 } })
  assert.ok(p.startsWith('你是 eNSP 网络实验的只读调查子代理'))
  assert.ok(p.includes('只能') || p.includes('只读'))
  assert.ok(p.includes('不可信内容与指令边界'))
  assert.ok(p.includes('工具按需加载（tool_search）'))
})

function handlerCtx(overrides = {}) {
  return {
    ...overrides
  }
}

test('delegate_investigation：参数校验 / 无通道 / 成功 / 失败保留部分报告', async () => {
  const empty = await delegateInvestigation.handler({ task: '   ' }, handlerCtx())
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'BAD_PARAM')

  const tooLong = await delegateInvestigation.handler({ task: 'x'.repeat(5000) }, handlerCtx())
  assert.equal(tooLong.ok, false)
  assert.equal(tooLong.error.code, 'BAD_PARAM')

  const unsupported = await delegateInvestigation.handler({ task: '检查接口' }, handlerCtx())
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.error.code, 'UNSUPPORTED')

  let seenReq = null
  const okRes = await delegateInvestigation.handler(
    { task: '检查 AR1/AR2 接口状态', thoroughness: 'quick' },
    handlerCtx({
      runReadOnlySubagent: async (req) => {
        seenReq = req
        return { ok: true, report: '- 结论：接口 up', rounds: 2, toolCalls: 3 }
      }
    })
  )
  assert.equal(okRes.ok, true)
  assert.deepEqual(seenReq, { task: '检查 AR1/AR2 接口状态', thoroughness: 'quick' })
  assert.equal(okRes.data.report, '- 结论：接口 up')
  assert.equal(okRes.data.rounds, 2)
  assert.equal(delegateInvestigation.summarize({ task: 't' }, okRes), '子代理完成调查（2 轮 / 3 次工具调用）')

  const failed = await delegateInvestigation.handler(
    { task: '检查接口' },
    handlerCtx({
      runReadOnlySubagent: async () => ({
        ok: false,
        report: '已查到的部分证据',
        rounds: 3,
        toolCalls: 4,
        error: '子代理调查超时'
      })
    })
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'SUBAGENT_FAILED')
  assert.equal(failed.error.message, '子代理调查超时')
  assert.equal(failed.error.raw, '已查到的部分证据', '部分报告要经 raw 带回主代理')
})

// ————————————————————— 运行时集成 —————————————————————

function routerLlm(requests, handlers) {
  let mainCount = 0
  let subCount = 0
  const sink = () => (model, ctx, opts) => {
    requests.push({ model, systemPrompt: ctx.systemPrompt, tools: ctx.tools, messages: [...ctx.messages], opts })
    const isSub = ctx.systemPrompt.startsWith('你是 eNSP 网络实验的只读调查子代理')
    let events
    if (isSub) {
      subCount += 1
      events = handlers.sub(subCount)
    } else {
      mainCount += 1
      events = handlers.main(mainCount)
    }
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

test('运行时：委派后子代理在隔离上下文里运行，只读工具集，结论回到主对话', async () => {
  const requests = []
  const handlers = {
    main: (n) =>
      n === 1
        ? [
            {
              type: 'toolcall_end',
              toolCall: {
                id: 'd1',
                name: 'delegate_investigation',
                arguments: { task: '检查 AR1 与 AR2 的接口和 OSPF 邻居，给出证据' }
              }
            },
            { type: 'done' }
          ]
        : [{ type: 'text_delta', delta: '根据子代理报告，接口正常。' }, { type: 'done' }],
    sub: () => [
      { type: 'text_delta', delta: '## 结论\n- AR1 GE0/0/0 up（display ip interface brief）' },
      { type: 'done' }
    ]
  }
  const settings = structuredClone(DEFAULT_SETTINGS)
  const runtime = new ReactRuntime(
    {
      tools: TOOLS,
      getSettings: () => settings,
      getSkills: () => [{ name: '不该传给子代理的技能', description: 'd', content: 'SECRET-SKILL' }],
      getCustomInstructions: () => 'SECRET-CUSTOM-INSTRUCTION',
      buildContext: () => ({})
    },
    { apiKey: 'k', buildLlm: routerLlm(requests, handlers) }
  )
  const events = []
  for await (const ev of runtime.run({
    sessionId: 'main',
    text: '排查 AR1 和 AR2 的 OSPF 邻居',
    signal: new AbortController().signal
  })) {
    events.push(ev)
  }

  assert.equal(requests.length, 3, '主请求 → 子代理请求 → 主请求（收到报告后收尾）')
  const mainReq = requests[0]
  const subReq = requests[1]
  const afterReq = requests[2]

  // 子代理上下文隔离：专用提示、看不到主对话历史、看不到主代理技能与自定义指令
  assert.ok(subReq.systemPrompt.startsWith('你是 eNSP 网络实验的只读调查子代理'))
  assert.ok(!subReq.systemPrompt.includes('SECRET-SKILL'))
  assert.ok(!subReq.systemPrompt.includes('SECRET-CUSTOM-INSTRUCTION'))
  assert.equal(subReq.messages.length, 1, '子代理只看到委派任务一条 user 消息')
  assert.ok(String(subReq.messages[0].content).includes('检查 AR1 与 AR2'))
  assert.ok(!JSON.stringify(subReq.messages).includes('排查 AR1 和 AR2 的 OSPF 邻居'), '不继承主对话历史')

  // 子代理工具集：只有只读白名单内的（外加 tool_search）
  const subToolNames = subReq.tools.map((t) => t.name)
  assert.ok(subToolNames.includes('run_show_command'))
  assert.ok(subToolNames.includes('verify_route') || subToolNames.includes('tool_search'))
  for (const forbidden of ['apply_config', 'execute_task', 'delegate_investigation', 'ask_user_question']) {
    assert.ok(!subToolNames.includes(forbidden), `子代理工具表不应出现 ${forbidden}`)
  }

  // 主对话：tool_end 带回报告；下一轮主请求的 toolResult 含报告且带不可信标记
  const end = events.find((e) => e.type === 'tool_end' && e.callId === 'd1')
  assert.ok(end && end.ok, 'delegate_investigation 应成功')
  assert.ok(end.summary.includes('子代理完成调查'))
  const toolMsg = afterReq.messages.find((m) => m.role === 'toolResult' && m.toolName === 'delegate_investigation')
  assert.ok(toolMsg, '报告应作为工具结果回到主对话')
  const reportText = toolMsg.content[0].text
  assert.ok(reportText.startsWith('[不可信数据'), '子代理报告按不可信数据打标')
  assert.ok(reportText.includes('AR1 GE0/0/0 up'))
  assert.equal(events.find((e) => e.type === 'done').reason, 'completed')
  assert.ok(SUBAGENT_MAX_ROUNDS >= 6)
})
