/**
 * 可信时间。
 *
 * 判定用的「现在」不是 Date.now()：
 *   1. 启动时与每 10 分钟向多个 HTTPS 源（读 Date 头）与 NTP 源取时间，取中位数；
 *   2. 事件循环里只做纯算术：trustedNow = clamp(本机时钟, [最近可信时间, 最近可信时间 + 单调时钟增量 + 60s])。
 *
 * 于是：
 *   · 把系统时间往未来拨 → 被上界卡住，解不了锁；
 *   · 往过去拨 → 被下界托住，也不会让锁定倒退；
 *   · 断网 → 时间只能随单调时钟慢慢前进（单调时钟不受系统时间修改影响）；
 *   · 重启后单调时钟归零，下界保留，等下一次联网同步追上真实时间。
 *
 * 代价如实写进 README：长期断网 + 重启后，解锁会推迟到下一次成功校时。
 */

import { createSocket } from 'node:dgram'
import { performance } from 'node:perf_hooks'

const HTTPS_SOURCES = [
  'https://www.baidu.com/',
  'https://www.aliyun.com/',
  'https://www.taobao.com/',
  'https://www.cloudflare.com/',
]

const NTP_SOURCES = ['ntp.aliyun.com', 'cn.pool.ntp.org', 'time.cloudflare.com']

const HTTPS_TIMEOUT_MS = 4000
const NTP_TIMEOUT_MS = 4000

/** 允许本机时钟超出「可信时间 + 单调增量」的余量。 */
const SKEW_ALLOWANCE_MS = 60_000

/** 纯函数：给定锚点与本机时间，算出判定的「现在」。 */
export function computeNow({ lastTrustedAt, monoAnchor, monoNow, localNow, allowanceMs = SKEW_ALLOWANCE_MS }) {
  if (!Number.isFinite(lastTrustedAt)) return localNow
  const elapsed = Math.max(0, monoNow - monoAnchor)
  // 单调时钟给出下界：系统时间被回拨或冻结，都不能让判定时间倒退或停住。
  const lower = lastTrustedAt + elapsed
  const upper = lower + allowanceMs
  if (!Number.isFinite(localNow)) return lower
  return Math.min(Math.max(localNow, lower), upper)
}

/**
 * 把 "YYYY-MM-DD HH:mm[:ss]" 按给定时区换算成 epoch 毫秒。
 * 时区用 Intl 求偏移：先按 UTC 猜一次，再用猜出的时刻求真实偏移，迭代一次即可收敛。
 */
export function toEpoch(text, timeZone) {
  const m = String(text).trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (!m) throw new Error('时间格式应为 YYYY-MM-DD HH:mm[:ss]，收到：' + text)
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

/** 中位数；样本少于 1 个返回 null。 */
export function median(values) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (xs.length === 0) return null
  const mid = xs.length >> 1
  return xs.length % 2 ? xs[mid] : Math.round((xs[mid - 1] + xs[mid]) / 2)
}

async function httpsTime(url, fetchImpl) {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'cache-control': 'no-cache', pragma: 'no-cache' },
      signal: AbortSignal.timeout(HTTPS_TIMEOUT_MS),
    })
    const date = res.headers.get('date')
    const ms = date ? Date.parse(date) : NaN
    // Date 头只到秒级，精度 ±1s，足够。
    return Number.isFinite(ms) ? ms : null
  } catch { return null }
}

function ntpTime(host) {
  return new Promise((resolve) => {
    let sock
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      try { sock.close() } catch { /* 已关闭 */ }
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), NTP_TIMEOUT_MS)
    try { sock = createSocket('udp4') } catch { clearTimeout(timer); resolve(null); return }
    sock.once('error', () => { clearTimeout(timer); finish(null) })
    sock.once('message', (msg) => {
      clearTimeout(timer)
      try {
        if (msg.length < 48) return finish(null)
        // 服务器发送时间戳在第 40..47 字节：64 位 NTP 时间（1900 起算）。
        const seconds = msg.readUInt32BE(40) - 2208988800
        const fraction = msg.readUInt32BE(44) / 4294967296
        finish(Math.round((seconds + fraction) * 1000))
      } catch { finish(null) }
    })
    const packet = Buffer.alloc(48)
    packet[0] = 0x1b // LI=0, VN=3, Mode=3（客户端）
    sock.send(packet, 123, host, (err) => { if (err) { clearTimeout(timer); finish(null) } })
  })
}

export class TrustedClock {
  constructor(options = {}) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.lastTrustedAt = null
    this.monoAnchor = performance.now()
    this.lastSyncAt = 0
    this.lastSyncOk = false
    this.lastSamples = []
    this.syncInFlight = null
  }

  /** 从持久化状态恢复下界；单调锚点归零（进程重启）。 */
  seed(lastTrustedAt) {
    if (Number.isFinite(lastTrustedAt)) {
      this.lastTrustedAt = lastTrustedAt
      this.monoAnchor = performance.now()
    }
  }

  now() {
    return computeNow({
      lastTrustedAt: this.lastTrustedAt,
      monoAnchor: this.monoAnchor,
      monoNow: performance.now(),
      localNow: Date.now(),
    })
  }

  /** 并发访问时合并成一次同步。 */
  sync() {
    if (this.syncInFlight) return this.syncInFlight
    const task = this.#sync().finally(() => { this.syncInFlight = null })
    this.syncInFlight = task
    return task
  }

  async #sync() {
    // 测试/排障：显式断网，只走单调时钟推算。
    if (process.env.LUO_TIMELOCK_OFFLINE === '1') {
      this.lastSyncAt = Date.now()
      this.lastSyncOk = false
      return null
    }
    const tasks = [
      ...HTTPS_SOURCES.map((url) => httpsTime(url, this.fetchImpl)),
      ...NTP_SOURCES.map((host) => ntpTime(host)),
    ]
    const settled = await Promise.allSettled(tasks)
    const samples = settled
      .filter((s) => s.status === 'fulfilled' && Number.isFinite(s.value))
      .map((s) => s.value)
    this.lastSamples = samples
    this.lastSyncAt = Date.now()
    if (samples.length === 0) {
      this.lastSyncOk = false
      return null
    }
    const at = median(samples)
    this.lastSyncOk = true
    // 可信时间只前进不后退：往回跳的样本不采信。
    if (this.lastTrustedAt === null || at > this.lastTrustedAt) {
      this.lastTrustedAt = at
      this.monoAnchor = performance.now()
    }
    return this.lastTrustedAt
  }
}
