# luo-dsh003-timelock — 不可撤销单向时间锁

> 版权：luosedebai · 本地定制插件。

启用后到指定时刻之前，本机 DSH 内的**全部 Agent、会话与任务**在进入模型推理之前被拒绝。
启用之后不存在任何软件内的提前解除、延期、暂停或重置通道。

## 安装

1. 把本目录放到 `~/.dsh/local-plugins/luo-dsh003-timelock/`。
2. 在 `~/.dsh/profiles/desktop/package.json` 的 `dependencies` 里加一行：

   ```json
   "luo-dsh003-timelock": "file:../../local-plugins/luo-dsh003-timelock"
   ```

3. 把整个目录复制到 `~/.dsh/profiles/desktop/node_modules/luo-dsh003-timelock/`。
4. 重启 DSH。`node bin/cli.mjs status` 应显示 `UNCONFIGURED`。

## 状态机（只增不减）

```text
UNCONFIGURED --arm--> ARMED --enable--> LOCKED --到期--> UNLOCKED
```

`canTransition()` 只允许前进；反向与原地的转换抛错。`LOCKED` 一旦写入，`unlockAt` 与 `timezone` 就不再被任何代码路径改写。

## 拦截点

| 层 | 钩子 | 行为 |
|---|---|---|
| 推理入口 | cordis waterfall `agent/pre-step` | 返回 `{ kind: 'reject' }`，宿主以 `blocked` 结束本轮，**一次模型请求都不发出**。宿主自带的 `archived-session-gate` 用的就是这一条 |
| 工具执行 | cordis waterfall `tools/pre-execute` | 抛错拒绝，兜底 pre-step 被别处放行的情形 |
| 读状态 | `GET /luo-dsh003-timelock/status` | 只读，注册处包同源闸（LOCAL_PLUGINS §8） |

判定路径全同步、无 IO：状态在 `apply` 时读入内存，时间用每 10 分钟与网络校时一次后由单调时钟推算。

## 状态存储（工作区与 profile 之外）

```text
%LOCALAPPDATA%\luo-timelock
  state.json          主副本（HMAC 信封）
  state.mirror.json   镜像副本，主副本损坏时自愈
  installed.marker    装载标记：标记在而两份状态都没了 = 被删除，按损坏处理
  journal.jsonl       只追加的状态变更日志（审计，不参与判定）
```

完整性用 HMAC-SHA256，密钥由机器身份（hostname | user | platform）派生。它不是密码学防篡改——能读源码的人可以重算——挡的是手改 JSON。

**fail-closed**：两份状态都无法校验、或文件被删、或 `LOCKED` 却没有解锁时间，一律按「拒绝所有任务」处理，永不自动放行。

## 可信时间

`now = clamp(本机时钟, 单调时钟下界, 单调时钟下界 + 60s)`，下界 = 最近可信时间 + 单调增量。

- 把系统时间往未来拨 → 被上界卡住，解不了锁；
- 往过去拨或冻结 → 被单调下界托住，时间不会倒退；
- 断网 → 时间随单调时钟前进；
- 重启后单调时钟归零，等下一条成功的网络校时追上真实时间（**代价：长期断网 + 重启会把解锁推迟到下次校时**）。

时间源：HTTPS `Date` 头（baidu / aliyun / taobao / cloudflare）+ NTP（ntp.aliyun.com / cn.pool.ntp.org / time.cloudflare.com），多源取中位数。

## 操作

```bash
node bin/cli.mjs status                              # 看状态，只读
node bin/cli.mjs verify                              # 校验完整性
node bin/cli.mjs arm --at "2026-12-21 12:00:00" --tz Asia/Shanghai
node bin/cli.mjs enable --confirm IRREVERSIBLE        # 进入 LOCKED，之后不可逆
```

没有 `disable` / `unlock` / `extend` / `reset` 子命令，也没有隐藏参数。`arm` 与 `enable` 都要求联网校时成功。

## 设置页

DSH 设置 → 单向时间锁。

- 填解锁时间与时区后点保存：只写入 `ARMED`，任何路径都不会直接写入 `LOCKED`；已进入 `LOCKED` 再保存返回 409。
- 点确定启动：三回合自绘确认，第二回合按钮左右互换（防手快连点），三回合都确认才发请求。
- 页面上同时显示当前状态与剩余时间。

启动请求只校验 `confirm: 'IRREVERSIBLE'` 字段与状态机；每次尝试都会把 `origin` / `sec-fetch-site` / `host` 记进 `journal.jsonl`，事后可查。早前那层来源校验已删除——宿主页面自己的 fetch 不带 `Origin`，那层校验只会把主人挡在外面。

确认界面是内联内容，不是浮层：设置面板内 `position: fixed` 会被祖先的裁切与层叠上下文吃掉。面板进入 `LOCKED`、`CORRUPT` 或 `blocked` 后整块变成纯文本，日期、时区、保存、启动按钮都不再渲染，`saveTime` / `startLock` 也会提前返回。

确认短语由客户端自动填，不再手打；页面里没有 `window.confirm` / `window.prompt`。

## 自测

```bash
node test/run.mjs
```

30 项：状态机单向性、判定表、时间夹逼、双副本自愈 / 双损坏 / 删文件、以及用假 ctx 驱动真实 `apply()` 验证钩子返回。跑在临时目录，不碰真实锁，不联网。

## 已知限制（不要当成已验证的能力）

1. **本插件只在 DSH 进程内生效**。删掉 `~/.dsh/profiles/desktop/node_modules/luo-dsh003-timelock/`、改回 `package.json` 的依赖行、或换一个 DSH 安装，锁就不再加载。
2. 因此「重启电脑后仍锁定」只有在插件仍被装载时才成立；「删除插件目录不能解除」不成立。
3. 有管理员权限的用户随时可以停掉 DSH 或插件，这不在本插件的防线内。
4. 状态库只防手改 JSON，不防能读源码的人重算 HMAC。
5. 启用动作本身没有防重放：`enable` 需要命令行，而 Agent 能跑命令——所以真正的确认必须是人的确认，不是代码能保证的。

## 说明

本项目部分代码由 AI 生成，经作者审阅、修改和维护。

## 关于 Star

这个插件最初只是给自己的 DSH 加个小功能，后来一直在用、也一直在改。如果它替你省了几分钟，去仓库右上角点个 Star，我大概会因为多一个人在用而继续修它。
## 许可

MIT。随便改、随便发，保留版权声明即可。
