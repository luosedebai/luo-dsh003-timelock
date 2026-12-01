/**
 * luo-dsh003-timelock — client half（手写 CJS，不跑打包器，见 PROTOCOL/LOCAL_PLUGINS.md §4）。
 *
 * 设置 → 单向时间锁：
 *   · 未启用（UNCONFIGURED / ARMED / 已解锁）：可以改解锁时间，可以点「确定启动」；
 *   · 「确定启动」连弹三道确认（两次数值/文案确认 + 一次手打确认词），才发 POST /enable；
 *   · 已锁定（LOCKED）：整块变成只读，只剩倒计时。
 */
window.__ModuleLoader__.load({
  id: 'luo-dsh003-timelock',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    var BASE = '/luo-dsh003-timelock'
    var POLL_MS = 3000
    var PHRASE = 'IRREVERSIBLE'

    var TZ = [
      { id: 'Asia/Shanghai', label: '中国标准时间（Asia/Shanghai, UTC+8）' },
      { id: 'Asia/Tokyo', label: '日本时间（Asia/Tokyo, UTC+9）' },
      { id: 'UTC', label: '协调世界时（UTC+0）' },
      { id: 'America/New_York', label: '美东时间（America/New_York）' },
    ]

    var STATE_TEXT = {
      UNCONFIGURED: '未配置',
      ARMED: '已配置 · 等待启动',
      LOCKED: '已锁定',
      UNLOCKED: '本轮已解锁',
      CORRUPT: '状态不可校验（默认拒绝）',
    }

    function pad(n) { return String(n).padStart(2, '0') }

    function remainText(ms) {
      if (!(ms > 0)) return '00:00:00'
      var t = Math.floor(ms / 1000)
      var d = Math.floor(t / 86400)
      var hh = Math.floor((t % 86400) / 3600)
      var mm = Math.floor((t % 3600) / 60)
      var ss = t % 60
      return (d > 0 ? d + ' 天 ' : '') + pad(hh) + ':' + pad(mm) + ':' + pad(ss)
    }

    /** ISO -> datetime-local 输入框需要的本地墙钟字符串（按所选时区近似，仅用于预填）。 */
    function toInputValue(iso, tz) {
      if (!iso) return ''
      var ms = Date.parse(iso)
      if (!isFinite(ms)) return ''
      try {
        var parts = new Intl.DateTimeFormat('en-CA', {
          timeZone: tz || 'Asia/Shanghai', hour12: false,
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit',
        }).formatToParts(new Date(ms))
        var g = {}
        parts.forEach(function (p) { g[p.type] = p.value })
        return g.year + '-' + g.month + '-' + g.day + 'T' + (g.hour === '24' ? '00' : g.hour) + ':' + g.minute
      } catch (e) { return '' }
    }

    function api(path, body) {
      return fetch(BASE + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin',
      }).then(function (res) {
        return res.json().catch(function () { return {} }).then(function (data) {
          if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status))
          return data
        })
      })
    }

    function useStatus() {
      var st = React.useState(null)
      var status = st[0]
      var setStatus = st[1]
      var tick = React.useState(0)
      var setTick = tick[1]
      var pull = React.useCallback(function () {
        api('/status').then(function (d) { setStatus(d) }).catch(function (e) { setStatus({ error: String(e.message || e) }) })
      }, [])
      React.useEffect(function () {
        pull()
        var t = setInterval(function () { pull(); setTick(function (n) { return n + 1 }) }, POLL_MS)
        return function () { clearInterval(t) }
      }, [pull])
      return [status, pull]
    }

    var S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 10 },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      label: { fontSize: 12, color: 'var(--dsw-alias-text-secondary)', minWidth: 74 },
      input: {
        fontSize: 13, padding: '4px 8px', borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-subtle)',
        background: 'var(--dsw-alias-bg-elevated, transparent)', color: 'inherit',
      },
      btn: {
        fontSize: 13, padding: '5px 12px', borderRadius: 6, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-subtle)', background: 'transparent', color: 'inherit',
      },
      danger: {
        fontSize: 13, padding: '5px 12px', borderRadius: 6, cursor: 'pointer', fontWeight: 600,
        border: '1px solid var(--dsw-alias-text-warning, #d97706)',
        color: 'var(--dsw-alias-text-warning, #d97706)', background: 'transparent',
      },
      hint: { margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-text-secondary)' },
      badge: function (on) {
        return {
          fontSize: 12, padding: '1px 8px', borderRadius: 999,
          border: '1px solid ' + (on ? 'var(--dsw-alias-text-warning, #d97706)' : 'var(--dsw-alias-border-subtle)'),
          color: on ? 'var(--dsw-alias-text-warning, #d97706)' : 'var(--dsw-alias-text-secondary)',
        }
      },
    }

    function Panel() {
      var pair = useStatus()
      var status = pair[0]
      var refresh = pair[1]
      var atState = React.useState('')
      var at = atState[0]
      var setAt = atState[1]
      var tzState = React.useState('Asia/Shanghai')
      var tz = tzState[0]
      var setTz = tzState[1]
      var msgState = React.useState('')
      var msg = msgState[0]
      var setMsg = msgState[1]
      var askState = React.useState(0)
      var ask = askState[0]
      var setAsk = askState[1]
      var busyState = React.useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      var filled = React.useRef(false)

      React.useEffect(function () {
        if (!status || filled.current) return
        filled.current = true
        var zone = status.timezone || 'Asia/Shanghai'
        setTz(zone)
        setAt(toInputValue(status.unlockAt, zone) || '2026-12-21T12:00')
      }, [status])

      if (!status) return h('div', { style: S.hint }, '读取单向时间锁状态…')
      if (status.error) return h('div', { style: S.hint }, '读取状态失败：' + status.error)

      // 冻结：只要后端说 blocked（LOCKED / 损坏 / 无解锁时间），面板就不给任何可点的修改项。
      // 宁可把修改变成只读，也不让「状态读不出来」变成可编辑。
      var frozen = status.state === 'LOCKED' || status.state === 'CORRUPT' || status.corrupt === true || status.blocked === true

      function saveTime() {
        if (frozen) { setMsg('已锁定：解锁时间不可修改。'); return }
        setBusy(true)
        setMsg('')
        api('/config', { at: at.replace('T', ' '), tz: tz })
          .then(function (d) { setMsg('已保存：' + (d.unlockAt || '')); refresh() })
          .catch(function (e) { setMsg('保存失败：' + e.message) })
          .then(function () { setBusy(false) })
      }

      /** 点「确定启动」只打开第一轮确认，不直接发请求。 */
      function startLock() {
        if (frozen) { setMsg('已锁定：不提供启动入口。'); return }
        setMsg('')
        setAsk(1)
      }

      /** 三轮都点过之后才真正发 /enable。 */
      function runEnable() {
        setAsk(0)
        setBusy(true)
        api('/enable', { confirm: PHRASE })
          .then(function (d) { setMsg('已锁定，解锁时间 ' + (d.unlockAt || '')); refresh() })
          .catch(function (e) { setMsg('启动失败：' + e.message) })
          .then(function () { setBusy(false) })
      }

      /** 三轮确认的文案与按钮顺序。第 2 轮故意把「继续」换到左边，避免手快连点。 */
      var when = at ? at.replace('T', ' ') : '（未设置）'
      var STEPS = {
        1: { title: '确定启动单向时间锁？', lines: ['解锁时间：' + when + '（' + tz + '）', '启动之后任务立即停止，解锁时间永久固定。'], ok: '继续', cancel: '取消', swap: false },
        2: { title: '再确认一次', lines: ['从现在到 ' + when + ' 之前，', '这个 DSH 环境将无法用于任何任务。'], ok: '继续', cancel: '取消', swap: true },
        3: { title: '最后一步', lines: ['再点一次就真的锁上了：', '没有提前解除、没有延期、没有暂停、不能改时间。'], ok: '立即启动', cancel: '取消', swap: false, danger: true },
      }
      var step = STEPS[ask]
      // 不用 position:fixed 覆盖层：设置面板的祖先容器会把它裁掉，实测渲染不出来。
      // 改成面板内的内联块，跟着内容流走，一定可见。
      var dialog = !step ? null : h('div', {
        style: {
          maxWidth: 460, padding: '14px 16px', borderRadius: 10,
          background: 'rgba(217,119,6,0.10)',
          border: '1px solid var(--dsw-alias-text-warning, #d97706)',
          display: 'flex', flexDirection: 'column', gap: 8,
        },
      },
          h('div', { style: { fontSize: 14, fontWeight: 600 } }, step.title),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            step.lines.map(function (line, i) { return h('div', { key: i, style: S.hint }, line) })),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4 } },
            step.swap
              ? [
                  h('button', { key: 'ok', style: step.danger ? S.danger : S.btn, onClick: function () { setAsk(ask + 1) } }, step.ok),
                  h('button', { key: 'no', style: S.btn, onClick: function () { setAsk(0) } }, step.cancel),
                ]
              : [
                  h('button', { key: 'no', style: S.btn, onClick: function () { setAsk(0) } }, step.cancel),
                  h('button', { key: 'ok', style: step.danger ? S.danger : S.btn, onClick: function () { ask >= 3 ? runEnable() : setAsk(ask + 1) } }, step.ok),
                ]))

      var head = h('div', { style: S.row },
        h('span', { style: { fontSize: 14, fontWeight: 600 } }, '不可撤销单向时间锁'),
        h('span', { style: S.badge(frozen) }, STATE_TEXT[status.state] || status.state),
        status.corrupt ? h('span', { style: S.badge(true) }, '完整性校验失败') : null)

      if (frozen) {
        return h('div', { style: S.wrap }, head,
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h('div', { style: S.hint }, '解锁时间：' + (status.unlockAt || '—') + '（' + (status.timezone || '') + '）'),
            h('div', { style: S.hint }, '剩余：' + remainText(status.remainingMs)),
            h('div', { style: S.hint }, '可信时间源：' + (status.trusted ? '已校时（多源中位数）' : '未校时 · 用单调时钟推算'))),
          h('p', { style: S.hint }, '锁定生效中：解锁时间与状态字段已冻结。本面板不提供任何可点的修改、延期、暂停或解除入口。'))
      }

      return h('div', { style: S.wrap }, head,
        h('div', { style: S.row },
          h('span', { style: S.label }, '解锁时间'),
          h('input', {
            type: 'datetime-local', style: S.input, value: at,
            onChange: function (e) { setAt(e.target.value) },
          })),
        h('div', { style: S.row },
          h('span', { style: S.label }, '时区'),
          h('select', {
            style: S.input, value: tz,
            onChange: function (e) { setTz(e.target.value) },
          }, TZ.map(function (z) { return h('option', { key: z.id, value: z.id }, z.label) }))),
        h('div', { style: S.row },
          h('button', { style: S.btn, disabled: busy, onClick: saveTime }, '保存时间（只写入待启动）'),
          h('button', { style: S.danger, disabled: busy, onClick: startLock }, '确定启动'),
          busy ? h('span', { style: S.hint }, '处理中…') : null),
        msg ? h('p', { style: S.hint }, msg) : null,
        h('p', { style: S.hint }, '启动前可以随时改时间、反复保存。「确定启动」会连弹三轮确认，第二轮按钮位置会调换，第三轮点下去才真正锁定；一旦启动，解锁时间永久固定。'),
        dialog,
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 2 } },
          h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-text-secondary)' } }, '版权'),
          h('span', { style: { fontSize: 11, opacity: 0.7 } }, '© luosedebai')))
    }

    exports.name = 'luo-dsh003-timelock'
    exports.inject = ['slots']
    exports.apply = function (ctx) {
      try {
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section',
            id: 'luo-dsh003-timelock',
            order: 66,
            label: function () { return '单向时间锁' },
          }, Panel)
        })
      } catch (err) {
        try { console.warn('[luo-dsh003-timelock] settings section failed:', err) } catch (e) { /* 无 console */ }
      }
    }
    exports.SettingsPage = Panel

    return module.exports
  },
})
