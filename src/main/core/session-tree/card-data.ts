/** 工具回放卡片和报告共用同一份历史数据，字数以序列化后的长度为准。 */
export const CARD_META_MAX_CHARS = 4000

/** 保留总计，按完整条目缩减明细。超长原因或大量转义字符不会使整个卡片丢失。 */
export function fitCardRows<T, R>(rows: T[], project: (rows: T[]) => R): R {
  let size = JSON.stringify(project([])).length
  const kept: T[] = []
  for (const row of rows) {
    const extra = JSON.stringify(row).length + (kept.length ? 1 : 0)
    if (size + extra > CARD_META_MAX_CHARS) break
    size += extra
    kept.push(row)
  }
  return project(kept)
}
