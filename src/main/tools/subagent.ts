import {
  SUBAGENT_TASK_MAX_CHARS,
  SUBAGENT_TOOL_NAME,
  type SubagentRequest
} from '@shared/subagent'
import { fail, ok, Type, type ToolSpec } from './registry'

/**
 * `delegate_investigation`（v2.32）：把一次**只读调查**委派给隔离上下文的子代理。
 *
 * 工具本身很薄：校验参数 → 调运行时注入的 `ctx.runReadOnlySubagent` → 把压缩报告
 * 作为普通工具结果交回主代理。子代理的系统提示、工具白名单、轮次/超时/报告上限
 * 都在 `shared/subagent.ts` 与 `react.runtime.ts` 里，工具层拿不到也不需要知道。
 *
 * 外部 MCP 出口没有运行时子代理通道（ctx 缺省），所以声明 mcpExposed: false。
 */

export const delegateInvestigation: ToolSpec<{ task: string; thoroughness?: 'quick' | 'normal' }> = {
  name: SUBAGENT_TOOL_NAME,
  description:
    '把一次**只读调查**委派给独立上下文的子代理，只拿回一份压缩后的结论报告。' +
    '适用于：需要跨多台设备逐台收集/核对状态、日志或回显（这类过程性输出很长、主对话不需要保留明细）；' +
    '或一个自成一体、只需要结论的排查子问题。子代理只能调用只读工具（不能下发配置、不能连接设备、不能向用户提问），' +
    '看不到当前对话历史 —— 所以 task 必须写清：要查什么、涉及哪些设备（设备名与 ID）、要收集哪些证据、期望的报告结构。' +
    '简单的一次性查询（单台设备一条 display）不要委派，直接自己调用工具更快；需要改配置的任务也不要委派。',
  risk: 'read',
  scope: 'local',
  // 子代理报告的明细不回到主上下文，只回压缩结论；外部出口无此通道
  mcpExposed: false,
  schema: Type.Object(
    {
      task: Type.String({
        description:
          '给子代理的完整任务说明（它看不到当前对话）：目标、设备范围、要收集的证据、输出要求（≤4000 字）'
      }),
      thoroughness: Type.Optional(
        Type.String({
          description: "调查彻底程度：quick = 快速（最多 6 轮）/ normal（默认，最多 12 轮）",
          enum: ['quick', 'normal']
        })
      )
    },
    { additionalProperties: false }
  ),
  summarize: (_args, result) => {
    const d = result.data as { rounds?: number; toolCalls?: number } | undefined
    if (!result.ok) return '子代理调查未完成'
    return `子代理完成调查（${d?.rounds ?? 0} 轮 / ${d?.toolCalls ?? 0} 次工具调用）`
  },
  handler: async (args, ctx) => {
    const t0 = Date.now()
    const task = typeof args?.task === 'string' ? args.task.trim() : ''
    if (!task) {
      return fail(
        'BAD_PARAM',
        'task 不能为空：请写清调查目标、设备范围、要收集的证据与输出要求（子代理看不到当前对话）。',
        { ms: Date.now() - t0 }
      )
    }
    if (task.length > SUBAGENT_TASK_MAX_CHARS) {
      return fail(
        'BAD_PARAM',
        `task 过长（${task.length} 字符，上限 ${SUBAGENT_TASK_MAX_CHARS}）。请压缩成目标、设备范围、证据清单三部分。`,
        { ms: Date.now() - t0 }
      )
    }
    if (!ctx.runReadOnlySubagent) {
      return fail(
        'UNSUPPORTED',
        '当前运行环境没有只读子代理通道（例如通过外部 MCP 客户端调用时）。请直接使用只读工具自己完成调查。',
        { ms: Date.now() - t0 }
      )
    }
    const thoroughness = args?.thoroughness === 'quick' ? 'quick' : 'normal'
    const req: SubagentRequest = { task, thoroughness }
    const r = await ctx.runReadOnlySubagent(req)
    const ms = Date.now() - t0
    if (!r.ok) {
      // 有部分报告时用 raw 附上：主代理至少能拿到已查到的证据，而不是只看到一句失败
      return fail('SUBAGENT_FAILED', r.error || '只读子代理未能完成调查', { ms }, r.report || undefined)
    }
    return ok({ report: r.report, rounds: r.rounds, toolCalls: r.toolCalls }, { ms })
  }
}
