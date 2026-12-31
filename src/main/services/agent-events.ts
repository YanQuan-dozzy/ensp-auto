import type { AgentEvent } from '@shared/types'

/** 相邻正文合并为一次 IPC。工具、审批、错误与收尾事件必须先排空正文，保持原始顺序。 */
export function batchAgentEvents(send: (event: AgentEvent) => void) {
  let text = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  function flush(): void {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (!text) return
    const delta = text
    text = ''
    send({ type: 'text', delta })
  }
  function push(event: AgentEvent): void {
    if (event.type !== 'text') {
      flush()
      send(event)
      return
    }
    text += event.delta
    if (text.length >= 16_384) flush()
    else if (text && !timer) timer = setTimeout(flush, 16)
  }
  return { push, flush }
}
