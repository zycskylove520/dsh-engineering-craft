/**
 * fs-backend.js —— 统一文件后端：本地 node:fs 与远程 RemoteFs 的异步门面。
 *
 * 工程插件的四个能力模块（gate-service / memory / artifacts / metrics）一律
 * 经本模块读写文件，不再直接 import node:fs。projectRoot 是本地标签时用
 * node:fs 的 Promise 包装；是 `@别名:/路径` 时按远程驱动走 RemoteFs。
 *
 * 所有方法异步（远程天然异步，本地用 fs/promises 统一），路径均为
 * projectRoot 标签形态（本地是宿主路径，远程是 POSIX 路径）。
 */
import * as fs from 'node:fs/promises'
import { existsSync as fsExistsSync } from 'node:fs'
import { parseRemoteRoot, RemoteFs } from './remote-fs.js'

/** 运行期注入的远程环境（由 index.js apply 设置）：DSH 原生 subprocess 服务。 */
const runtime = { subprocess: null }

/** 注入远程运行环境（插件 apply 时调用）。subprocess 为 DSH 原生 ctx.subprocess。 */
export function configureBackend({ subprocess } = {}) {
  if (subprocess !== undefined) runtime.subprocess = subprocess
}

/**
 * 为 projectRoot 选后端。
 * @param {string} projectRoot 项目根标签
 * @returns {{remote:boolean, root:string, rf:RemoteFs|null}}
 */
export function backendFor(projectRoot) {
  const parsed = parseRemoteRoot(projectRoot)
  if (!parsed) return { remote: false, root: projectRoot, rf: null }
  const rf = new RemoteFs(parsed, { subprocess: runtime.subprocess })
  return { remote: true, root: parsed.remotePath, rf }
}

/**
 * 疑似「工程其实在远程、却传了裸 POSIX 路径」的检测（防静默落错盘）。
 *
 * 背景：远程标签必须写 `@别名:/绝对路径`，裸 `/yitu/...` 按设计是本机路径，
 * 会经 node:fs 落到宿主机盘符（Windows 上是 E:\yitu\...）。AI 常把远端路径
 * 直接当 projectRoot 传，结果记忆没写进服务器却以为写进去了。
 * 这里在「本机 POSIX 绝对路径 + 本机根本不存在该目录」时给出警告——此时
 * 极可能是想连远端却漏了 @别名:。只提示、不阻断：用户也可能真想在本机新建
 * 一个尚不存在的目录。
 *
 * @param {string} projectRoot 项目根标签
 * @returns {string|null} 警告文本；无需警告返回 null
 */
export function suspiciousLocalRootWarning(projectRoot) {
  if (typeof projectRoot !== 'string') return null
  const s = projectRoot.trim()
  // 远程标签、Windows 盘符、非绝对路径都不告警。
  if (parseRemoteRoot(s)) return null
  if (!/^\//.test(s)) return null
  // 本机确实存在这个 POSIX 路径 → 是正常本地工程，不告警。
  try { if (fsExistsSync(s)) return null } catch { /* 判断不了就按不存在处理 */ }
  return `projectRoot "${s}" 是裸 POSIX 绝对路径且本机不存在，当前按【本机路径】处理；`
    + `若工程在远程服务器，请改传 @ssh别名:${s}（或 @adb:序列号:${s}），`
    + `否则工程记忆会静默写到本机而非远程。`
}

/** 远端相对标签 root 的路径 → 绝对路径（POSIX join）。
 *  兼容三种入参：绝对路径、相对路径、以及已经 join 好的远程标签（@别名:/...）。
 *  后者来自 memory.js 里 joinFor(root, MEMORY_DIR_NAME) 的结果——它已是完整标签路径，
 *  直接取其 remotePath，避免拼出 root/@别名:/... 的双重路径。 */
function remoteJoin(root, rel) {
  const p = String(rel ?? '')
  if (p.startsWith('@')) {
    const parsed = parseRemoteRoot(p)
    if (parsed) return parsed.remotePath
  }
  if (p.startsWith('/')) return p
  return root.replace(/\/$/, '') + '/' + p.replace(/^\.\//, '')
}

/**
 * 后端读文件（文本）。
 * @returns {Promise<string>}
 */
export async function backendReadFile(projectRoot, file) {
  const b = backendFor(projectRoot)
  if (b.remote) return b.rf.readFile(remoteJoin(b.root, file))
  return fs.readFile(file, 'utf8')
}

/** 后端写文件（自动建父目录）。远程时 RemoteFs.writeFile 内部已用 POSIX dirname 建目录，
 *  不走宿主 dirnameLocal（@标签在 Windows 上会被 win32 语义切成 tmp\file 这样的畸形路径）。 */
export async function backendWriteFile(projectRoot, file, content) {
  const b = backendFor(projectRoot)
  if (b.remote) return b.rf.writeFile(remoteJoin(b.root, file), content)
  const { mkdir, writeFile } = fs
  const dir = dirnameLocal(file)
  if (dir) await mkdir(dir, { recursive: true })
  return writeFile(file, content, 'utf8')
}

/** 后端追加文件。 */
export async function backendAppendFile(projectRoot, file, text) {
  const b = backendFor(projectRoot)
  if (b.remote) {
    const target = remoteJoin(b.root, file)
    const old = await b.rf.exists(target) ? await b.rf.readFile(target) : ''
    return b.rf.writeFile(target, old + text)
  }
  const { mkdir, appendFile } = fs
  const dir = dirnameLocal(file)
  if (dir) await mkdir(dir, { recursive: true })
  return appendFile(file, text, 'utf8')
}

/** 后端判断存在。 */
export async function backendExists(projectRoot, file) {
  const b = backendFor(projectRoot)
  if (b.remote) return b.rf.exists(remoteJoin(b.root, file))
  try { await fs.access(file); return true } catch { return false }
}

/** 后端判断目录。 */
export async function backendIsDirectory(projectRoot, file) {
  const b = backendFor(projectRoot)
  if (b.remote) return b.rf.isDirectory(remoteJoin(b.root, file))
  try { return (await fs.stat(file)).isDirectory() } catch { return false }
}

/** 后端建目录（递归）。 */
export async function backendMkdir(projectRoot, dir) {
  const b = backendFor(projectRoot)
  if (b.remote) return b.rf.mkdir(remoteJoin(b.root, dir))
  return fs.mkdir(dir, { recursive: true })
}

/** 后端列目录（文件名数组）。 */
export async function backendReadDir(projectRoot, dir) {
  const b = backendFor(projectRoot)
  if (b.remote) return b.rf.listDir(remoteJoin(b.root, dir))
  return fs.readdir(dir, { withFileTypes: true })
}

/** 后端删除文件。 */
export async function backendRm(projectRoot, file) {
  const b = backendFor(projectRoot)
  if (b.remote) return b.rf.rm(remoteJoin(b.root, file))
  return fs.rm(file, { force: true })
}

/** 后端重命名（原子替换）。 */
export async function backendRename(projectRoot, from, to) {
  const b = backendFor(projectRoot)
  if (b.remote) return b.rf.rename(remoteJoin(b.root, from), remoteJoin(b.root, to))
  return fs.rename(from, to)
}

/** 本地 dirname（不引入 path 同步依赖）——用 lastIndexOf 兼容 / 与 \。 */
function dirnameLocal(file) {
  const s = String(file)
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return i > 0 ? s.slice(0, i) : ''
}
