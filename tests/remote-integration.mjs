/**
 * remote-integration.mjs —— 远程工程后端端到端（走 DSH 原生 subprocess 契约，无第三方插件）。
 * 手工运行脚本（依赖真实 ssh 别名，不进全量单测）。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ecMemoryTool, ecStageTool } from '../tools.js'
import { configureBackend } from '../fs-backend.js'
import { parseRemoteRoot, RemoteFs } from '../remote-fs.js'

const execFileAsync = promisify(execFile)
const ROOT = '@T4服务器:/yitu/zyc/EasyAI/EasyRockchip'

/** 遵循 DSH ctx.subprocess 契约的 mock（child_process 实现相同接口）。 */
function mockSubprocess() {
  return {
    async resolveExecutable(name) { return name },
    spawn({ argv, graceMs }) {
      const [exe, ...args] = argv
      const collected = { stdout: '', stderr: '' }
      const done = execFileAsync(exe, args, { timeout: graceMs ?? 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true })
        .then(({ stdout, stderr }) => { collected.stdout = stdout; collected.stderr = stderr; return { exitCode: 0 } })
        .catch((e) => { collected.stdout = e.stdout ?? ''; collected.stderr = e.stderr ?? String(e.message); return { exitCode: 1 } })
      return {
        done,
        // DSH 契约：readFrom(0) 返回 { text, nextOffset, lossy }
        collected: {
          stdout: { readFrom: () => ({ text: collected.stdout, nextOffset: collected.stdout.length, lossy: false }) },
          stderr: { readFrom: () => ({ text: collected.stderr, nextOffset: collected.stderr.length, lossy: false }) },
        },
      }
    },
  }
}

const call = (tool, args) => tool.execute(args, { signal: { aborted: false } })
configureBackend({ subprocess: mockSubprocess() })

console.log('=== query（远程读 INDEX）===')
let r = await call(ecMemoryTool, { action: 'query', projectRoot: ROOT, layer: 'index' })
console.log('ok:', r.ok, '| status:', r.status, '| path:', r.path, '| head:', (r.excerpt || '').split('\n')[0])

console.log('=== write（远程写入 tmp）===')
r = await call(ecMemoryTool, { action: 'write', projectRoot: ROOT, layer: 'tmp', file: 'e2e-subprocess', content: '# e2e\nvia DSH subprocess contract\n' })
console.log('ok:', r.ok, '| status:', r.status, '| fallback:', r.fallback, '| error:', r.error?.message)

console.log('=== ec_stage query（远程状态）===')
r = await call(ecStageTool, { mode: 'query', projectRoot: ROOT })
console.log('ok:', r.ok, '| stage:', r.stage, '| gates:', JSON.stringify(r.gates))

console.log('=== 清理 ===')
const parsed = parseRemoteRoot(ROOT)
const rf = new RemoteFs(parsed, { subprocess: mockSubprocess() })
await rf.rm(parsed.remotePath + '/.project_memory_engineer/tmp/e2e-subprocess.md')
console.log('cleanup ok')
