import type { CommandResult } from '@shared/types'
import { matchPromptTail } from '../telnet/prompt'

/** 原文可以带截断提示展示，但不能用来证明配置不存在、做回滚差异或判定验收。 */
export function asEvidence(r: CommandResult): CommandResult {
  if (!r.ok && r.errorCode && r.errorCode !== 'FAILED') return r
  if (r.awaitingConfirm) return { ...r, ok: false, errorCode: 'BUSY', error: '设备正在等待应答，请核对终端提示' }
  if (r.truncated || r.errorCode === 'TRUNCATED') {
    return { ...r, ok: false, errorCode: 'TRUNCATED', error: '回显已截断，无法可靠判定，请缩小查询范围' }
  }
  if (r.decodeIssues) return { ...r, ok: false, errorCode: 'DECODE', error: '回显解码有损，请核对设备编码' }
  if (r.settled === 'quiet' && !r.prompt && !matchPromptTail(r.clean.trimEnd())) {
    return { ...r, ok: false, errorCode: 'UNSETTLED', error: '设备未回到提示符，无法确认回显完整' }
  }
  return r
}

export async function readEvidence(
  session: { exec(command: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<CommandResult> },
  command: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<CommandResult> {
  const result = await session.exec(command, { timeoutMs, ...(signal ? { signal } : {}) })
  return asEvidence(result)
}
