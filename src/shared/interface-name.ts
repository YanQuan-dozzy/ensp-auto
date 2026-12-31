/** 统一 VRP 端口的长短写法，保留完整槽位、端口号和子接口号。仅用于比较。 */
export function interfaceKey(name: string): string {
  return name.trim().replace(/\s+/g, '').toUpperCase()
    .replace(/^(?:10GE|XGIGABITETHERNET)(?=\d)/, 'XGE')
    .replace(/^GIGABITETHERNET(?=\d)/, 'GE')
    .replace(/^ETHERNET(?=\d)/, 'ETH')
}
