/** xterm.write 异步解析，重画和清屏要等在途写入完成，否则旧输出会覆盖新画面。 */
interface TerminalSink {
  write(text: string, done: () => void): void
  reset(): void
}

/** 只向 xterm 提交一个在途批次。超过等待上限时从主进程的原始字节快照恢复。 */
export function createTerminalWriter(term: TerminalSink, recover: () => void, maxPending = 512 * 1024) {
  let waiting = ''
  let busy = false
  let reset = false
  let overflow = false
  let disposed = false

  function drain(): void {
    if (disposed || busy) return
    if (overflow) {
      overflow = false
      recover()
      return
    }
    if (reset) {
      reset = false
      term.reset()
    }
    if (!waiting) return
    const batch = waiting
    waiting = ''
    busy = true
    term.write(batch, () => {
      busy = false
      drain()
    })
  }

  return {
    write(text: string) {
      if (disposed || overflow) return
      if (waiting.length + text.length > maxPending) {
        waiting = ''
        overflow = true
      } else waiting += text
      drain()
    },
    reset() {
      waiting = ''
      overflow = false
      reset = true
      drain()
    },
    dispose() {
      disposed = true
      waiting = ''
    }
  }
}
