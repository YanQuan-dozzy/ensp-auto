import {
  rankTools,
  TOOL_SEARCH_DEFAULT_LIMIT,
  TOOL_SEARCH_MAX_LIMIT,
  TOOL_SEARCH_NAME,
  type ToolCatalogEntry
} from '@shared/tool-search'
import { fail, ok, Type, type ToolSpec } from './registry'

/**
 * `tool_search`（v2.31）：渐进式工具披露的检索入口。
 *
 * 工具表较大时（> TOOL_SEARCH_THRESHOLD），运行时只把核心工具直接下发给模型；
 * 其余工具靠本工具按关键词检索、由运行时在下一轮激活。工具本身只负责「查」与
 * 「报告要加载谁」—— 真正把工具加进请求是运行时的事（它才持有 active 集合）。
 *
 * 返回的 `data.loaded` 是**新加载**的工具名（运行时据此激活），`data.already`
 * 是命中但本来就可见的（核心工具）—— 两者分开，模型与界面都能看出差别。
 */

const MAX_DESC_CHARS = 120

function shortDesc(text: string): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  return t.length > MAX_DESC_CHARS ? `${t.slice(0, MAX_DESC_CHARS)}…` : t
}

function groupsOf(catalog: readonly ToolCatalogEntry[]): string[] {
  const seen = new Set<string>()
  for (const e of catalog) {
    if (e.group && !seen.has(e.group)) seen.add(e.group)
  }
  return [...seen]
}

export const toolSearch: ToolSpec<{ query: string; limit?: number }> = {
  name: TOOL_SEARCH_NAME,
  description:
    '按关键词搜索并加载当前未直接提供的工具。可用工具较多时，常用核心工具已经直接给你；' +
    '其余工具（验证、拓扑导入导出、模板与任务、诊断、知识库、报告、外部 MCP 等）需要先调用本工具，' +
    '用中文或英文描述你要完成的事（如「验证 ping 连通性」「导入拓扑文件」「批量配置」「查 VRP 命令」），' +
    '一次最多返回 6 个最相关的工具并自动加载，下一轮可直接调用。' +
    '可换关键词多次搜索补齐不同方面的工具；不要用它搜已经在你工具列表里的核心工具。',
  risk: 'read',
  scope: 'local',
  // 外部 MCP 出口看到的是完整内置工具表，不需要按需加载
  mcpExposed: false,
  schema: Type.Object(
    {
      query: Type.String({
        description: '要完成的事或能力的关键词，中文或英文皆可，如「验证路由」「回滚快照」「抓包」'
      }),
      limit: Type.Optional(
        Type.Number({
          description: `本次最多加载几个工具（1~${TOOL_SEARCH_MAX_LIMIT}，默认 ${TOOL_SEARCH_DEFAULT_LIMIT}）`,
          minimum: 1,
          maximum: TOOL_SEARCH_MAX_LIMIT
        })
      )
    },
    { additionalProperties: false }
  ),
  summarize: (args, result) => {
    const d = result.data as { loaded?: string[]; already?: string[] } | undefined
    const loaded = d?.loaded ?? []
    if (loaded.length > 0) return `已加载 ${loaded.length} 个工具：${loaded.join('、')}`
    const already = d?.already ?? []
    if (already.length > 0) return `工具已在可用列表：${already.join('、')}`
    return `未找到匹配「${(args?.query ?? '').slice(0, 30)}」的工具`
  },
  handler: async (args, ctx) => {
    const t0 = Date.now()
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    if (!query) {
      return fail(
        'BAD_PARAM',
        'query 不能为空：请描述你要完成的事（如「验证 ping 连通性」「导入拓扑文件」「批量配置」）。',
        { ms: Date.now() - t0 }
      )
    }
    const catalog = ctx.toolCatalog?.() ?? []
    if (catalog.length === 0) {
      return fail(
        'UNSUPPORTED',
        '当前运行环境没有可搜索的工具目录（例如通过外部 MCP 客户端调用时）。请直接使用已有工具。',
        { ms: Date.now() - t0 }
      )
    }

    const limitRaw = typeof args?.limit === 'number' && Number.isFinite(args.limit) ? args.limit : TOOL_SEARCH_DEFAULT_LIMIT
    const limit = Math.min(TOOL_SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(limitRaw)))
    const active = new Set(ctx.activeToolNames?.() ?? [])
    // 多取一些再拆分：避免前几名全是「已可用」时把新工具挤掉
    const ranked = rankTools(query, catalog, { limit: TOOL_SEARCH_MAX_LIMIT })
    const fresh = ranked.filter((e) => !active.has(e.name)).slice(0, limit)
    const already = ranked.filter((e) => active.has(e.name))
    const ms = Date.now() - t0

    if (ranked.length === 0) {
      const groups = groupsOf(catalog).join('、')
      return ok(
        {
          query,
          loaded: [],
          already: [],
          matches: [],
          totalTools: catalog.length,
          hint:
            `没有匹配「${query}」的工具。请换成更贴近能力的中文或英文关键词重试` +
            `（例如「验证」「拓扑」「模板」「诊断」「报告」「抓包」）。可用的工具分组：${groups}。`
        },
        { ms }
      )
    }

    const matches = fresh.map((e) => ({
      name: e.name,
      group: e.group,
      description: shortDesc(e.description)
    }))
    const loaded = fresh.map((e) => e.name)
    const alreadyNames = already.map((e) => e.name)
    const remaining = Math.max(0, catalog.length - active.size - loaded.length)

    const parts: string[] = []
    if (loaded.length > 0) {
      parts.push(
        `已加载 ${loaded.length} 个工具（下一轮可直接调用）：` +
          matches.map((m) => `${m.name}（${m.group}）`).join('、') +
          '。'
      )
    }
    if (alreadyNames.length > 0) {
      parts.push(`以下匹配工具本来就在可用列表中，可直接调用：${alreadyNames.join('、')}。`)
    }
    if (remaining > 0) {
      parts.push(`目录里还有 ${remaining} 个未加载的工具；需要其它能力时换关键词再搜一次。`)
    }

    return ok(
      {
        query,
        loaded,
        already: alreadyNames,
        matches,
        totalTools: catalog.length,
        remaining,
        hint: parts.join('')
      },
      { ms }
    )
  }
}
