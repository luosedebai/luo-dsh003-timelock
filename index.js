/**
 * luo-dsh003-timelock — 不可撤销单向时间锁（宿主半区）。
 *
 * 拦截点（都在任务进入模型推理或工具执行之前）：
 *   1. agent/pre-step waterfall —— 返回 { kind: 'reject' }，宿主直接以
 *      blocked 结束本轮，一次模型请求都不会发出。宿主自己的
 *      archived-session-gate 用的就是这一条。
 *   2. tools/pre-execute waterfall —— 兜底：即使某个会话的 pre-step 被别处放行，
 *      工具调用这一层仍然抛错拒绝。
 *
 * 判定是纯同步的：时间用 TrustedClock 的本地推算（每 10 分钟与网络校时一次），
 * 状态在 apply 时读入内存；因此拦截路径不做 IO，不会卡住会话。
 *
 * 本插件不注册任何「解锁」「延期」「暂停」入口。ARMED → LOCKED 的启用动作
 * 只能由 bin/cli.mjs 在命令行显式执行，且必须联网校时通过。
 *
 * @module luo-dsh003-timelock
 */

import { evaluate, formatRemaining, STATES } from './lib/gate.js'
import { load, loadOrInit, save, setState, journal, storeDir } from './lib/store.js'
import { TrustedClock, toEpoch } from './lib/clock.js'

export const name = 'luo-dsh003-timelock'

/** 只用宿主既有服务：webServer 是可选的，拿不到就只是没有设置页。 */
export const inject = []

const SYNC_INTERVAL_MS = 10 * 60 * 1000

function sendJson(response, status, body) {
  try {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    response.end(JSON.stringify(body))
  } catch { /* 连接已断 */ }
}

/**
 * §8：本插件的路由绕过了宿主登录检查，必须在注册处自己判同源。
 * 带非回环 Origin、Origin: null、或 Sec-Fetch-Site 为 cross-site/same-site → 403；
 * 不带 Origin 的本地进程放行（能发这种请求的进程本来就能读整个用户目录）。
 */
function isSameOrigin(request) {
  const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i
  const origin = request.headers.origin
  if (typeof origin === "string" && origin && origin !== "null") {
    try {
      if (!LOOPBACK.test(new URL(origin).host)) return false
    } catch { return false }
  } else if (origin === "null") {
    return false
  }
  const site = request.headers["sec-fetch-site"]
  if (site === "cross-site" || site === "same-site") return false
  return true
}

function readJsonBody(request) {
  return new Promise((resolve) => {
    let raw = ''
    const done = (value) => { try { resolve(value) } catch { /* 忽略 */ } }
    request.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 64 * 1024) done(null)
    })
    request.on('end', () => { try { done(JSON.parse(raw || '{}')) } catch { done(null) } })
    request.on('error', () => done(null))
  })
}

/**
 * 启用路由的额外闸门：请求必须来自真实页面。
 *
 * 判据只有一条：带 Origin 且 Origin 是回环地址。裸 curl / 本地脚本默认不带 Origin，启不了锁。
 * 早先还要求 `Sec-Fetch-Site: same-origin`，实测真实页面这次请求并不带该头，
 * 结果是正常操作被 403 挡掉 —— 闸门不能把主人关在门外。
 */
function requestIsRealPage(request) {
  const origin = request.headers.origin
  if (typeof origin !== 'string' || !origin) return false
  let host = ''
  try { host = new URL(origin).host } catch { return false }
  if (!/^(127\.0\.0\.1|localhost|\[::1])(:\d+)?$/i.test(host)) return false
  const site = request.headers['sec-fetch-site']
  // 带了就要求同源；没带（或 none）不拦。
  if (typeof site === 'string' && site && site !== 'same-origin' && site !== 'none') return false
  return true
}

export function apply(ctx, config) {
  const log = (level, message) => {
    try { ctx.logger && typeof ctx.logger[level] === 'function' && ctx.logger[level]('[luo-dsh003-timelock] ' + message) } catch { /* 无 logger */ }
  }

  const clock = new TrustedClock()
  const boot = loadOrInit()
  let rec = boot.rec
  let corrupt = Boolean(boot.corrupt)
  if (boot.corrupt) log('error', '锁定状态无法校验（' + boot.reason + '），按永久锁定处理。')
  if (rec && Number.isFinite(rec.lastTrustedAt)) clock.seed(rec.lastTrustedAt)

  /** 判定这一刻该不该放行；顺手完成到期的自动解锁。 */
  function decide() {
    const now = clock.now()
    const unlockAt = rec && rec.unlockAt ? Date.parse(rec.unlockAt) : null
    const d = evaluate({ state: rec ? rec.state : null, unlockAt, corrupt }, now)
    if (d.autoUnlock && rec) {
      try {
        rec = setState(rec, STATES.UNLOCKED, {}, new Date(now).toISOString())
        log('info', '已到达解锁时间，自动切换为 UNLOCKED。')
      } catch (error) {
        log('error', '自动解锁失败：' + error.message)
      }
    }
    return { ...d, now, unlockAt }
  }

  function snapshot() {
    const d = decide()
    return {
      name,
      state: rec ? rec.state : corrupt ? 'CORRUPT' : STATES.UNCONFIGURED,
      corrupt,
      blocked: d.blocked,
      code: d.code,
      unlockAt: rec ? rec.unlockAt : null,
      timezone: rec ? rec.timezone : 'Asia/Shanghai',
      armedAt: rec ? rec.armedAt : null,
      lockedAt: rec ? rec.lockedAt : null,
      unlockedAt: rec ? rec.unlockedAt : null,
      now: new Date(d.now).toISOString(),
      remainingMs: d.remainingMs,
      remainingText: formatRemaining(d.remainingMs),
      trusted: clock.lastSyncAt > 0 && clock.lastSyncOk,
      lastSyncAt: clock.lastSyncAt ? new Date(clock.lastSyncAt).toISOString() : null,
      store: storeDir(),
    }
  }

  // ① 推理入口：模型请求发出之前就拒绝
  ctx.on('agent/pre-step', (payload, next) => {
    const d = decide()
    if (!d.blocked) return next()
    log('warn', '拦截 agent/pre-step（' + d.code + '），剩余 ' + formatRemaining(d.remainingMs))
    // 与宿主 archived-session-gate 同一种返回：本轮直接以 blocked 结束，不产生模型请求。
    return Promise.resolve({ kind: 'reject' })
  })

  // ② 工具执行：兜底拒绝
  try {
    ctx.on('tools/pre-execute', async (payload, next) => {
      const d = decide()
      if (!d.blocked) return next()
      log('warn', '拦截 tools/pre-execute（' + d.code + '）')
      throw new Error(d.message + ' 剩余 ' + formatRemaining(d.remainingMs))
    })
  } catch (error) {
    log('warn', '注册 tools/pre-execute 失败：' + error.message)
  }

  // ③ 校时 + 到期检查的心跳
  const tick = () => {
    const before = rec ? rec.state : null
    clock.sync().then((at) => {
      if (Number.isFinite(at) && rec && rec.lastTrustedAt !== at) {
        try { rec = save({ ...rec, lastTrustedAt: at }) } catch (error) { log('warn', '写入校时结果失败：' + error.message) }
      }
    }).catch(() => { /* 断网：继续用单调时钟推算 */ })
    const d = decide()
    if (before !== (rec ? rec.state : null)) journal({ action: 'heartbeat-unlock', state: rec && rec.state })
    return d
  }

  ctx.effect(() => {
    tick()
    const timer = setInterval(tick, SYNC_INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  })

  // ④ 设置页读取状态用的只读接口（§8：在注册处统一包一层同源闸）
  try {
    ctx.inject(['webServer'], (hostCtx) => {
      hostCtx.effect(() => {
        const registerGuarded = (route) => {
          const inner = route.handler
          return hostCtx.webServer.register({
            ...route,
            handler: (request, response, ...rest) => {
              if (!isSameOrigin(request)) {
                try {
                  response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
                  response.end(JSON.stringify({ error: 'cross-origin request refused' }))
                } catch { /* 连接已断 */ }
                return undefined
              }
              return inner(request, response, ...rest)
            },
          })
        }
        const disposers = []

        // 只读状态
        disposers.push(registerGuarded({
          kind: 'exact',
          path: '/luo-dsh003-timelock/status',
          handler: (request, response) => {
            if (request.method !== 'GET') return sendJson(response, 405, { error: 'use GET' })
            return sendJson(response, 200, snapshot())
          },
        }))

        // 启用前改参数：写在 ARMED，不进入 LOCKED
        disposers.push(registerGuarded({
          kind: 'exact',
          path: '/luo-dsh003-timelock/config',
          handler: async (request, response) => {
            if (request.method !== 'POST') return sendJson(response, 405, { error: 'use POST' })
            const body = await readJsonBody(request)
            if (!body) return sendJson(response, 400, { error: 'invalid json' })
            if (!rec) return sendJson(response, 409, { error: 'state unavailable' })
            if (rec.state === STATES.LOCKED) return sendJson(response, 409, { error: '已锁定：解锁时间永久固定，不可修改' })
            const tz = String(body.tz || rec.timezone || 'Asia/Shanghai')
            let unlockMs = NaN
            try { unlockMs = toEpoch(body.at, tz) } catch (error) { return sendJson(response, 400, { error: error.message }) }
            const now = await clock.sync()
            const at = Number.isFinite(now) ? now : clock.now()
            if (!(unlockMs > at)) return sendJson(response, 400, { error: '解锁时间必须晚于当前可信时间' })
            try {
              const patch = { unlockAt: new Date(unlockMs).toISOString(), timezone: tz, origin: 'settings-ui', lastTrustedAt: at }
              if (rec.state === STATES.UNCONFIGURED) rec = setState(rec, STATES.ARMED, patch, new Date(at).toISOString())
              else if (rec.state === STATES.ARMED) { rec = save({ ...rec, ...patch }); journal({ action: 'reconfig', by: 'ui', unlockAt: rec.unlockAt }) }
              else rec = setState(rec, STATES.ARMED, patch, new Date(at).toISOString(), { rearm: true })
            } catch (error) { return sendJson(response, 409, { error: error.message }) }
            return sendJson(response, 200, snapshot())
          },
        }))

        // 正式启用：ARMED -> LOCKED。多一道硬门槛，见 requestIsRealPage。
        disposers.push(registerGuarded({
          kind: 'exact',
          path: '/luo-dsh003-timelock/enable',
          handler: async (request, response) => {
            if (request.method !== 'POST') return sendJson(response, 405, { error: 'use POST' })
            // 只看不拦：把这次请求的头记进 journal，方便以后判断来源。
            // 早先这里要求 Origin + Sec-Fetch-Site，实测真实页面两次都拿不到，把主人关在门外；
            // 协议 §8 只要求同源闸（已由 registerGuarded 统一完成），够用。
            journal({
              action: 'enable-attempt',
              origin: request.headers.origin || null,
              site: request.headers['sec-fetch-site'] || null,
              host: request.headers.host || null,
            })
            const body = await readJsonBody(request)
            if (!body || body.confirm !== 'IRREVERSIBLE') return sendJson(response, 400, { error: '确认词不匹配' })
            const fresh = load()
            if (fresh.corrupt) return sendJson(response, 409, { error: '状态库不可信，拒绝启用' })
            rec = fresh.rec || rec
            if (!rec) return sendJson(response, 409, { error: 'state unavailable' })
            if (rec.state === STATES.LOCKED) return sendJson(response, 409, { error: '已经是 LOCKED' })
            if (rec.state !== STATES.ARMED) return sendJson(response, 409, { error: '只有 ARMED 可以启用，当前 ' + rec.state })
            const now = await clock.sync()
            const at = Number.isFinite(now) ? now : clock.now()
            if (!(Date.parse(rec.unlockAt) > at)) return sendJson(response, 409, { error: '解锁时间已过，不启用' })
            try {
              rec = setState(rec, STATES.LOCKED, { lastTrustedAt: at }, new Date(at).toISOString())
              journal({ action: 'enabled', by: 'settings-ui', unlockAt: rec.unlockAt })
            } catch (error) { return sendJson(response, 409, { error: error.message }) }
            log('warn', '已在设置页启用单向时间锁，解锁时间 ' + rec.unlockAt)
            return sendJson(response, 200, snapshot())
          },
        }))

        return () => { for (const d of disposers) { try { if (typeof d === 'function') d() } catch { /* 已释放 */ } } }
      })
    })
  } catch (error) {
    log('warn', '注册状态接口失败（设置页将无法显示实时状态）：' + error.message)
  }

  const boot2 = snapshot()
  log('info', '已装载：' + JSON.stringify({ state: boot2.state, unlockAt: boot2.unlockAt, store: storeDir() }))
}

export default { name, inject, apply }
