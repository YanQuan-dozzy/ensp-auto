import fs from 'node:fs'
import { decode, detectEncoding } from '../telnet/encoding'
import type { Encoding } from '@shared/types'

/**
 * 文本附件按行分页。首次读时扫描换行，缓存稀疏索引和编码。
 * 后续只读覆盖请求行的块，文档格式的行数组也使用同一套输出限制。
 */

/**
 * 一次「行窗口」的结果（不含编码）。`readLineWindow`（文本流）与 `windowLineArray`
 * （已抽取的文档行）共用同一套口径，避免两条读取路径分叉。
 */
export interface WindowSlice {
  text: string
  totalLines: number
  from: number
  /** 实际返回的下一行起点（区间 [from, to)），等于 nextOffset */
  to: number
  truncated: boolean
  /** 下一页起点（0-based）；未读完时用它续读 */
  nextOffset: number
  /** 是否已到文件末尾 */
  atEnd: boolean
  /** 是否因**输出字节上限**提前停止收行（后续行仍在，用 nextOffset 续读） */
  truncatedByBytes: boolean
}

export interface LineWindow extends WindowSlice {
  encoding: Encoding
}

const BLOCK_BYTES = 64 * 1024
const LINE_INDEX_CACHE_MAX = 4

interface LineIndex {
  key: string
  encoding: Encoding
  totalLines: number
  /** 每隔至少 64 KiB 记录一次行首，密集空行也只占 O(文件字节数 / 64 KiB) 个条目。 */
  blocks: { line: number; byte: number }[]
}

const lineIndexCache = new Map<string, LineIndex>()

/** D3：测试/诊断用 —— 清空行索引缓存 */
export function clearLineIndexCache(): void {
  lineIndexCache.clear()
}

/** D3：测试/诊断用 —— 命中情况（验证缓存真的生效，不必反复扫盘） */
export function lineIndexCacheSize(): number {
  return lineIndexCache.size
}

/** 同一文件描述符上定位读取，避免路径被替换时把新文件的偏移用在旧文件上。 */
function readAt(fd: number, buf: Buffer, position: number): void {
  let done = 0
  while (done < buf.length) {
    const n = fs.readSync(fd, buf, done, buf.length - done, position + done)
    if (!n) throw new Error('读取期间附件发生变化，请重试')
    done += n
  }
}

function lineIndexOf(file: string, fd: number, st: fs.Stats): LineIndex | { error: string } {
  const { size, mtimeMs, ctimeMs, dev, ino } = st
  const key = `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`
  const hit = lineIndexCache.get(file)
  lineIndexCache.delete(file)
  if (hit?.key === key) {
    lineIndexCache.set(file, hit)
    return hit
  }

  const blocks = [{ line: 0, byte: 0 }]
  const buffer = Buffer.allocUnsafe(Math.min(BLOCK_BYTES, size))
  let totalLines = size ? 1 : 0
  let encoding: Encoding = 'utf8'
  let nextBlock = BLOCK_BYTES
  for (let pos = 0; pos < size; pos += BLOCK_BYTES) {
    const buf = buffer.subarray(0, Math.min(BLOCK_BYTES, size - pos))
    readAt(fd, buf, pos)
    if (pos === 0) {
      if (buf.includes(0)) return { error: '二进制文件，无法按文本读取' }
      encoding = detectEncoding(buf)
    }
    // UTF-8 和 GBK 的续接字节都不会是 LF。末尾的 LF 不额外产生空行。
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] !== 0x0a) continue
      const byte = pos + i + 1
      if (byte === size) break
      if (byte >= nextBlock) {
        blocks.push({ line: totalLines, byte })
        nextBlock = byte + BLOCK_BYTES
      }
      totalLines++
    }
  }

  const built = { key, blocks, totalLines, encoding }
  lineIndexCache.set(file, built)
  while (lineIndexCache.size > LINE_INDEX_CACHE_MAX) {
    const oldest = lineIndexCache.keys().next().value
    if (oldest === undefined) break
    lineIndexCache.delete(oldest)
  }
  return built
}

/**
 * 单行最多返回的字符数（v2.13，参照 deepseek-harness 的 readMaxLineLength）。
 *
 * 为什么要它：压缩过的 JSON、单行日志、base64 片段动辄几十万字符，一行就能把
 * 上下文与 IPC 一并撑爆。超长行截断后仍保留行号位置信息（行计数不受影响）。
 */
export const READ_MAX_LINE_CHARS = 2000

/**
 * 一次返回所选行的 UTF-8 总字节上限（v2.13）。
 *
 * 为什么取 10 KB 而不是参考实现的 50 KB：工具结果 `JSON.stringify` 后会经
 * `truncateToolResult` 按 `compaction.toolResultMaxChars`（默认 12000 字符，
 * 见 shared/runtime-policy.ts）做「保头 60% + 保尾 40%」拼接。若源头上限更大，
 * 正文必被传输层腰斩成两头拼接；10 KB 能让**整页正文 + 元数据完整落到模型手里**。
 * 用户在设置里调大 toolResultMaxChars 后可同步调大此常量。
 */
export const READ_MAX_OUTPUT_BYTES = 10 * 1024

/** limit 默认值与上限（工具 schema 描述与本文件共用同一份口径） */
export const READ_LIMIT_DEFAULT = 400
export const READ_LIMIT_MAX = 4000

/** 窗口裁剪可注入的阈值（单测用小阈值造边界，缺省走上面的常量） */
export interface LineWindowOptions {
  maxLineChars?: number
  maxBytes?: number
}

/**
 * 请求的 offset 是否已越界（0-based 语义，刻意不改）。
 * 文件 N 行时有效起点 0..N-1；空文件（0 行）只有 offset=0 合法。
 */
export function isOffsetOutOfRange(from: number, totalLines: number): boolean {
  return totalLines === 0 ? from > 0 : from >= totalLines
}

/** 单行超长时的截断后缀（让模型知道这行不是原文，别照抄） */
function truncateLine(line: string, maxLineChars: number): string {
  if (line.length <= maxLineChars) return line
  // 切点若落在 UTF-16 代理对中间，向前退一位。
  const end = /[\uD800-\uDBFF]/.test(line.charAt(maxLineChars - 1)) ? maxLineChars - 1 : maxLineChars
  return `${line.slice(0, end)}…（本行超长，已截断至 ${maxLineChars} 字符）`
}

interface WindowAcc {
  lines: string[]
  outputBytes: number
  truncatedByBytes: boolean
}

function createWindow(): WindowAcc {
  return { lines: [], outputBytes: 0, truncatedByBytes: false }
}

/** 首行必收，避免 maxBytes 太小时分页永远停在同一行。 */
function consumeLine(
  acc: WindowAcc,
  rawLine: string,
  maxLineChars: number,
  maxBytes: number
): void {
  const text = truncateLine(stripCr(rawLine), maxLineChars)
  // 行间分隔符也计入体积（join('\n') 的换行）
  const bytes = Buffer.byteLength(text, 'utf8') + (acc.lines.length > 0 ? 1 : 0)
  if (acc.lines.length > 0 && acc.outputBytes + bytes > maxBytes) {
    acc.truncatedByBytes = true
    return
  }
  acc.outputBytes += bytes
  acc.lines.push(text)
}

function finishWindow(acc: WindowAcc, from: number, totalLines: number): WindowSlice {
  const to = from + acc.lines.length
  return {
    text: acc.lines.join('\n'),
    totalLines,
    from,
    to,
    truncated: to < totalLines,
    nextOffset: to,
    atEnd: to >= totalLines,
    truncatedByBytes: acc.truncatedByBytes
  }
}

export function readLineWindow(
  file: string,
  from: number,
  take: number,
  opts?: LineWindowOptions
): LineWindow | { error: string } {
  const maxLineChars = opts?.maxLineChars ?? READ_MAX_LINE_CHARS
  const maxBytes = opts?.maxBytes ?? READ_MAX_OUTPUT_BYTES
  const fd = fs.openSync(file, 'r')
  try {
    const st = fs.fstatSync(fd)
    const index = lineIndexOf(file, fd, st)
    if ('error' in index) return index
    const { totalLines, blocks, encoding } = index
    const acc = createWindow()
    const stop = Math.min(totalLines, from + take)
    const decoder = new TextDecoder(encoding === 'gbk' ? 'gbk' : 'utf-8', { ignoreBOM: true })
    // 块内所有行的起点都在前 64 KiB。最后一行可以超长，只需再取足够判定截断的前缀。
    const prefix = (maxLineChars + 2) * 4 + 3
    const first = blocks.findLastIndex((b) => b.line <= from)
    for (let i = first; i >= 0 && from < stop && !acc.truncatedByBytes; i++) {
      const block = blocks[i]
      if (!block || block.line >= stop) break
      const endByte = blocks[i + 1]?.byte ?? st.size
      const endLine = Math.min(stop, blocks[i + 1]?.line ?? totalLines)
      const buf = Buffer.allocUnsafe(Math.min(endByte - block.byte, BLOCK_BYTES + prefix))
      readAt(fd, buf, block.byte)
      let start = 0
      for (let line = block.line; line < endLine && !acc.truncatedByBytes; line++) {
        const nl = buf.indexOf(0x0a, start)
        if (line >= from) {
          const end = Math.min(nl < 0 ? buf.length : nl, start + prefix)
          const raw = decoder.decode(buf.subarray(start, end))
          consumeLine(acc, line === 0 ? raw.replace(/^\uFEFF/, '') : raw, maxLineChars, maxBytes)
        }
        if (nl < 0) break
        start = nl + 1
      }
    }
    return { ...finishWindow(acc, from, totalLines), encoding }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 已抽取的**文档行数组**（PDF / Office / RTF）走同一套窗口裁剪。
 *
 * 为什么需要：文档分支原先直接 `slice(from, to)`，完全绕过单行/字节上限 ——
 * 一份表格里有个超长单元格就能把结果撑爆。这里复用 `consumeLine` 保证两条
 * 读取路径（文本流 / 文档抽取）口径一致。
 */
export function windowLineArray(
  lines: readonly string[],
  from: number,
  take: number,
  opts?: LineWindowOptions
): WindowSlice {
  const maxLineChars = opts?.maxLineChars ?? READ_MAX_LINE_CHARS
  const maxBytes = opts?.maxBytes ?? READ_MAX_OUTPUT_BYTES
  const acc = createWindow()
  const stop = Math.min(lines.length, from + take)
  for (let i = from; i < stop && !acc.truncatedByBytes; i++) {
    consumeLine(acc, lines[i]!, maxLineChars, maxBytes)
  }
  return finishWindow(acc, from, lines.length)
}

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/** 供预览复用：只解码头部若干字节 */
export function decodeHead(head: Buffer): { text: string; encoding: Encoding } {
  const encoding = detectEncoding(head)
  return { text: decode(head, encoding).text, encoding }
}
