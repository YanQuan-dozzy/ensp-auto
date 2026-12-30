/**
 * v2.31：上下文工程 —— 工具按需加载（tool_search）与技能渐进披露（load_skill）。
 *
 * 守的几条线：
 *  1. **工具目录可按关键词召回**（中英文、口语说法、外部 MCP 工具）；
 *  2. **默认只下发核心工具**，搜索加载 / 直接调用成功的工具在下一轮变为可用；
 *  3. **小工具表不启用按需加载**（全量下发更省一次往返，也不改变旧行为）；
 *  4. **启用技能的正文不进 system prompt**，只列目录，正文只能经 load_skill 读取；
 *  5. 元数据守卫：新增内置工具必须在 TOOL_META 登记，否则召回会静默变差。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ReactRuntime,
  DEFAULT_SETTINGS,
  TOOLS,
  Type,
  toolSearch,
  loadSkill,
  SKILL_LOAD_MAX_CHARS,
  buildToolCatalog,
  rankTools,
  queryTokens,
  isCoreTool,
  shouldDeferTools,
  CORE_TOOL_NAMES,
  TOOL_META,
  TOOL_SEARCH_NAME,
  LOAD_SKILL_NAME,
  TOOL_SEARCH_THRESHOLD,
  buildSkillIndex,
  buildAgentSystemPrompt,
  buildToolSearchPromptBlock
} from '../.build/harness.mjs'

const toolNames = (tools) => tools.map((t) => t.name)

// ————————————————————— 元数据与召回 —————————————————————

test('元数据守卫：每个内置工具（除 tool_search 自身）都登记了分组与关键词', () => {
  const missing = toolNames(TOOLS).filter(
    (n) => n !== TOOL_SEARCH_NAME && !Object.prototype.hasOwnProperty.call(TOOL_META, n)
  )
  assert.deepEqual(missing, [], `以下工具未登记 TOOL_META：${missing.join(', ')}`)
  // 核心工具必须都在工具表里（少一个会导致它能被搜到却无法激活）
  const known = new Set(toolNames(TOOLS))
  const lost = CORE_TOOL_NAMES.filter((n) => !known.has(n))
  assert.deepEqual(lost, [], `CORE_TOOL_NAMES 里有不存在的工具：${lost.join(', ')}`)
})

test('queryTokens：英文拆词 + 中文二元切分，短于 2 字符的噪声丢弃', () => {
  const toks = queryTokens('验证 ping 连通性')
  assert.ok(toks.includes('ping'))
  assert.ok(toks.includes('验证'))
  assert.ok(toks.includes('连通'))
  assert.ok(toks.includes('通性'))
  assert.ok(!toks.includes('a'))
  assert.deepEqual(queryTokens('   '), [])
})

test('rankTools：口语化关键词能召回正确工具', () => {
  const catalog = buildToolCatalog(TOOLS)
  const top = (q) => rankTools(q, catalog, { limit: 3 })[0]?.name

  assert.equal(top('验证 ping 连通性'), 'verify_ping')
  assert.equal(top('ping'), 'verify_ping')
  assert.equal(top('导入拓扑文件'), 'import_topology_file')
  assert.equal(top('save_topo_file'), 'save_topo_file')
  assert.equal(top('链路聚合 怎么验证'), 'verify_eth_trunk')
  assert.equal(top('回滚到之前的配置'), 'restore_snapshot')
  assert.equal(top('查 vrp 命令语法'), 'lookup_vrp_command')
  assert.equal(top('查看接口状态是否 up'), 'verify_connectivity')
})

test('rankTools：空查询返回空；limit 受限在 1..TOOL_SEARCH_MAX_LIMIT', () => {
  const catalog = buildToolCatalog(TOOLS)
  assert.deepEqual(rankTools('', catalog), [])
  const many = rankTools('配置', catalog, { limit: 100 })
  assert.ok(many.length <= 10, '最多返回 10 个')
  const one = rankTools('配置', catalog, { limit: 1 })
  assert.equal(one.length, 1)
})

test('rankTools：外部 MCP 工具可从名字/描述/派生关键词召回（如抓包）', () => {
  const catalog = buildToolCatalog([
    ...TOOLS,
    {
      name: 'mcp__wireshark__wireshark_open_file',
      description: 'Open a pcap file for analysis'
    }
  ])
  const hits = rankTools('抓包 pcap', catalog, { limit: 3 })
  assert.ok(hits.some((h) => h.name === 'mcp__wireshark__wireshark_open_file'))
})

test('shouldDeferTools：大工具表启用，小表 / 缺 tool_search / 全核心 不启用', () => {
  assert.equal(shouldDeferTools(TOOLS), true, '内置工具表（>阈值）应启用按需加载')
  assert.equal(shouldDeferTools([{ name: 'run_show_command' }, { name: 'tool_search' }]), false)
  const manyWithoutSearch = Array.from({ length: 30 }, (_, i) => ({ name: `custom_${i}` }))
  assert.equal(shouldDeferTools(manyWithoutSearch), false)
  assert.equal(isCoreTool('tool_search'), true)
  assert.equal(isCoreTool(LOAD_SKILL_NAME), true)
  assert.equal(isCoreTool('verify_route'), false)
  assert.ok(TOOLS.length > TOOL_SEARCH_THRESHOLD)
})

// ————————————————————— tool_search 工具 —————————————————————

function searchCtx(active = CORE_TOOL_NAMES) {
  return {
    toolCatalog: () => buildToolCatalog(TOOLS),
    activeToolNames: () => active
  }
}

test('tool_search：按关键词返回并标记要加载的工具', async () => {
  const r = await toolSearch.handler({ query: '验证路由表' }, searchCtx())
  assert.equal(r.ok, true)
  assert.ok(r.data.loaded.includes('verify_route'), `未召回 verify_route：${JSON.stringify(r.data)}`)
  assert.ok(r.data.loaded.length <= 6)
  assert.ok(!r.data.loaded.includes('verify_ping'), '已在可用列表的核心工具不应重复加载')
  assert.ok(r.data.already.every((n) => !r.data.loaded.includes(n)), '两个列表不能重叠')
  assert.ok(r.data.hint.includes('已加载'))
  assert.ok(r.data.matches.every((m) => m.description.length <= 121))
  assert.equal(r.data.totalTools, TOOLS.length - 1, '目录不含 tool_search 自身')
})

test('tool_search：命中本来就可用的核心工具时不重复加载', async () => {
  const r = await toolSearch.handler({ query: 'run_show_command display' }, searchCtx())
  assert.equal(r.ok, true)
  assert.ok(r.data.already.includes('run_show_command'))
  assert.ok(!r.data.loaded.includes('run_show_command'), '已可用的核心工具不进 loaded（否则会重复激活）')
  assert.ok(r.data.hint.includes('本来就在可用列表'))
})

test('tool_search：无效参数 / 无目录 / 无匹配都给出可执行的下一步提示', async () => {
  const empty = await toolSearch.handler({ query: '  ' }, searchCtx())
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'BAD_PARAM')

  const noCatalog = await toolSearch.handler({ query: 'ping' }, {})
  assert.equal(noCatalog.ok, false)
  assert.equal(noCatalog.error.code, 'UNSUPPORTED')

  const miss = await toolSearch.handler({ query: 'zzzqqqxxx' }, searchCtx())
  assert.equal(miss.ok, true, '搜不到不是错误')
  assert.deepEqual(miss.data.loaded, [])
  assert.ok(miss.data.hint.includes('工具分组'), '要告诉模型可以按分组换词重试')
})

test('tool_search：limit 生效且不会超过上限', async () => {
  const r = await toolSearch.handler({ query: '配置', limit: 2 }, searchCtx())
  assert.equal(r.ok, true)
  assert.ok(r.data.loaded.length <= 2)
})

// ————————————————————— load_skill 工具 —————————————————————

const SKILLS = [
  { name: 'OSPF 排障', description: 'OSPF 邻居建不起来时使用', content: '# 步骤\nUNIQUE-SKILL-BODY-42' },
  { name: 'OSPF 规划', description: '地址规划', content: '规划正文' }
]

test('load_skill：按名称读取正文（忽略大小写与首尾空格）', async () => {
  const r = await loadSkill.handler(
    { name: '  ospf 排障 ' },
    { skills: () => SKILLS }
  )
  assert.equal(r.ok, true)
  assert.equal(r.data.name, 'OSPF 排障')
  assert.ok(r.data.content.includes('UNIQUE-SKILL-BODY-42'))
  assert.equal(r.data.truncated, undefined)
})

test('load_skill：未找到 / 歧义 / 缺通道都不静默猜', async () => {
  const notFound = await loadSkill.handler({ name: '不存在的技能' }, { skills: () => SKILLS })
  assert.equal(notFound.ok, false)
  assert.equal(notFound.error.code, 'NOT_FOUND')
  assert.ok(notFound.error.message.includes('OSPF 排障'), '要列出可用技能，模型才知道怎么改')

  const ambiguous = await loadSkill.handler({ name: 'OSPF' }, { skills: () => SKILLS })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.error.code, 'AMBIGUOUS')

  const noChannel = await loadSkill.handler({ name: 'OSPF 排障' }, {})
  assert.equal(noChannel.ok, false)
  assert.equal(noChannel.error.code, 'UNSUPPORTED')

  const blank = await loadSkill.handler({ name: '' }, { skills: () => SKILLS })
  assert.equal(blank.ok, false)
  assert.equal(blank.error.code, 'BAD_PARAM')
})

test('load_skill：超长正文截断并如实标注', async () => {
  const huge = [{ name: '长手册', description: '', content: 'x'.repeat(SKILL_LOAD_MAX_CHARS + 100) }]
  const r = await loadSkill.handler({ name: '长手册' }, { skills: () => huge })
  assert.equal(r.ok, true)
  assert.equal(r.data.truncated, true)
  assert.equal(r.data.content.length, SKILL_LOAD_MAX_CHARS)
  assert.equal(r.data.omittedChars, 100)
})

// ————————————————————— 技能目录与提示词 —————————————————————

test('buildSkillIndex：只列名称与描述，不含正文，并要求先读正文', () => {
  const idx = buildSkillIndex(SKILLS)
  assert.ok(idx.includes('# 已启用技能（目录）'))
  assert.ok(idx.includes('OSPF 排障'))
  assert.ok(idx.includes('邻居建不起来时使用'))
  assert.ok(idx.includes('load_skill'))
  assert.ok(!idx.includes('UNIQUE-SKILL-BODY-42'), '正文绝不能出现在目录里')
  assert.equal(buildSkillIndex([]), '')
})

test('buildAgentSystemPrompt：progressiveSkills 开启时只注目录；默认路径保持整段注入（兼容）', () => {
  const legacy = buildAgentSystemPrompt(SKILLS)
  assert.ok(legacy.includes('UNIQUE-SKILL-BODY-42'), '默认路径不回归')

  const progressive = buildAgentSystemPrompt(SKILLS, undefined, { progressiveSkills: true })
  assert.ok(progressive.includes('# 已启用技能（目录）'))
  assert.ok(!progressive.includes('UNIQUE-SKILL-BODY-42'))
  assert.ok(progressive.includes('load_skill'))
})

test('buildToolSearchPromptBlock：写明核心/延迟数量与用法', () => {
  const block = buildToolSearchPromptBlock({ coreCount: 14, deferredCount: 40 })
  assert.ok(block.includes('工具按需加载（tool_search）'))
  assert.ok(block.includes('54 个工具'))
  assert.ok(block.includes('14 个常用核心工具'))
  assert.ok(block.includes('40 个'))
  const prompt = buildAgentSystemPrompt([], undefined, {
    toolSearch: { coreCount: 14, deferredCount: 40 }
  })
  assert.ok(prompt.includes('工具按需加载（tool_search）'))
})

// ————————————————————— 运行时：按需加载 —————————————————————

/** 可编程桩：按脚本回事件；把每次请求的 tools / systemPrompt / messages 记下来 */
function scriptedLlm(requests, script) {
  let mainCall = 0
  const sink = (via) => (model, ctx, opts) => {
    mainCall += 1
    requests.push({
      via,
      model,
      opts,
      tools: ctx.tools,
      systemPrompt: ctx.systemPrompt,
      messages: [...ctx.messages]
    })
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

async function drive({ tools, script, skills = [] }) {
  const requests = []
  const settings = structuredClone(DEFAULT_SETTINGS)
  const runtime = new ReactRuntime(
    {
      tools,
      getSettings: () => settings,
      getSkills: () => skills,
      getCustomInstructions: () => '',
      buildContext: () => ({})
    },
    { apiKey: 'k', buildLlm: scriptedLlm(requests, script) }
  )
  const events = []
  for await (const ev of runtime.run({
    sessionId: 'main',
    text: '开始',
    signal: new AbortController().signal
  })) {
    events.push(ev)
  }
  return { requests, events }
}

const callEvent = (id, name, args) => ({
  type: 'toolcall_end',
  toolCall: { id, name, arguments: args }
})

test('运行时：完整工具表下首轮只下发核心工具，搜索后下一轮激活对应工具且系统提示不变', async () => {
  const { requests, events } = await drive({
    tools: TOOLS,
    script: [
      [callEvent('c1', 'tool_search', { query: '验证路由表', limit: 6 }), { type: 'done' }],
      [{ type: 'text_delta', delta: '完成' }, { type: 'done' }]
    ]
  })

  assert.equal(requests.length, 2, '搜索一轮 + 收尾一轮')
  const first = toolNames(requests[0].tools)
  const second = toolNames(requests[1].tools)
  assert.ok(first.includes('apply_config'), '核心工具直接可用')
  assert.ok(first.includes('tool_search'))
  assert.ok(first.includes('load_skill'))
  assert.ok(!first.includes('verify_route'), '延迟工具首轮不占上下文')
  assert.ok(!first.includes('import_topology_file'))
  assert.equal(first.length, CORE_TOOL_NAMES.length, `首轮只应有 ${CORE_TOOL_NAMES.length} 个核心工具`)
  assert.ok(requests[0].systemPrompt.includes('工具按需加载（tool_search）'))
  assert.ok(requests[0].systemPrompt.includes(`${TOOLS.length} 个工具`))

  assert.ok(second.includes('verify_route'), '搜索加载后下一轮可直接调用')
  assert.ok(second.length > first.length, '加载后工具数应增加')
  assert.ok(second.length <= first.length + 6, '一次搜索最多新增 6 个工具')
  assert.equal(requests[1].systemPrompt, requests[0].systemPrompt, 'system prompt 必须逐字不变（prompt cache 前缀）')

  const end = events.find((e) => e.type === 'tool_end' && e.callId === 'c1')
  assert.ok(end && end.ok, 'tool_search 应执行成功')
  assert.ok(end.summary.includes('已加载'))
  assert.equal(events.find((e) => e.type === 'done').reason, 'completed')
})

test('运行时：小工具表不启用按需加载（全量下发，旧行为不变）', async () => {
  const small = TOOLS.filter((t) =>
    ['run_show_command', 'apply_config', 'list_devices'].includes(t.name)
  )
  const { requests } = await drive({ tools: small, script: [[{ type: 'done' }]] })
  assert.deepEqual(toolNames(requests[0].tools).sort(), ['apply_config', 'list_devices', 'run_show_command'])
  assert.ok(!requests[0].systemPrompt.includes('工具按需加载'))
})

test('运行时：直接调用成功的延迟工具在下一轮保持可见', async () => {
  const mk = (name) => ({
    name,
    description: 'stub',
    risk: 'read',
    scope: 'local',
    schema: Type.Object({}, { additionalProperties: false }),
    summarize: () => name,
    handler: async () => ({ ok: true, data: { done: name }, meta: { ms: 1 } })
  })
  const tools = [
    toolSearch,
    loadSkill,
    ...Array.from({ length: 22 }, (_, i) => mk(`custom_tool_${i}`))
  ]
  assert.equal(shouldDeferTools(tools), true)
  const { requests } = await drive({
    tools,
    script: [
      [callEvent('c1', 'custom_tool_0', {}), { type: 'done' }],
      [{ type: 'done' }]
    ]
  })
  assert.ok(!toolNames(requests[0].tools).includes('custom_tool_0'), '首轮不应下发延迟工具')
  assert.deepEqual(toolNames(requests[0].tools).sort(), ['load_skill', 'tool_search'])
  assert.ok(toolNames(requests[1].tools).includes('custom_tool_0'), '直接调用成功后应激活')
  assert.ok(!toolNames(requests[1].tools).includes('custom_tool_1'), '没调过的仍保持延迟')
})

test('运行时：技能正文不进 system prompt，load_skill 读取后才出现在消息里', async () => {
  const skills = [
    { name: 'OSPF 排障', description: '邻居建不起来时使用', content: '# 步骤\nUNIQUE-SKILL-BODY-42' }
  ]
  const { requests, events } = await drive({
    tools: TOOLS,
    skills,
    script: [
      [callEvent('c1', 'load_skill', { name: 'OSPF 排障' }), { type: 'done' }],
      [{ type: 'text_delta', delta: '完成' }, { type: 'done' }]
    ]
  })
  const sys = requests[0].systemPrompt
  assert.ok(sys.includes('# 已启用技能（目录）'), '只注目录')
  assert.ok(sys.includes('OSPF 排障'))
  assert.ok(sys.includes('邻居建不起来时使用'))
  assert.ok(!sys.includes('UNIQUE-SKILL-BODY-42'), '正文不得预注入')
  assert.ok(sys.includes('load_skill'))
  assert.ok(toolNames(requests[0].tools).includes('load_skill'))

  const transcript = JSON.stringify(requests[1].messages)
  assert.ok(transcript.includes('UNIQUE-SKILL-BODY-42'), '读取后正文才进入工具结果')
  const end = events.find((e) => e.type === 'tool_end' && e.callId === 'c1')
  assert.ok(end && end.ok)
  assert.ok(end.summary.includes('OSPF 排障'))
})
