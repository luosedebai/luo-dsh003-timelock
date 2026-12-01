/**
 * luo-dsh003-timelock 自测：不碰真实锁、不联网。
 *
 *   node test/run.mjs
 *
 * 覆盖：状态机单向性、判定表、可信时间夹逼、持久化完整性（自愈/双损坏/删文件）、
 * 以及用假 ctx 驱动真实 index.js 的 apply —— 确认 LOCKED 时 agent/pre-step 返回
 * { kind: 'reject' }、UNLOCKED 时原样放行、到期自动解锁。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.LUO_TIMELOCK_OFFLINE = '1'

const { canTransition, evaluate, formatRemaining } = await import('../lib/gate.js')
const { blankRecord, save, load, setState, storeDir } = await import('../lib/store.js')
const { computeNow, median } = await import('../lib/clock.js')
const { apply } = await import('../index.js')

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log('  ok   ' + name)
  } catch (error) {
    results.push({ name, ok: false, error: error.message })
    console.log('  FAIL ' + name + ' -> ' + error.message)
  }
}

function freshDir() {
  const dir = mkdtempSync(join(tmpdir(), 'luo-timelock-test-'))
  process.env.LUO_TIMELOCK_DIR = dir
  return dir
}

function makeCtx() {
  const handlers = new Map()
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on(event, fn) { handlers.set(event, fn); return () => handlers.delete(event) },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
    inject(names, cb) { cb(ctx) },
    get() { return undefined },
    webServer: {
      register(route) { ctx.__routes = (ctx.__routes || []).concat(route); return () => {} },
    },
  }
  return { ctx, handlers, dispose: () => disposers.forEach((d) => { try { d() } catch { /* 已释放 */ } }) }
}

function seedState(state, unlockAt) {
  let rec = save(blankRecord())
  if (state === 'ARMED' || state === 'LOCKED' || state === 'UNLOCKED') {
    rec = setState(rec, 'ARMED', { unlockAt, timezone: 'Asia/Shanghai' }, '2026-01-01T00:00:00.000Z')
  }
  if (state === 'LOCKED' || state === 'UNLOCKED') rec = setState(rec, 'LOCKED', {}, '2026-01-01T00:00:00.000Z')
  if (state === 'UNLOCKED') rec = setState(rec, 'UNLOCKED', {}, '2026-01-01T00:00:00.000Z')
  return rec
}

function tamper(files) {
  for (const f of files) {
    const p = join(process.env.LUO_TIMELOCK_DIR, f)
    const doc = JSON.parse(readFileSync(p, 'utf8'))
    doc.body.state = 'UNCONFIGURED'
    writeFileSync(p, JSON.stringify(doc), 'utf8')
  }
}

console.log('· gate：状态机单向性')
await test('UNCONFIGURED -> ARMED -> LOCKED -> UNLOCKED 允许', () => {
  assert.equal(canTransition('UNCONFIGURED', 'ARMED'), true)
  assert.equal(canTransition('ARMED', 'LOCKED'), true)
  assert.equal(canTransition('LOCKED', 'UNLOCKED'), true)
})
await test('任何反向或原地转换都拒绝', () => {
  for (const pair of [['LOCKED', 'ARMED'], ['LOCKED', 'UNCONFIGURED'], ['UNLOCKED', 'LOCKED'], ['ARMED', 'UNCONFIGURED'], ['UNLOCKED', 'ARMED'], ['ARMED', 'ARMED'], ['LOCKED', 'LOCKED']]) {
    assert.equal(canTransition(pair[0], pair[1]), false, pair.join(' -> ') + ' 应被拒绝')
  }
})

console.log('· gate：判定表')
const FUTURE = Date.now() + 3600 * 1000
await test('UNCONFIGURED / ARMED / UNLOCKED 放行', () => {
  for (const s of ['UNCONFIGURED', 'ARMED', 'UNLOCKED']) assert.equal(evaluate({ state: s, unlockAt: FUTURE, corrupt: false }, Date.now()).blocked, false)
})
await test('LOCKED 未到期：拦截', () => {
  const d = evaluate({ state: 'LOCKED', unlockAt: FUTURE, corrupt: false }, Date.now())
  assert.equal(d.blocked, true)
  assert.equal(d.code, 'LOCKED')
  assert.ok(d.remainingMs > 0)
})
await test('LOCKED 已到期：自动解锁（不拦截）', () => {
  const d = evaluate({ state: 'LOCKED', unlockAt: Date.now() - 1000, corrupt: false }, Date.now())
  assert.equal(d.blocked, false)
  assert.equal(d.autoUnlock, true)
})
await test('状态不可校验：默认拒绝', () => {
  assert.equal(evaluate({ state: null, unlockAt: null, corrupt: true }, Date.now()).blocked, true)
  assert.equal(evaluate({ corrupt: false }, Date.now()).blocked, true)
})
await test('LOCKED 但没有解锁时间：按永久锁定拒绝', () => {
  assert.equal(evaluate({ state: 'LOCKED', unlockAt: null, corrupt: false }, Date.now()).blocked, true)
})

console.log('· clock：可信时间夹逼')
await test('本机时钟前拨被上界卡住', () => {
  assert.equal(computeNow({ lastTrustedAt: 1000000, monoAnchor: 0, monoNow: 5000, localNow: 9999999999 }), 1000000 + 5000 + 60000)
})
await test('本机时钟回拨不会让判定时间倒退', () => {
  assert.equal(computeNow({ lastTrustedAt: 1000000, monoAnchor: 0, monoNow: 5000, localNow: 1 }), 1005000)
})
await test('断网时随单调时钟前进', () => {
  assert.equal(computeNow({ lastTrustedAt: 1000000, monoAnchor: 0, monoNow: 60000, localNow: 1000000 }), 1060000)
  assert.equal(computeNow({ lastTrustedAt: 1000000, monoAnchor: 0, monoNow: 120000, localNow: 1000000 }), 1120000)
})
await test('从未校时：退回本机时钟', () => {
  assert.equal(computeNow({ lastTrustedAt: null, monoAnchor: 0, monoNow: 5, localNow: 42 }), 42)
})
await test('多源取中位数', () => {
  assert.equal(median([5, 1, 9]), 5)
  assert.equal(median([1, 2, 3, 4]), 3)
  assert.equal(median([]), null)
})

console.log('· store：持久化与完整性')
await test('首次装载：未初始化，不判损坏', () => {
  const dir = freshDir()
  const r = load()
  assert.equal(r.corrupt, false)
  assert.equal(r.rec, null)
  assert.equal(storeDir(), dir)
})
await test('反向转换抛错', () => {
  freshDir()
  const rec = seedState('LOCKED', new Date(FUTURE).toISOString())
  assert.throws(() => setState(rec, 'ARMED', {}), /拒绝非法状态转换/)
  assert.throws(() => setState(rec, 'UNCONFIGURED', {}), /拒绝非法状态转换/)
})
await test('主副本被篡改：用镜像自愈', () => {
  freshDir()
  seedState('LOCKED', new Date(FUTURE).toISOString())
  tamper(['state.json'])
  const r = load()
  assert.equal(r.corrupt, false)
  assert.equal(r.repaired, true)
  assert.equal(r.rec.state, 'LOCKED')
})
await test('两份都被篡改：判为损坏', () => {
  freshDir()
  seedState('LOCKED', new Date(FUTURE).toISOString())
  tamper(['state.json', 'state.mirror.json'])
  assert.equal(load().corrupt, true)
})
await test('状态文件被删（装载标记仍在）：判为损坏', () => {
  const dir = freshDir()
  seedState('LOCKED', new Date(FUTURE).toISOString())
  rmSync(join(dir, 'state.json'))
  rmSync(join(dir, 'state.mirror.json'))
  assert.equal(load().corrupt, true)
})

console.log('· index.js：真实 apply() 驱动')
await test('LOCKED 时 agent/pre-step 返回 reject', async () => {
  freshDir()
  seedState('LOCKED', new Date(FUTURE).toISOString())
  const box = makeCtx()
  apply(box.ctx, {})
  const decision = await box.handlers.get('agent/pre-step')({ agent: {} }, () => 'NEXT')
  assert.equal(decision.kind, 'reject')
  box.dispose()
})
await test('LOCKED 时 tools/pre-execute 抛错', async () => {
  freshDir()
  seedState('LOCKED', new Date(FUTURE).toISOString())
  const box = makeCtx()
  apply(box.ctx, {})
  await assert.rejects(() => box.handlers.get('tools/pre-execute')({}, () => 'NEXT'), /单向时间锁/)
  box.dispose()
})
await test('UNLOCKED 时原样放行', async () => {
  freshDir()
  seedState('UNLOCKED', new Date(FUTURE).toISOString())
  const box = makeCtx()
  apply(box.ctx, {})
  assert.equal(await box.handlers.get('agent/pre-step')({ agent: {} }, () => 'NEXT'), 'NEXT')
  box.dispose()
})
await test('ARMED / UNCONFIGURED 时放行', async () => {
  for (const s of ['ARMED', 'UNCONFIGURED']) {
    freshDir()
    if (s === 'ARMED') seedState('ARMED', new Date(FUTURE).toISOString())
    const box = makeCtx()
    apply(box.ctx, {})
    assert.equal(await box.handlers.get('agent/pre-step')({ agent: {} }, () => 'NEXT'), 'NEXT', s)
    box.dispose()
  }
})
await test('到达解锁时间：自动切 UNLOCKED 并放行', async () => {
  freshDir()
  seedState('LOCKED', new Date(Date.now() - 1000).toISOString())
  const box = makeCtx()
  apply(box.ctx, {})
  assert.equal(await box.handlers.get('agent/pre-step')({ agent: {} }, () => 'NEXT'), 'NEXT')
  assert.equal(load().rec.state, 'UNLOCKED')
  box.dispose()
})
await test('状态损坏时即使看起来没锁也拒绝', async () => {
  freshDir()
  seedState('LOCKED', new Date(FUTURE).toISOString())
  tamper(['state.json', 'state.mirror.json'])
  const box = makeCtx()
  apply(box.ctx, {})
  const decision = await box.handlers.get('agent/pre-step')({ agent: {} }, () => 'NEXT')
  assert.equal(decision.kind, 'reject')
  box.dispose()
})
await test('状态接口：只读、路径正确、跨源 403', async () => {
  freshDir()
  seedState('LOCKED', new Date(FUTURE).toISOString())
  const box = makeCtx()
  apply(box.ctx, {})
  const route = (box.ctx.__routes || [])[0]
  assert.ok(route, '应注册状态路由')
  assert.equal(route.path, '/luo-dsh003-timelock/status')
  let status = 0, payload = null
  const response = { writeHead(s) { status = s }, end(b) { payload = JSON.parse(b) } }
  route.handler({ method: 'GET', headers: {} }, response)
  assert.equal(status, 200)
  assert.equal(payload.state, 'LOCKED')
  assert.equal(payload.blocked, true)
  status = 0; payload = null
  const evil = { writeHead(s) { status = s }, end(b) { payload = JSON.parse(b) } }
  route.handler({ method: 'GET', headers: { origin: 'https://evil.example' } }, evil)
  assert.equal(status, 403)
  box.dispose()
})

console.log('· 配置与启用（设置页路由）')
function routeOf(ctx, name) {
  return (ctx.__routes || []).find((r) => r.path === '/luo-dsh003-timelock/' + name)
}
function fakeReq(method, body, headers) {
  const listeners = {}
  const req = {
    method,
    headers: headers || {},
    on(event, fn) { listeners[event] = (listeners[event] || []).concat(fn); return req },
  }
  setTimeout(() => {
    const raw = body === undefined ? '' : JSON.stringify(body)
    if (raw && listeners.data) listeners.data.forEach((fn) => fn(Buffer.from(raw)))
    if (listeners.end) listeners.end.forEach((fn) => fn())
  }, 0)
  return req
}
function fakeRes() {
  const out = { status: 0, body: null }
  out.writeHead = (s) => { out.status = s }
  out.end = (b) => { try { out.body = JSON.parse(b) } catch { out.body = b } }
  return out
}

await test('ARMED 期间可以改解锁时间（启用前可改）', async () => {
  freshDir()
  seedState('ARMED', new Date(FUTURE).toISOString())
  const box = makeCtx()
  apply(box.ctx, {})
  const before = load().rec.unlockAt
  const res = fakeRes()
  await routeOf(box.ctx, 'config').handler(fakeReq('POST', { at: '2027-03-01 08:30', tz: 'Asia/Shanghai' }, {}), res)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const after = load().rec
  assert.notEqual(after.unlockAt, before)
  assert.equal(after.state, 'ARMED')
  assert.ok(after.unlockAt.startsWith('2027-03-01T00:30'), after.unlockAt)
  box.dispose()
})
await test('LOCKED 之后 config 拒绝改时间', async () => {
  freshDir()
  seedState('LOCKED', new Date(FUTURE).toISOString())
  const box = makeCtx()
  apply(box.ctx, {})
  const res = fakeRes()
  await routeOf(box.ctx, 'config').handler(fakeReq('POST', { at: '2030-01-01 00:00', tz: 'Asia/Shanghai' }, {}), res)
  assert.equal(res.status, 409)
  box.dispose()
})
await test('enable 只有 ARMED 且确认词正确才生效', async () => {
  freshDir()
  seedState('ARMED', new Date(FUTURE).toISOString())
  const box = makeCtx()
  apply(box.ctx, {})
  const page = { origin: 'http://127.0.0.1:2178', 'sec-fetch-site': 'same-origin' }
  const bad = fakeRes()
  await routeOf(box.ctx, 'enable').handler(fakeReq('POST', { confirm: 'yes' }, page), bad)
  assert.equal(bad.status, 400)
  assert.equal(load().rec.state, 'ARMED')
  const ok = fakeRes()
  await routeOf(box.ctx, 'enable').handler(fakeReq('POST', { confirm: 'IRREVERSIBLE' }, page), ok)
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(load().rec.state, 'LOCKED')
  box.dispose()
})
await test('enable 拒绝裸请求（无 Origin 的本地进程）', async () => {
  freshDir()
  seedState('ARMED', new Date(FUTURE).toISOString())
  const box = makeCtx()
  apply(box.ctx, {})
  const res = fakeRes()
  await routeOf(box.ctx, 'enable').handler(fakeReq('POST', { confirm: 'IRREVERSIBLE' }, {}), res)
  assert.equal(res.status, 403)
  assert.equal(load().rec.state, 'ARMED')
  box.dispose()
})
await test('已解锁后可以另起一轮，generation 加一', async () => {
  freshDir()
  const rec0 = seedState('UNLOCKED', new Date(FUTURE).toISOString())
  assert.equal(rec0.generation, 0)
  const rec1 = setState(load().rec, 'ARMED', { unlockAt: new Date(FUTURE).toISOString(), timezone: 'Asia/Shanghai' }, new Date().toISOString(), { rearm: true })
  assert.equal(rec1.generation, 1)
  assert.equal(load().rec.state, 'ARMED')
  assert.throws(() => setState(load().rec, 'UNCONFIGURED', {}), /拒绝非法状态转换/)
})

console.log('· 展示')
await test('formatRemaining 格式', () => {
  assert.equal(formatRemaining(0), '00:00:00')
  assert.equal(formatRemaining(1000), '00:00:01')
  assert.ok(formatRemaining(86400000).startsWith('1 天 '))
})

const failed = results.filter((r) => !r.ok)
console.log('')
console.log(failed.length === 0 ? '全部通过：' + results.length + ' 项' : '失败 ' + failed.length + ' / ' + results.length + ' 项')
process.exit(failed.length === 0 ? 0 : 1)
