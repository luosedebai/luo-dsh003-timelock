/**
 * 状态存储与完整性校验。
 *
 * 存储位置有意放在工作区与 DSH 配置之外：
 *   %LOCALAPPDATA%\luo-timelock\
 *     state.json         主副本（HMAC 封装）
 *     state.mirror.json  镜像副本（同内容，用于主副本损坏时自愈）
 *     installed.marker   首次装载标记：标记在而状态文件全没了 = 被删除，按损坏处理
 *     journal.jsonl      只追加的状态变更日志（审计用，不参与判定）
 *
 * 完整性：HMAC-SHA256，密钥由机器身份派生（hostname|user|platform）。
 * 这不是密码学意义上的防篡改 —— 能读插件源码的人可以重算 —— 它挡的是
 * 「手改 JSON」这一类操作。真正的强度边界写在 README 的已知限制里。
 */

import { createHash, createHmac } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs'
import { hostname, userInfo, platform, homedir } from 'node:os'
import { join } from 'node:path'
import { STATES, canTransition, rankOf } from './gate.js'

const VERSION = 1

function safeUser() {
  try { return userInfo().username } catch { return 'unknown' }
}

/** 允许用环境变量把状态库搬到别处（仅测试与排障用）。 */
export function storeDir() {
  if (process.env.LUO_TIMELOCK_DIR) return process.env.LUO_TIMELOCK_DIR
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  return join(base, 'luo-timelock')
}

const KEY = createHash('sha256')
  .update(['luo-timelock-v1', hostname(), safeUser(), platform()].join('|'))
  .digest('hex')

function seal(body) {
  return { body, mac: createHmac('sha256', KEY).update(JSON.stringify(body)).digest('hex') }
}

function open(doc) {
  try {
    if (!doc || typeof doc !== 'object' || !doc.body || typeof doc.mac !== 'string') return null
    const want = createHmac('sha256', KEY).update(JSON.stringify(doc.body)).digest('hex')
    return want === doc.mac ? doc.body : null
  } catch { return null }
}

export function blankRecord() {
  return {
    v: VERSION,
    state: STATES.UNCONFIGURED,
    timezone: 'Asia/Shanghai',
    unlockAt: null,
    armedAt: null,
    lockedAt: null,
    unlockedAt: null,
    lastTrustedAt: null,
    generation: 0,
    origin: null,
  }
}

function paths() {
  const dir = storeDir()
  return {
    dir,
    primary: join(dir, 'state.json'),
    mirror: join(dir, 'state.mirror.json'),
    marker: join(dir, 'installed.marker'),
    journal: join(dir, 'journal.jsonl'),
  }
}

export function markInstalled(meta) {
  const p = paths()
  mkdirSync(p.dir, { recursive: true })
  if (!existsSync(p.marker)) {
    writeFileSync(p.marker, JSON.stringify({ at: new Date().toISOString(), ...meta }) + '\n', 'utf8')
  }
}

function readFileRecord(file) {
  try {
    if (!existsSync(file)) return null
    return open(JSON.parse(readFileSync(file, 'utf8')))
  } catch { return null }
}

/** 原子写：先写临时文件再 rename，避免半截 JSON。 */
function writeSealed(file, body) {
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(seal(body), null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
}

export function journal(entry) {
  try {
    const p = paths()
    mkdirSync(p.dir, { recursive: true })
    appendFileSync(p.journal, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8')
  } catch { /* 日志失败不影响判定 */ }
}

export function save(rec) {
  const p = paths()
  mkdirSync(p.dir, { recursive: true })
  const body = { ...rec, v: VERSION }
  writeSealed(p.primary, body)
  writeSealed(p.mirror, body)
  markInstalled({ by: 'save' })
  return body
}

/**
 * 读取权威状态。
 * @returns {{ rec: object|null, corrupt: boolean, repaired: boolean, reason: string }}
 */
export function load() {
  const p = paths()
  const a = readFileRecord(p.primary)
  const b = readFileRecord(p.mirror)
  const hasMarker = existsSync(p.marker)

  if (a && b) {
    if (JSON.stringify(a) === JSON.stringify(b)) return { rec: a, corrupt: false, repaired: false, reason: 'ok' }
    // 两份不一致：取「更锁定」的那份，宁可多锁。
    const pick = rankOf(b.state) >= rankOf(a.state) ? b : a
    save(pick)
    journal({ action: 'reconcile', from: [a.state, b.state], to: pick.state })
    return { rec: pick, corrupt: false, repaired: true, reason: 'mirror-disagreement' }
  }
  if (a || b) {
    const one = a || b
    save(one)
    return { rec: one, corrupt: false, repaired: true, reason: 'one-copy-missing' }
  }
  if (hasMarker) {
    // 曾经装载过，但两份状态都没了 —— 视为删除/损坏，fail-closed。
    return { rec: null, corrupt: true, repaired: false, reason: 'state-files-deleted' }
  }
  return { rec: null, corrupt: false, repaired: false, reason: 'fresh' }
}

/** 读取，必要时以 UNCONFIGURED 初始化。 */
export function loadOrInit() {
  const r = load()
  if (r.rec) return r
  if (r.corrupt) return r
  const rec = save(blankRecord())
  journal({ action: 'init', state: rec.state })
  return { rec, corrupt: false, repaired: false, reason: 'initialized' }
}

/**
 * 单向推进。反向或非法转换一律抛错（调用方据此拒绝，而不是默默改状态）。
 */
export function setState(rec, next, patch, at, options = {}) {
  // 唯一的多轮入口：已经解锁过的那一轮结束了，允许另起一轮。
  // 这一轮本身仍然不可逆；generation 只加在轮次上，不改上一轮的记录。
  const rearm = options.rearm === true && rec.state === STATES.UNLOCKED && next === STATES.ARMED
  if (!rearm && !canTransition(rec.state, next)) {
    throw new Error('单向时间锁：拒绝非法状态转换 ' + rec.state + ' → ' + next)
  }
  const body = { ...rec, ...patch, state: next }
  if (rearm) {
    body.generation = (rec.generation || 0) + 1
    body.lockedAt = null
    body.unlockedAt = null
  }
  if (next === 'ARMED') body.armedAt = body.armedAt || at || new Date().toISOString()
  if (next === 'LOCKED') body.lockedAt = body.lockedAt || at || new Date().toISOString()
  if (next === 'UNLOCKED') body.unlockedAt = at || new Date().toISOString()
  const saved = save(body)
  journal({ action: rearm ? 'new-generation' : 'transition', from: rec.state, to: next, generation: saved.generation, unlockAt: saved.unlockAt })
  return saved
}

/**
 * 启用（ARMED → LOCKED）后，解锁时间与状态字段冻结：任何改动先经过这里。
 * @returns {boolean} 是否允许这次写入
 */
export function frozenWhileLocked(prev, next) {
  if (prev.state !== STATES.LOCKED) return true
  return prev.unlockAt === next.unlockAt && prev.timezone === next.timezone
}
