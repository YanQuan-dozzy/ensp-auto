import { LOAD_SKILL_NAME } from '@shared/tool-search'
import { fail, ok, Type, type ToolSpec } from './registry'

/**
 * `load_skill`（v2.31）：技能渐进披露的读取入口。
 *
 * 启用的技能不再把正文整段塞进 system prompt —— 那里只列「名称 + 描述」目录；
 * 模型判断任务落在某个技能范围内时，调用本工具按名字取正文。
 *
 * 为什么值得多一次往返：技能正文常常是几千字的长手册，全部常驻会稀释注意力
 * 并击穿 prompt cache；目录只有一行一条，按需读取时正文才进上下文。
 * 未启用的技能不在这里——运行时注入的 `ctx.skills` 只含当前上下文命中的启用技能。
 */

/** 单次返回正文的上限：技能本就按预算编写（建议 5000 token 内），超长只可能是误粘贴 */
export const SKILL_LOAD_MAX_CHARS = 40_000

export const loadSkill: ToolSpec<{ name: string }> = {
  name: LOAD_SKILL_NAME,
  description:
    '读取一个已启用技能的完整操作手册正文。系统提示的「已启用技能」目录只列出名称与一句描述；' +
    '当任务属于某个技能描述的范围、或用户点名要用某个技能时，先调用本工具并传入技能名（name），' +
    '再严格按返回的手册执行。名称匹配忽略大小写与首尾空格；每次只读一个，已读过的技能不要重复加载。',
  risk: 'read',
  scope: 'local',
  // 对外 MCP 出口没有技能存储通道（ctx.skills 缺省），不外露避免误导
  mcpExposed: false,
  schema: Type.Object(
    {
      name: Type.String({
        description: '技能名称，重名时传已启用目录中的 id:标识，例如 id:ospf-2'
      })
    },
    { additionalProperties: false }
  ),
  summarize: (args, result) => {
    const d = result.data as { name?: string; chars?: number; truncated?: boolean } | undefined
    if (!result.ok) return `技能「${(args?.name ?? '').slice(0, 24)}」未加载`
    const note = d?.truncated ? '（正文过长，已截断）' : ''
    return `已加载技能：${d?.name ?? args?.name ?? ''}${note}`
  },
  handler: async (args, ctx) => {
    const t0 = Date.now()
    const raw = typeof args?.name === 'string' ? args.name.trim() : ''
    if (!raw) {
      return fail('BAD_PARAM', 'name 不能为空：请传入技能名（见系统提示里的「已启用技能」目录）。', {
        ms: Date.now() - t0
      })
    }
    if (!ctx.skills) {
      return fail(
        'UNSUPPORTED',
        '当前运行环境没有技能通道（例如通过外部 MCP 客户端调用时）。请按系统提示与通用规则继续。',
        { ms: Date.now() - t0 }
      )
    }
    const skills = ctx.skills() ?? []
    const norm = (s: string): string => s.trim().toLowerCase()
    const target = norm(raw)
    // 先精确（忽略大小写），再唯一包含匹配；命中多个时拒绝猜测
    const byId = target.startsWith('id:')
    const exact = skills.filter(s => byId ? s.id && s.id === target.slice(3).trim() : norm(s.name) === target)
    const matches = exact.length || byId ? exact : skills.filter(s => norm(s.name).includes(target))
    const hit = matches.length === 1 ? matches[0] : undefined
    if (!hit) {
      const names = skills.map((s) => s.name).filter(Boolean)
      const available = names.length > 0 ? names.join('、') : '（当前没有已启用技能）'
      if (matches.length > 1) {
        const choices = matches.map(s => s.id ? `${s.name}（id:${s.id}）` : s.name)
        return fail(
          'AMBIGUOUS',
          `技能名「${raw}」匹配到多个技能：${choices.join('、')}。请传完整名称或 id:标识。`,
          { ms: Date.now() - t0 }
        )
      }
      return fail(
        'NOT_FOUND',
        `未找到已启用技能「${raw}」。当前可用技能：${available}。请从目录里选一个准确名称；` +
          '若目录为空则说明没有启用任何技能，直接按通用规则继续。',
        { ms: Date.now() - t0 }
      )
    }
    const body = (hit.content ?? '').trim()
    const truncated = body.length > SKILL_LOAD_MAX_CHARS
    const content = truncated ? body.slice(0, SKILL_LOAD_MAX_CHARS) : body
    return ok(
      {
        ...(hit.id ? { id: hit.id } : {}),
        name: hit.name,
        description: hit.description ?? '',
        content,
        chars: body.length,
        ...(truncated ? { truncated: true, omittedChars: body.length - content.length } : {})
      },
      { ms: Date.now() - t0 }
    )
  }
}
