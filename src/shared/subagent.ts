/**
 * 只读子代理（上下文隔离，v2.32）—— 共享常量与纯函数。
 *
 * 依据 2025-2026 生产级 Agent 实践：把「输出很长、只需回传结论」的只读调查
 * （逐台收集状态、排查跨设备问题）交给独立上下文的子代理，主对话只拿到一份
 * 压缩报告，避免几十次工具回显把主上下文撑大、稀释注意力。
 *
 * 边界：
 * - **只读**：子代理只拿到显式白名单里的只读工具；写操作仍由主代理单线程完成；
 * - **隔离**：子代理不继承主对话历史与技能，只看到委派任务（调用方需把必要背景写进 task）；
 * - **有界**：轮次上限、超时上限、报告长度上限，防止委派失控；
 * - **不可信**：子代理报告内容来自设备回显等，主代理侧按不可信数据对待。
 */

export const SUBAGENT_TOOL_NAME = 'delegate_investigation'

/** 子代理最大轮次（不论主档案的 maxRounds 配多大） */
export const SUBAGENT_MAX_ROUNDS = 12
/** 子代理超时（毫秒）：委派不应无限挂住主任务 */
export const SUBAGENT_TIMEOUT_MS = 120_000
/** 回传主对话的报告上限（字符）—— 保住「只回传压缩结论」的初衷 */
export const SUBAGENT_REPORT_MAX_CHARS = 8_000
/** 委派任务描述上限（字符） */
export const SUBAGENT_TASK_MAX_CHARS = 4_000

/**
 * 只读子代理允许使用的工具白名单。
 *
 * 必须**显式枚举**而不能用 `risk === 'read'` 过滤：本仓有不少改状态的工具
 * 也是 risk read（connect_device / save_config_snapshot / register_device /
 * refresh_topology / rename_device / disconnect_device / ssh_connect …），
 * 按 risk 过滤会让子代理悄悄拥有写能力，直接违背「只读」承诺。
 * tool_search 由 subagentTools 另外并入（子代理也必须能按需加载验证类工具）。
 */
export const SUBAGENT_READONLY_TOOLS: readonly string[] = [
  // 设备信息与只读命令
  'get_device_context',
  'run_show_command',
  'change_view',
  'list_devices',
  'scan_devices',
  'collect_device_diagnostics',
  // 结构化验证
  'verify_ping',
  'verify_connectivity',
  'verify_dhcp',
  'verify_route',
  'verify_arp',
  'verify_nat',
  'verify_eth_trunk',
  'verify_expectation',
  'check_experiment',
  // 拓扑 / 知识 / 附件（本地只读）
  'get_topology',
  'find_topology_files',
  'lookup_vrp_command',
  'analyze_reference_configs',
  'list_snapshots',
  'diff_with_snapshot',
  'list_lab_templates',
  'plan_experiment',
  'read_attachment'
]

/** 从主代理工具表中筛出子代理可用的工具（保持原顺序；绝不包含委派自身与写工具） */
export function subagentTools<T extends { name: string }>(tools: readonly T[]): T[] {
  const allow = new Set<string>([...SUBAGENT_READONLY_TOOLS, 'tool_search'])
  return tools.filter((t) => allow.has(t.name))
}

/** 截断过长的子代理报告并注明，返回给主代理 */
export function capSubagentReport(text: string): string {
  const t = (text ?? '').trim()
  if (t.length <= SUBAGENT_REPORT_MAX_CHARS) return t
  const omitted = t.length - SUBAGENT_REPORT_MAX_CHARS
  return `${t.slice(0, SUBAGENT_REPORT_MAX_CHARS)}\n…（报告过长，已截断 ${omitted} 字符）`
}

export interface SubagentResult {
  ok: boolean
  report: string
  rounds: number
  toolCalls: number
  error?: string
}

export interface SubagentRequest {
  task: string
  thoroughness?: 'quick' | 'normal'
}
