# 谷价时发送 · DSH Off-Peak Send

> 一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：峰价时段先把消息排进队列，到谷价窗口自动发回同一个会话。

输入框左下角一个开关，写完了先不发——到便宜的时候再发。

---

## 为什么会有这个东西

DeepSeek API 从 2026-08 起按峰谷两档计价，空闲时段是高峰时段的**五折**：

| | 高峰 | 空闲 |
|---|---|---|
| 时段 | 北京时间 周一至周五 09:00–12:00、14:00–18:00<br>（不含法定节假日） | 其余全部时间：含周末、法定节假日全天、调休上班的周末 |
| 价格 | 基准 | **基准 × 0.5** |

也就是说，同样一段长对话，10:00 发和 12:01 发，成本差一倍。但人写东西的冲动不会看价格表——想到什么就要立刻记下来。

这个插件解决的就是这件事：**峰价时写，谷价时发**。

---

## 功能

- **输入框开关**：左下角「谷价时发送」，状态**按会话**记忆（切会话、切面板、刷新页面都不丢）
- **拦截普通发送**：开关打开后，回车 / 发送键会改为排队，不再立即发出
- **谷价直接发**：当前已经是空闲时段时不做任何排队，立即正常发送
- **带图片也能延后**：`schedule` 只能投递纯文本，插件会把附件缩略图读成 base64、校验后落盘，到点让 agent 自己 `read_image`
- **排队面板**：开关右边的小图标列出当前会话排队中的消息，逐条显示预览 / 排到几点 / 是否含附件，可单条取消
- **顺序保证**：同一窗口内连排多条会各错开 3 秒，把「谁先发的」编码进时间戳
- **失败不丢内容**：排队失败会把原文放回输入框；附件读不全就退回立即发送并说明原因

---

## 安装

这是一个 Harness bundle（`dsh.bundle.patch` + `dsh.client`），以本地目录方式安装：

```bash
gh repo clone joythatway/dsh-offpeak-send ~/Desktop/dsh-offpeak-send
```

然后在 Harness 里安装这个目录（Plugin Manager → 安装本地 bundle，或让 agent 调用
`plugin_manager` 的 `install_bundle`，target 指向该绝对路径）。

安装后**刷新页面**（`Cmd+R`），输入框左下角会出现开关。

---

## 使用

```
[＋]  [工作区内修改]  [截图]  [ ○ 谷价时发送 ⊞2 ]   …  [发送]
                                ↑            ↑
                             左半边点它   右半边点它
                             开 / 关     查看排队
```

1. 打开发开关（亮起来表示已经开始拦截）。
2. 写完内容，照常按回车。
   - 现在是峰价 → 内容不发出去，排到下一个谷价窗口，输入框清空，开关短暂显示「已排到 11-14 12:00」。
   - 现在是谷价 → 直接正常发送，仅闪一下「谷价中 · 直接发送」。
3. 点右边的小图标可以随时查看、逐条取消。

**不会被拦截的情况**（照常立即发送）：

| 情况 | 原因 |
|---|---|
| 草稿以 `/` 开头 | 那是命令，不是消息 |
| 输入法组词时按回车 | 那是选字，不是发送 |
| Shift+Enter / ⌘+Enter / 生成中按「停止」 | 不是普通发送 |

---

## 工作原理

```
用户按回车
   │
   ├─ window 捕获阶段（插件）── 开关关 → 放行，原样发送
   │                        └─ 开关开 → preventDefault + stopImmediatePropagation
   │                                     │
   │                            POST /api/offpeak-board/send
   │                                     │
   │                     ┌───────────────┴────────────────┐
   │                当前是谷价                        当前是峰价
   │                     │                                │
   │          inputActions.submit()              校验并落盘附件
   │             （立即正常发送）                  ctx.schedule.create(at=窗口起点)
   │                                                      │
   └──────────────────────────────────── 到点：Harness 投递回同一个会话
```

两个关键点：

1. **拦截位置**。Harness 的发送动作都收敛在 InputBar 内部的 `keyboard.submit()`，插槽拿不到，也没有官方的「拦截提交」钩子。但它的快捷键派发注册在 `window` 的**冒泡阶段**（`window.addEventListener("keydown", keydown)`），插件在**捕获阶段**挂监听就能抢在它前面。
2. **带图的替代路径**。`schedule.create` 只接受字符串。插件把图片写成本地文件，投递内容里带上路径，由 agent 用 `read_image` 读取——对模型来说等价于看到图。

---

## 目录结构

```
index.js         宿主半：峰谷窗口计算、调 schedule、同源路由、附件落盘
client.js        界面半：输入框开关、队列入口、排队浮层
schedule-api.js  schedule 服务的两代接口兼容层
window.js        峰谷时段纯函数（可独立测试）
holidays.js      中国法定节假日表（2026–2027）
paths.js         本地数据目录
test/            window.js 与 schedule-api.js 的自测
locale/          插件在 Plugin Manager 里的标题与描述
```

## 数据存放

| 内容 | 位置 |
|---|---|
| 开关状态 | 浏览器 `localStorage`（`dsh-offpeak-board.armed.v1`，按会话存 id 列表） |
| 排队中的消息 | Harness `schedule` 服务，标题前缀 `谷价发送 · ` |
| 附件 | `~/.dsh/offpeak-board/outbox/<bundle>/`，超过 14 天自动清理 |

## 开发

```bash
node test/window-test.mjs        # 17 条时间窗断言
node test/schedule-api-test.mjs  # 27 条 schedule 接口兼容断言
node --check index.js && node --check client.js
```

### 跟着 Harness 升级走

Harness 在 2026-11 的版本里换了 `schedule` 服务的调用约定：

| | 改版前 | 改版后 |
|---|---|---|
| 新建 | `create(sessionId, { title, prompt, at })` | `create({ title, prompt, timing, target })` |
| 列表 | `list({ sessionId })` → 数组 | `list({ limit, offset })` → `{ items, total }` |
| 取消 | `delete({ sessionId, id })` | `edit({ id, action: 'delete' })` |

`schedule-api.js` 不猜版本号，只看返回的形状：先按新版试，只有错误是**参数形状不对**（`invalid_rule`、`TypeError`）才退回旧版；真正的业务错误（时间不在未来、目标是子代理会话）原样抛给用户，绝不重试、绝不吞成「已排队」。认出来的那一代会被记住，之后的调用不再先失败一次。

Harness 以后再改接口，插件会弹出「定时服务不认这个请求（原因）——多半是 Harness 升级改了接口」而不是静默失排；补一层映射通常就是几十行。

## 已知限制

- **Harness 必须在运行**。调度依赖宿主进程内的定时器，机器睡眠或应用退出就不会执行。
- **拦截依赖 DOM 结构**。插件靠「往上找包含编辑器的容器」和发送键的 `aria-label` 定位，Harness 改版后可能失效；失效的表现是**照常立即发送**，不会丢内容。
- **定时接口跟着 Harness 走**。`schedule` 服务的调用约定在 2026-11 的版本里整体换过一代，插件用 `schedule-api.js` 同时兼容两代；再遇到第三次改版会明确报错，不会静默排队失败。
- **带图消息到点是「文字 + 附件路径」**，由 agent 读图，不是原生图片消息（聊天记录里没有缩略图）。
- 最多 12 张图；节假日表只覆盖 2026–2027，其他年份退化为「只看星期几」。
- 本地路由注册在 `webServer` 上，不经过 `dsh web` 的 token 鉴权，仅适合 Harness 绑回环地址的本机使用。

## License

[MIT](LICENSE)
