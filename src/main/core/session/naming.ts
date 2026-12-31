/**
 * 设备别名命名：以真实 sysname（提示符 host）为准，生成不冲突的别名。
 *
 * 默认名（如 `Huawei`）或与已有别名重复时追加端口后缀（如 `Huawei-2001`），
 * 避免两台默认 `Huawei` 设备同名无法区分。
 */
const DEFAULT_SYSNAMES = new Set(['huawei', 'h3c', 'cisco', 'router', 'switch'])

export function sysnameAlias(
  sysname: string | undefined,
  port: number,
  taken: ReadonlySet<string> = new Set()
): string {
  const clean = (sysname ?? '').trim()
  if (!clean) return `Device-${port}`
  const conflict =
    DEFAULT_SYSNAMES.has(clean.toLowerCase()) ||
    [...taken].some((t) => t.toLowerCase() === clean.toLowerCase())
  return conflict ? `${clean}-${port}` : clean
}
