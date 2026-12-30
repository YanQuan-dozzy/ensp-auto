/**
 * 收尾验证提醒（verification loop，v2.31）—— 纯函数，供运行时与单测共用。
 *
 * 依据（Claude Code / Anthropic 的验证闭环实践）：**自我报告不是验证** ——
 * 模型在刚下发完配置时常会直接宣布"已完成"，而此时并没有任何新鲜的验证证据。
 * 这里的做法很轻：跟踪「本轮成功下发过配置变更」与「之后是否成功验证过」，
 * 在模型准备收尾（不再调用工具）时提醒**一次**，让它先验证或在结论里写明
 * 未验证的项与原因。
 *
 * 为什么只提醒一次：连续拦截会让模型陷入"必须验证到通过"的死循环（例如用户
 * 只要求配置、不想跑 ping）。提醒一次把判断交还给模型，同时把「没验证」这件事
 * 摆到台面上 —— 而不是静默地让一个未经验证的"完成"通过。
 */

/** 会改变设备配置的工具（成功后需要验证结果） */
export const CONFIG_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'apply_config',
  'execute_task',
  'batch_configure',
  'restore_snapshot',
  'reset_saved_configuration',
  'run_lab_template',
  'rollback_task',
  'answer_device_prompt'
])

/** 能提供验证证据的工具（任一成功即视为已尝试验证） */
export const VERIFY_TOOLS: ReadonlySet<string> = new Set([
  'verify_ping',
  'verify_connectivity',
  'verify_dhcp',
  'verify_route',
  'verify_arp',
  'verify_nat',
  'verify_eth_trunk',
  'verify_expectation',
  'check_experiment'
])

export interface VerifyTracker {
  /** 已成功下发、尚无成功验证覆盖的变更工具（按首次出现顺序去重） */
  pending: string[]
  /** 本轮任务是否已经提醒过（一次为限） */
  nudged: boolean
}

export function emptyVerifyTracker(): VerifyTracker {
  return { pending: [], nudged: false }
}

/**
 * 记录一次工具执行结果（只认成功的结果 —— 失败的操作不构成"需要验证的变更"，
 * 失败的验证也不构成"已验证"）。
 */
export function observeVerifyOutcome(
  tracker: VerifyTracker,
  toolName: string,
  ok: boolean
): VerifyTracker {
  if (!ok) return tracker
  if (CONFIG_WRITE_TOOLS.has(toolName)) {
    if (tracker.pending.includes(toolName)) return tracker
    return { ...tracker, pending: [...tracker.pending, toolName] }
  }
  if (VERIFY_TOOLS.has(toolName)) {
    if (tracker.pending.length === 0) return tracker
    return { ...tracker, pending: [] }
  }
  return tracker
}

/** 是否应在这次收尾前提醒：非计划模式、还有下一轮可用、未提醒过、且存在未验证变更 */
export function shouldNudgeVerify(
  tracker: VerifyTracker,
  opts: { planMode: boolean; hasNextRound: boolean }
): boolean {
  return !opts.planMode && opts.hasNextRound && !tracker.nudged && tracker.pending.length > 0
}

export function markVerifyNudged(tracker: VerifyTracker): VerifyTracker {
  return { ...tracker, nudged: true }
}

/** 注入给模型的一次性提醒（追加为 user 消息，并同步向界面播报） */
export function buildVerifyNudgeMessage(pending: readonly string[]): string {
  const names = pending.length > 0 ? pending.join('、') : '配置变更'
  return (
    `系统检查：你刚成功执行了配置变更（${names}），但之后没有成功的验证结果。\n` +
    '收尾前请先用验证工具确认结果（verify_ping / verify_connectivity / verify_route / verify_dhcp / ' +
    'verify_expectation / check_experiment 等；若当前工具列表里没有，先用 tool_search 搜索加载），' +
    '并在结论里写出验证结论与依据。\n' +
    '如果当前条件确实无法验证（例如用户只要配置不要求验证、目标设备不支持该项检查），' +
    '请在结论里明确写出未验证的项及原因，再结束任务。'
  )
}
