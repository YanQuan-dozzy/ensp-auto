/**
 * 命令回显缓冲。未超限时连续写入，超限后固定保留前半段，后半段循环覆盖。
 * 提示符识别只读末尾窗口，直到结算才把头尾拼成一份响应。
 */
export class CommandBuffer {
  private bytes = Buffer.alloc(0)
  private readonly limit: number
  private readonly head: number
  private readonly tail: number
  length = 0

  constructor(maxBytes: number) {
    this.limit = Math.max(2, Math.floor(maxBytes))
    this.head = Math.floor(this.limit / 2)
    this.tail = this.limit - this.head
  }

  get truncated(): boolean {
    return this.length > this.limit
  }

  reset(): void {
    this.length = 0
  }

  append(chunk: Buffer): void {
    const end = this.length + chunk.length
    const size = Math.min(this.limit, end)
    if (size > this.bytes.length) {
      const next = Buffer.allocUnsafe(Math.min(this.limit, Math.max(4096, this.bytes.length * 2, size)))
      this.bytes.copy(next, 0, 0, this.length)
      this.bytes = next
    }
    if (end <= this.limit) {
      chunk.copy(this.bytes, this.length)
    } else {
      if (this.length < this.head) chunk.copy(this.bytes, this.length, 0, this.head - this.length)
      // 单个大分片也可能跨越整个环，只拷贝最终需要保留的字节。
      const start = Math.max(this.length, end - this.tail)
      const offset = this.head + (start - this.head) % this.tail
      const copied = chunk.copy(this.bytes, offset, start - this.length)
      if (start + copied < end) chunk.copy(this.bytes, this.head, start + copied - this.length)
    }
    this.length = end
  }

  recent(n: number): Buffer {
    if (!this.truncated) return this.bytes.subarray(Math.max(0, this.length - n), this.length)
    const count = Math.min(n, this.tail)
    const offset = this.head + (this.length - count - this.head) % this.tail
    if (offset + count <= this.limit) return this.bytes.subarray(offset, offset + count)
    return Buffer.concat([
      this.bytes.subarray(offset),
      this.bytes.subarray(this.head, this.head + count - (this.limit - offset))
    ], count)
  }

  snapshot(): Buffer {
    if (!this.truncated) return this.bytes.subarray(0, this.length)
    return Buffer.concat([this.bytes.subarray(0, this.head), this.recent(this.tail)], this.limit)
  }
}
