/**
 * 判定核心（纯函数，无 IO、无时间读取）—— 测试直接喂时间戳。
 *
 * 状态机只允许单向推进：
 *   UNCONFIGURED → ARMED → LOCKED → UNLOCKED
 * 任何反向转换都由 store.setState() 拒绝，这里只负责「这一刻该不该放行」。
 */

export const STATES = Object.freeze({
  UNCONFIGURED: 'UNCONFIGURED',
  ARMED: 'ARMED',
  LOCKED: 'LOCKED',
  UNLOCKED: 'UNLOCKED',
})

/** 单向推进的次序；只增不减。 */
export const RANK = Object.freeze({
  UNCONFIGURED: 0,
  ARMED: 1,
  LOCKED: 2,
  UNLOCKED: 3,
})

export function rankOf(state) {
  return RANK[state] ?? -1
}

/** 是否允许 from → to。只允许同状态或前进一格以上的合法路径。 */
export function canTransition(from, to) {
  const a = rankOf(from)
  const b = rankOf(to)
  if (a < 0 || b < 0) return false
  if (a === b) return false
  // 允许跨格：ARMED → LOCKED、LOCKED → UNLOCKED；
  // 也允许一次装载直接进入 ARMED（初始化阶段写入）。
  return b > a
}

/**
 * 这一刻是否拦截。
 *
 * @param {{ state: string|null, unlockAt: number|null, corrupt: boolean }} view
 * @param {number} nowMs 可信时间（不是 Date.now()）
 * @returns {{ blocked: boolean, code: string, autoUnlock: boolean, remainingMs: number, message: string }}
 */
export function evaluate(view, nowMs) {
  const state = view && view.state
  const unlockAt = view && Number.isFinite(view.unlockAt) ? view.unlockAt : null

  // 状态无法校验 → 默认拒绝（fail-closed），永不自动放行。
  if (!view || view.corrupt || !state) {
    return {
      blocked: true,
      code: 'TAMPERED',
      autoUnlock: false,
      remainingMs: -1,
      message: '单向时间锁：锁定状态无法通过完整性校验，按不可信任处理，已默认拒绝所有任务。',
    }
  }

  if (state === 'LOCKED') {
    if (unlockAt === null) {
      return {
        blocked: true,
        code: 'LOCKED_NO_DEADLINE',
        autoUnlock: false,
        remainingMs: -1,
        message: '单向时间锁：已锁定且解锁时间不可读，按永久锁定处理。',
      }
    }
    if (nowMs >= unlockAt) {
      return {
        blocked: false,
        code: 'REACHED',
        autoUnlock: true,
        remainingMs: 0,
        message: '单向时间锁：已到达解锁时间，自动解除。',
      }
    }
    return {
      blocked: true,
      code: 'LOCKED',
      autoUnlock: false,
      remainingMs: unlockAt - nowMs,
      message: '单向时间锁生效中：本机 DSH 的全部 Agent、会话与任务均已暂停。',
    }
  }

  return { blocked: false, code: state, autoUnlock: false, remainingMs: 0, message: '' }
}

/** 把毫秒差格式化成「X 天 HH:MM:SS」。 */
export function formatRemaining(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '00:00:00'
  const total = Math.floor(ms / 1000)
  const d = Math.floor(total / 86400)
  const h = Math.floor((total % 86400) / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n) => String(n).padStart(2, '0')
  return (d > 0 ? d + ' 天 ' : '') + pad(h) + ':' + pad(m) + ':' + pad(s)
}
