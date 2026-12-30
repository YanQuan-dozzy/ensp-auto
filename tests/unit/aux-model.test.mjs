/**
 * v2.32：辅助模型路由（标题 / 摘要）。
 *
 * 守的线：
 *  1. 辅助档案必须指向现存档案，无效/空不落键（旧设置形状不变）；
 *  2. 配置了 aux 后，标题请求走辅助档案（模型 + 密钥），主对话仍用活跃档案；
 *  3. 辅助端点装配失败时静默回退主档案（辅助任务不能拖垮主任务）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ReactRuntime,
  DEFAULT_SETTINGS,
  normalizeAgentSettings,
  auxProfileOf
} from '../.build/harness.mjs'

const baseProfile = () => structuredClone(DEFAULT_SETTINGS.agent.profiles[0])
const mkProfile = (id, model) => ({ ...baseProfile(), id, label: id, model })

test('normalizeAgentSettings：auxProfileId 有效保留，无效/空不落键', () => {
  const a = mkProfile('p-a', 'model-a')
  const b = mkProfile('p-b', 'model-b')

  const kept = normalizeAgentSettings({
    profiles: [a, b],
    activeProfileId: 'p-a',
    auxProfileId: 'p-b',
    systemPrompt: ''
  })
  assert.equal(kept.auxProfileId, 'p-b')
  assert.equal(auxProfileOf(kept)?.id, 'p-b')

  const invalid = normalizeAgentSettings({
    profiles: [a, b],
    activeProfileId: 'p-a',
    auxProfileId: 'p-gone',
    systemPrompt: ''
  })
  assert.equal('auxProfileId' in invalid, false, '无效 id 丢弃且不落键')
  assert.equal(auxProfileOf(invalid), null)

  const none = normalizeAgentSettings({ profiles: [a, b], activeProfileId: 'p-a', systemPrompt: '' })
  assert.equal('auxProfileId' in none, false, '未设置时保持旧设置对象形状')
  assert.equal(auxProfileOf(none), null)
  assert.equal(auxProfileOf(undefined), null)
})

// ————————————————————— 运行时 —————————————————————

function fakeTree() {
  const tree = {
    title: '',
    getTree: () => [{ id: 'n1', role: 'user', content: '配置 OSPF 邻居' }],
    needsAutoTitle: () => true,
    titleEditable: () => true,
    setAutoTitle: (_rootId, title) => {
      tree.title = title
      return true
    },
    markSettled: () => {}
  }
  return tree
}

function makeLlm(requests, builds, opts = {}) {
  return async (cfg) => {
    builds.push(cfg)
    if (opts.failModel && cfg.model === opts.failModel) throw new Error('aux endpoint down')
    const sink = (model, ctx, callOpts) => {
      const isAux = ctx.systemPrompt.startsWith('你是会话标题生成器')
      requests.push({
        model: model.id,
        apiKey: callOpts.apiKey,
        isAux,
        systemPrompt: ctx.systemPrompt
      })
      const events = isAux
        ? [{ type: 'text_delta', delta: 'OSPF 邻居排查' }, { type: 'done' }]
        : [{ type: 'text_delta', delta: '完成' }, { type: 'done' }]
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
          const text = events.filter((e) => e.type === 'text_delta').map((e) => e.delta).join('')
          return {
            role: 'assistant',
            content: [{ type: 'text', text }],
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
    return {
      provider: 'compat',
      modelId: cfg.model,
      models: {
        getModel: () => ({ id: cfg.model, contextWindow: 100000, maxTokens: 4096 }),
        stream: sink,
        streamSimple: sink
      }
    }
  }
}

async function runWithTitle({ aux, failModel } = {}) {
  const requests = []
  const builds = []
  const tree = fakeTree()
  const settings = structuredClone(DEFAULT_SETTINGS)
  const primary = mkProfile('p-main', 'main-model')
  const auxProf = mkProfile('p-aux', 'fast-model')
  settings.agent = {
    ...settings.agent,
    profiles: [primary, auxProf],
    activeProfileId: 'p-main',
    systemPrompt: ''
  }
  settings.title = { ...settings.title, enabled: true, timeoutMs: 2000 }
  const runtime = new ReactRuntime(
    {
      tools: [],
      getSettings: () => settings,
      getSkills: () => [],
      getCustomInstructions: () => '',
      sessionTree: tree,
      buildContext: () => ({})
    },
    {
      apiKey: 'main-key',
      buildLlm: makeLlm(requests, builds, { failModel }),
      ...(aux ? { aux: { profile: auxProf, apiKey: 'aux-key' } } : {})
    }
  )
  const events = []
  for await (const ev of runtime.run({
    sessionId: 'main',
    rootId: 'root-1',
    text: '配置 OSPF 邻居',
    signal: new AbortController().signal
  })) {
    events.push(ev)
  }
  for (let i = 0; i < 150 && !tree.title; i++) await new Promise((r) => setTimeout(r, 10))
  return { requests, builds, tree, events }
}

test('运行时：配置 aux 后标题请求走辅助模型与辅助密钥，主对话仍用活跃档案', async () => {
  const { requests, builds, tree } = await runWithTitle({ aux: true })
  assert.equal(tree.title, 'OSPF 邻居排查', '标题应生成成功')
  assert.equal(requests.length, 2)
  assert.equal(requests[0].isAux, false)
  assert.equal(requests[0].model, 'main-model')
  assert.equal(requests[0].apiKey, 'main-key')

  const auxReq = requests.find((r) => r.isAux)
  assert.ok(auxReq, '应有标题辅助请求')
  assert.equal(auxReq.model, 'fast-model')
  assert.equal(auxReq.apiKey, 'aux-key')

  assert.ok(builds.some((b) => b.model === 'fast-model' && b.apiKey === 'aux-key'))
  assert.ok(builds.some((b) => b.model === 'main-model' && b.apiKey === 'main-key'))
})

test('运行时：未配置 aux 时标题请求仍用主模型（旧行为不变）', async () => {
  const { requests, tree } = await runWithTitle({})
  assert.equal(tree.title, 'OSPF 邻居排查')
  const auxReq = requests.find((r) => r.isAux)
  assert.equal(auxReq.model, 'main-model')
  assert.equal(auxReq.apiKey, 'main-key')
})

test('运行时：辅助端点装配失败时静默回退主模型', async () => {
  const { requests, tree } = await runWithTitle({ aux: true, failModel: 'fast-model' })
  assert.equal(tree.title, 'OSPF 邻居排查', '回退主模型后标题仍应生成')
  const auxReq = requests.find((r) => r.isAux)
  assert.equal(auxReq.model, 'main-model')
  assert.equal(auxReq.apiKey, 'main-key')
})
