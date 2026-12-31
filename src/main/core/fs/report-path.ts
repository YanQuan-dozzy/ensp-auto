import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 时间便于按生成顺序查找，同毫秒的并发导出也要保留各自的结果。 */
export function reportPath(dir: string, prefix: string, ext: 'md' | 'json'): string {
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return path.join(dir, `${prefix}-${stamp}-${randomUUID().slice(0, 8)}.${ext}`)
}
