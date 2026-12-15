/**
 * tests/remote-fs.test.js —— 远程工程后端：标签解析与安全校验的回归测试。
 *
 * 覆盖：
 *   - @别名:/posix/path 标签解析（ssh / adb 两种驱动）
 *   - 本机路径标签不变（兼容旧行为）
 *   - 非法标签 / .. 穿越 / 非 POSIX 绝对路径 拒绝
 *   - ssh 命令与 adb 命令的安全拼装（参数转义，不注入 shell）
 *
 * 本测试只覆盖纯函数与命令拼装，**不连真实服务器**——真实远程集成由
 * T4 服务器上的端到端验证承担。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import {
  parseRemoteRoot,
  isRemoteRoot,
  buildSshCommand,
  buildAdbCommand,
  shellQuote,
  normalizeRemotePath,
  REMOTE_SCHEMES,
} from '../remote-fs.js'
import { suspiciousLocalRootWarning } from '../fs-backend.js'

describe('remote-fs 标签解析', () => {
  test('@别名:/posix/path 解析为 ssh 驱动', () => {
    const r = parseRemoteRoot('@T4服务器:/yitu/zyc/EasyAI/EasyRockchip')
    assert.deepEqual(r, {
      driver: 'ssh',
      target: 'T4服务器',
      remotePath: '/yitu/zyc/EasyAI/EasyRockchip',
      raw: '@T4服务器:/yitu/zyc/EasyAI/EasyRockchip',
    })
  })

  test('@adb:serial:/path 解析为 adb 驱动', () => {
    const r = parseRemoteRoot('@adb:RK3588盒子:/data/project')
    assert.equal(r.driver, 'adb')
    assert.equal(r.target, 'RK3588盒子')
    assert.equal(r.remotePath, '/data/project')
  })

  test('本机 POSIX 路径与 Windows 盘符不受影响', () => {
    assert.equal(isRemoteRoot('/yitu/zyc/EasyAI/EasyRockchip'), false)
    assert.equal(isRemoteRoot('C:\\work\\project'), false)
    assert.equal(parseRemoteRoot('/yitu/zyc'), null)
    assert.equal(parseRemoteRoot('C:\\work\\project'), null)
  })

  test('识别支持的 scheme 列表', () => {
    assert.ok(REMOTE_SCHEMES.includes('ssh'))
    assert.ok(REMOTE_SCHEMES.includes('adb'))
  })
})

describe('remote-fs 路径安全', () => {
  test('normalizeRemotePath 折叠 . 与重复 /，保持 POSIX 绝对', () => {
    assert.equal(normalizeRemotePath('/yitu//zyc/./EasyAI'), '/yitu/zyc/EasyAI')
    assert.equal(normalizeRemotePath('/yitu/zyc/../EasyAI'), '/yitu/EasyAI')
  })

  test('拒绝 .. 越出根的标签', () => {
    assert.throws(() => parseRemoteRoot('@T4服务器:/yitu/../../etc'), /越界|outside/i)
  })

  test('拒绝非 POSIX 绝对路径的远程标签', () => {
    assert.throws(() => parseRemoteRoot('@T4服务器:relative/path'), /绝对|absolute/i)
    assert.throws(() => parseRemoteRoot('@T4服务器:C:\\work'), /绝对|absolute/i)
  })

  test('拒绝空别名 / 空路径', () => {
    assert.throws(() => parseRemoteRoot('@:/path'), /别名|alias/i)
    assert.throws(() => parseRemoteRoot('@T4服务器:'), /路径|path/i)
  })
})

describe('remote-fs 命令拼装（防 shell 注入）', () => {
  test('shellQuote 用远端 POSIX 单引号包裹（与本机平台无关）', () => {
    assert.equal(shellQuote('/a b/c'), "'/a b/c'")
    assert.equal(shellQuote("/a'b/c"), "'/a'\\''b/c'")
    assert.equal(shellQuote('/safe/path'), "'/safe/path'")
  })

  test('buildSshCommand 用 ssh 别名 + 转义后的远端命令', () => {
    const cmd = buildSshCommand('T4服务器', 'mkdir -p', '/yitu/my project')
    const q = (s) => `'${s}'`
    assert.ok(cmd.startsWith('ssh '))
    assert.ok(cmd.includes(q('T4服务器')))
    assert.ok(cmd.includes(q('/yitu/my project')))
  })

  test('buildAdbCommand 用 adb -s 序列号', () => {
    const cmd = buildAdbCommand('RK3588盒子', 'cat', '/data/a b')
    const q = (s) => `'${s}'`
    assert.ok(cmd.startsWith('adb -s '))
    assert.ok(cmd.includes(q('/data/a b')))
  })
})

describe('suspiciousLocalRootWarning · 裸 POSIX 路径疑似远端检测', () => {
  test('裸 POSIX 绝对路径 + 本机不存在 → 告警给出 @别名: 正确写法', () => {
    const w = suspiciousLocalRootWarning('/yitu/zyc/ai-dataset')
    assert.ok(w, '应告警')
    assert.match(w, /@ssh别名:\/yitu\/zyc\/ai-dataset/, '告警须给出正确标签写法')
    assert.match(w, /本机/, '告警须点明会被当本机路径')
  })

  test('远程标签不告警', () => {
    assert.equal(suspiciousLocalRootWarning('@T4服务器:/yitu/zyc/ai-dataset'), null)
  })

  test('Windows 盘符路径不告警', () => {
    assert.equal(suspiciousLocalRootWarning('C:\\work\\proj'), null)
  })

  test('本机确实存在的 POSIX 路径不告警', () => {
    const w = suspiciousLocalRootWarning(os.tmpdir())
    assert.equal(w, null, `${os.tmpdir()} 本机存在，不该告警`)
  })

  test('相对路径与非字符串不告警', () => {
    assert.equal(suspiciousLocalRootWarning('relative/path'), null)
    assert.equal(suspiciousLocalRootWarning(undefined), null)
  })
})
