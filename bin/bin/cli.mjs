#!/usr/bin/env node
/**
 * luo-dsh003-timelock CLI —— 唯一能改变锁定状态的操作入口。
 *
 *   node bin/cli.mjs status
 *   node bin/cli.mjs arm    --at "2026-12-21 12:00:00" --tz Asia/Shanghai
 *   node bin/cli.mjs enable --confirm IRREVERSIBLE
 *   node bin/cli.mjs verify
 *
 * 设计约束：
 *   · 没有 disable / unlock / extend / reset 子命令，也没有隐藏参数；
 *   · arm 与 enable 都要求联网校时成功 —— 不允许在可信时间未知时启用；
 *   · enable 必须带确认词 IRREVERSIBLE，且 ARMED -> LOCKED 只发生一次。
 */

import { load, loadOrInit, setState, journal, storeDir } from '../lib/store.js'
import { TrustedClock, toEpoch } from '../lib/clock.js'
import { STATES, formatRemaining } from '../lib/gate.js'

function arg(name, fallback = null) {
  const i = process.argv.indexOf('--' + name)
  return i === -1 ? fallback : process.argv[i + 1]
}

function has(name) {
  return process.argv.includes('--' + name)
}

function toEpochLegacyUnused(text, timeZone) {
  const m = String(text).trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (!m) throw new Error('时间格式应为 YYYY-MM-DD HH:mm:ss，收到：' + text)
  const base = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  })
  const offsetAt = (guess) => {
    const parts = Object.fromEntries(dtf.formatToParts(new Date(guess)).map((p) => [p.type, p.value]))
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second)
    return asUtc - guess
  }
  let guess = base - offsetAt(base)
  guess = base - offsetAt(guess)
  return guess
}

function printStatus(rec, extra = {}) {
  const unlock = rec && rec.unlockAt ? Date.parse(rec.unlockAt) : null
  console.log(JSON.stringify({
    state: rec ? rec.state : null,
    timezone: rec ? rec.timezone : null,
    unlockAt: rec ? rec.unlockAt : null,
    unlockAtEpoch: unlock,
    armedAt: rec ? rec.armedAt : null,
    lockedAt: rec ? rec.lockedAt : null,
    unlockedAt: rec ? rec.unlockedAt : null,
    lastTrustedAt: rec ? rec.lastTrustedAt : null,
    generation: rec ? rec.generation || 0 : 0,
    store: storeDir(),
    ...extra,
  }, null, 2))
}

async function trustedNow() {
  const clock = new TrustedClock()
  const at = await clock.sync()
  if (!Number.isFinite(at)) {
    console.error('✗ 校时失败：所有 HTTPS / NTP 时间源都不可达。')
    console.error('  启用不能建立在不可信时钟上，已拒绝这次操作。')
    process.exit(3)
  }
  console.log('· 可信时间：' + new Date(at).toISOString() + '（' + clock.lastSamples.length + ' 个源取中位数）')
  return at
}

async function main() {
  const cmd = process.argv[2] || 'status'

  if (cmd === 'status') {
    const r = load()
    const rec = r.rec || (r.corrupt ? null : loadOrInit().rec)
    printStatus(rec, { corrupt: r.corrupt, reason: r.reason })
    return
  }

  if (cmd === 'verify') {
    const r = load()
    if (r.corrupt) {
      console.error('✗ 状态无法校验（' + r.reason + '）：插件会按永久锁定处理。')
      process.exit(2)
    }
    printStatus(r.rec, { corrupt: false, repaired: r.repaired, reason: r.reason })
    return
  }

  if (cmd === 'arm') {
    const at = arg('at')
    const tz = arg('tz', 'Asia/Shanghai')
    if (!at) { console.error('用法：arm --at "2026-12-21 12:00:00" --tz Asia/Shanghai'); process.exit(1) }
    const rec = loadOrInit().rec
    if (!rec) { console.error('✗ 状态库不可信，拒绝配置。'); process.exit(2) }
    // 只有 LOCKED 之后才冻结参数；UNCONFIGURED / ARMED 随便改，UNLOCKED 另起一轮。
    if (rec.state === STATES.LOCKED) {
      console.error('✗ 当前状态为 LOCKED：解锁时间已永久固定，不再接受修改。')
      process.exit(4)
    }
    const now = await trustedNow()
    const unlockMs = toEpoch(at, tz)
    if (!(unlockMs > now)) { console.error('✗ 解锁时间必须晚于可信时间。'); process.exit(1) }
    const patch = {
      unlockAt: new Date(unlockMs).toISOString(),
      timezone: tz,
      origin: 'cli',
      lastTrustedAt: now,
    }
    let next
    if (rec.state === STATES.UNCONFIGURED) {
      next = setState(rec, STATES.ARMED, patch, new Date(now).toISOString())
    } else if (rec.state === STATES.ARMED) {
      // 启用前改参数：同一轮里直接覆盖，不产生状态转换。
      next = save({ ...rec, ...patch })
      journal({ action: 'reconfig', generation: next.generation || 0, unlockAt: next.unlockAt })
    } else {
      // 上一轮已经到期解锁：这是新的一轮，generation 加一，上一轮记录不改。
      next = setState(rec, STATES.ARMED, patch, new Date(now).toISOString(), { rearm: true })
    }
    printStatus(next, { remainingText: formatRemaining(unlockMs - now) })
    console.log('· 已写入 ARMED（第 ' + ((next.generation || 0) + 1) + ' 轮）。启用前随时可以再改时间；确认无误后用 enable --confirm IRREVERSIBLE 正式启用。')
    return
  }

  if (cmd === 'enable') {
    const rec = loadOrInit().rec
    if (!rec) { console.error('✗ 状态库不可信，拒绝启用。'); process.exit(2) }
    if (rec.state === STATES.LOCKED) {
      console.error('✗ 已经是 LOCKED。单向锁不允许重复启用，也不允许修改解锁时间。')
      process.exit(4)
    }
    if (rec.state !== STATES.ARMED) {
      console.error('✗ 当前状态为 ' + rec.state + '，只有 ARMED 可以启用。')
      process.exit(4)
    }
    if (!has('confirm') || arg('confirm') !== 'IRREVERSIBLE') {
      console.error('✗ 拒绝启用：必须显式传入 --confirm IRREVERSIBLE。')
      console.error('  这一步之后不存在任何提前解除、延期或重置途径。')
      process.exit(1)
    }
    const now = await trustedNow()
    const unlockMs = Date.parse(rec.unlockAt)
    if (!(unlockMs > now)) { console.error('✗ 解锁时间已过，不启用。'); process.exit(1) }
    const next = setState(rec, STATES.LOCKED, { lastTrustedAt: now }, new Date(now).toISOString())
    journal({ action: 'enabled', by: 'cli', unlockAt: next.unlockAt })
    printStatus(next, { remainingText: formatRemaining(unlockMs - now) })
    console.log('· 已进入 LOCKED。解锁时间 ' + next.unlockAt + ' 永久固定。')
    return
  }

  console.error('未知子命令：' + cmd + '（可用：status / arm / enable / verify）')
  process.exit(1)
}

main().catch((error) => { console.error('✗ ' + error.message); process.exit(1) })
