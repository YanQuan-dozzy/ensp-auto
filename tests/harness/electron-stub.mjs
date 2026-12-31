export const handlers = new Map()
export const ipcMain = { handle: (name, cb) => handlers.set(name, cb) }
// 测试不启动 Electron，也不应触碰桌面、用户目录或密钥。
export const app = undefined
export const safeStorage = undefined
export const Notification = undefined
export const dialog = undefined
export const shell = undefined
