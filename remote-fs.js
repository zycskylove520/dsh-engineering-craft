/**
 * remote-fs.js —— 远程工程后端：标签解析 + 远程 I/O 抽象 + 多种驱动。
 *
 * 设计目标（2026-12-05）：
 *   工程记忆/门状态不应绑死某台本机或某个第三方插件。projectRoot 支持
 *   `@别名:/posix/path` 标签，四个工具（ec_stage / ec_memory / ec_artifact /
 *   ec_gate_metrics）的读写一律经本模块路由：本机标签走 node:fs（原行为），
 *   远程标签走 RemoteFs 驱动。
 *
 * 远程命令一律走 **DSH 原生 ctx.subprocess 服务**（不依赖任何第三方插件）：
 *   - ssh 驱动：subprocess 起 ssh 进程，别名取自 OpenSSH config；
 *   - adb 驱动：subprocess 起 adb -s <serial> shell（安卓设备等）。
 *   这样插件在任何端（Desktop / Web / 不同平台）的 DSH 里都能用——只要该端
 *   装了 DSH 自带的 subprocess provider（base bundle 默认挂载），不挑第三方插件。
 *
 * 安全：远端路径必须 POSIX 绝对、禁止 .. 越出根；所有交给远端 shell 的路径
 *       一律 shellQuote 单引号转义；argv 不经本机 shell 解释（subprocess 语义）。
 */
import { posix } from 'node:path'

/** 支持的远程 scheme（驱动名）。 */
export const REMOTE_SCHEMES = Object.freeze(['ssh', 'adb'])

/** 远程根标签：@别名:/绝对路径 或 @adb:序列号:/绝对路径。 */
const REMOTE_RE = /^@([^:]*):(.*)$/

/**
 * POSIX 路径规范化：折叠 // / ./ /../ ，结果必须是绝对路径且不越出根。
 * @param {string} input 路径
 * @returns {string} 规范化后的 POSIX 绝对路径
 */
export function normalizeRemotePath(input) {
  const raw = String(input ?? '').trim()
  if (!raw.startsWith('/')) throw new Error('远程路径必须是 POSIX 绝对路径')
  // posix.normalize 会把 /a/../../b 折叠成 /b（丢弃越出根的部分），
  // 与原路径对比：若规范化后仍是绝对路径且没有残留越界，直接采用。
  const norm = posix.normalize(raw)
  if (!norm.startsWith('/')) throw new Error('远程路径越界（outside root）')
  return norm
}

/**
 * 远端 shell 参数转义：单引号包裹，内含单引号用 '\'' 拆分。
 * 这些 quote 是给**远端** shell 看的（命令作为单参数经 ssh/adb 传给远端），
 * 与本机是 Windows 还是 POSIX 无关——本机命令用 execFile 参数数组直传，不经 cmd。
 * @param {string} value 原始参数
 * @returns {string} 转义后的参数
 */
export function shellQuote(value) {
  const s = String(value ?? '')
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/**
 * 解析 projectRoot 标签。
 * @param {string} input 标签
 * @returns {{driver:string,target:string,remotePath:string,raw:string}|null} 远程标签；本机返回 null
 */
export function parseRemoteRoot(input) {
  if (typeof input !== 'string') return null
  const m = REMOTE_RE.exec(input.trim())
  if (!m) return null
  let alias = m[1].trim()
  let rawPath = m[2].trim()
  let driver = 'ssh'
  // @adb:serial:/path —— 第一段 alias 是 "adb"，第二段是 serial:/path。
  if (alias === 'adb') {
    driver = 'adb'
    const second = /^([^:]+):(.+)$/.exec(rawPath)
    if (!second) throw new Error('adb 远程标签缺序列号（alias）')
    alias = second[1].trim()
    rawPath = second[2].trim()
  }
  if (!alias) throw new Error('远程标签缺别名（alias）')
  if (!rawPath.startsWith('/')) throw new Error('远程标签路径必须是 POSIX 绝对路径（absolute）')
  // 先校验 .. 越界：把标签按 / 分段手算栈深度，低于 0 即越出根。
  let depth = 0
  for (const seg of rawPath.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      depth -= 1
      if (depth < 0) throw new Error('远程标签路径越界（outside root）')
    } else depth += 1
  }
  const remotePath = normalizeRemotePath(rawPath)
  return { driver, target: alias, remotePath, raw: input.trim() }
}

/** 是否远程标签。 */
export function isRemoteRoot(input) {
  return parseRemoteRoot(input) !== null
}

/**
 * 拼装 ssh 命令：ssh <alias> <parts...>，除首个命令片段外每段自动 shellQuote。
 * @param {string} alias ssh 别名
 * @param {...string} parts 远端命令片段（首段为命令名，其余为参数）
 * @returns {string} 本机命令行
 */
export function buildSshCommand(alias, ...parts) {
  const [cmd, ...args] = parts
  const remote = [cmd, ...args.map(shellQuote)].join(' ')
  return `ssh ${shellQuote(alias)} ${remote}`
}

/**
 * 拼装 adb 命令：adb -s <serial> shell <parts...>。
 * @param {string} serial 设备序列号
 * @param {...string} parts 远端命令片段
 * @returns {string} 本机命令行
 */
export function buildAdbCommand(serial, ...parts) {
  const [cmd, ...args] = parts
  const remote = [cmd, ...args.map(shellQuote)].join(' ')
  return `adb -s ${shellQuote(serial)} shell ${remote}`
}

/* -------------------------------------------------------------------------- */
/* RemoteFs：远程 I/O 抽象                                                     */
/* -------------------------------------------------------------------------- */

/**
 * 抽象远程后端。每个驱动实现 exec/readFile/writeFile/listDir/stat/mkdir。
 * 全部方法异步；路径均为 POSIX 绝对路径。
 */
export class RemoteFs {
  /**
   * @param {{driver:string,target:string,remotePath:string}} parsed parseRemoteRoot 的结果
   * @param {{subprocess?:object, timeoutMs?:number}} [opts] 运行环境；subprocess 为 DSH 原生 ctx.subprocess 服务
   */
  constructor(parsed, opts = {}) {
    this.parsed = parsed
    this.subprocess = opts.subprocess
    this.timeoutMs = opts.timeoutMs ?? 60000
    this.driver = parsed.driver
    this.target = parsed.target
  }

  /**
   * 执行远端命令——一律经 DSH 原生 ctx.subprocess 服务。
   * argv 不经本机 shell 解释（subprocess 契约），别名/路径作为独立参数传入。
   * 远端命令作为单个参数交给 ssh/adb，由**远端** shell 解析，故 POSIX 单引号有效。
   * @param {string} remoteCommand 远端 shell 命令
   * @returns {Promise<{stdout:string,stderr:string,success:boolean}>}
   */
  async exec(remoteCommand) {
    if (!this.subprocess || typeof this.subprocess.spawn !== 'function') {
      throw new Error('远程后端需要 DSH 原生 subprocess 服务；请在支持该服务的 DSH 端运行本插件')
    }
    const tool = this.driver === 'adb' ? 'adb' : 'ssh'
    const exe = await this.subprocess.resolveExecutable(tool)
    const args = this.driver === 'adb'
      ? ['-s', this.target, 'shell', remoteCommand]
      : [this.target, remoteCommand]
    const handle = this.subprocess.spawn({
      argv: [exe, ...args],
      cwd: process.cwd(),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 16 * 1024 * 1024 },
        stderr: { maxBytes: 16 * 1024 * 1024 },
      },
      graceMs: 2000,
    })
    const { exitCode } = await handle.done
    // DSH 契约：readFrom(0) 返回 { text, nextOffset, lossy, spillPath? }，正文在 .text。
    // 直接 String(...) 会得到 "[object Object]"（实测远程目录判断全错）。
    // 同时兼容裸字符串（测试里的 mock）。
    const read = (r) => {
      if (!r) return ''
      const v = r.readFrom(0)
      if (v && typeof v === 'object' && 'text' in v) return String(v.text ?? '')
      return String(v ?? '')
    }
    const stdout = read(handle.collected?.stdout)
    const stderr = read(handle.collected?.stderr)
    return { stdout, stderr, success: exitCode === 0 }
  }

  /** 确保远端目录存在。 */
  async mkdir(dir) {
    const p = normalizeRemotePath(dir)
    return this.exec(`mkdir -p -- ${shellQuote(p)}`)
  }

  /** 列远端目录（返回文件名数组）。 */
  async listDir(dir) {
    const p = normalizeRemotePath(dir)
    const r = await this.exec(`find ${shellQuote(p)} -mindepth 1 -maxdepth 1 -printf '%f\\n' 2>/dev/null`)
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
  }

  /** 读远端文件文本。 */
  async readFile(file) {
    const p = normalizeRemotePath(file)
    const r = await this.exec(`cat -- ${shellQuote(p)}`)
    if (!r.success) throw new Error(`读远端文件失败：${p}（${r.stderr}）`)
    return r.stdout
  }

  /** 写远端文件（经 stdin 传内容，避免内容里的引号破坏命令）。 */
  async writeFile(file, content) {
    const p = normalizeRemotePath(file)
    await this.mkdir(posix.dirname(p))
    // 用 base64 传输：内容任意字节都安全。
    const b64 = Buffer.from(String(content ?? ''), 'utf8').toString('base64')
    const remoteCmd = `printf '%s' ${shellQuote(b64)} | base64 -d > ${shellQuote(p)}`
    const r = await this.exec(remoteCmd)
    if (!r.success) throw new Error(`写远端文件失败：${p}（${r.stderr}）`)
    return p
  }

  /** 远端路径是否存在。 */
  async exists(file) {
    const p = normalizeRemotePath(file)
    const r = await this.exec(`test -e ${shellQuote(p)} && echo yes || echo no`)
    return r.stdout.trim() === 'yes'
  }

  /** 远端是否为目录。 */
  async isDirectory(file) {
    const p = normalizeRemotePath(file)
    const r = await this.exec(`test -d ${shellQuote(p)} && echo yes || echo no`)
    return r.stdout.trim() === 'yes'
  }

  /** 远端删除。 */
  async rm(file, force = true) {
    const p = normalizeRemotePath(file)
    return this.exec(`rm ${force ? '-f' : ''} -- ${shellQuote(p)}`)
  }

  /** 远端重命名（原子替换用）。 */
  async rename(from, to) {
    return this.exec(`mv -- ${shellQuote(normalizeRemotePath(from))} ${shellQuote(normalizeRemotePath(to))}`)
  }
}
