// 谷价时发送 — Client half
//
// 注册两处：
//   conversation.input.left  id=offpeak-switch → 输入框左下角的「谷价时发送」开关 + 队列入口
//   shell.overlay            id=offpeak-queue-panel → 排队消息浮层（不放在输入框里，避免被裁切）
//
// 数据全部走 Host 的同源路由 /api/offpeak-board/*，组件只负责渲染与调用。

window.__ModuleLoader__.load({
  id: '@local/offpeak-board',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const NS = 'offpeak-board'
    const API = '/api/offpeak-board'

    const ZH = {
      'send.label': '谷价时发送',
      'send.hint': '开启后，回车发送会改为排到谷价窗口',
      'send.hintOn': '已开启：回车 / 发送键会改为排到谷价窗口（/ 命令仍立即发送）',
    }
    const EN = {
      'send.label': 'Send off-peak',
      'send.hint': 'When on, Enter queues the message for the off-peak window',
      'send.hintOn': 'On: Enter / Send queues for the off-peak window (/ commands still send now)',
    }

    let translate = null
    let translator = null

    function t(key, fallback) {
      if (translate) {
        try {
          const value = translate(key)
          if (typeof value === 'string' && value) return value
        } catch {
          // 词条缺失就退回内置中文
        }
      }
      return fallback === undefined ? key : fallback
    }

    // 打字栏按钮不在面板里，样式必须跟着组件自己走（面板的 <style> 只有面板打开时才在）。
    // 外观对齐同一行里的幽灵按钮（+、工作区内修改）：无边框、次要文字色、hover 才出现底色。
    //
    // 轨道和滑块都用 currentColor + 不同透明度，不碰品牌色——这套主题里
    // --dsw-alias-brand-primary 本身就是白色，拿它填色会把整块控件糊成一个白药丸，
    // 滑块也跟着消失。
    const SEND_CSS = `
      .opb-switch { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 8px 0 6px;
        cursor: pointer; font-family: inherit; font-size: 12px; line-height: 1; white-space: nowrap;
        border: 0; border-radius: 6px; background: transparent;
        color: var(--dsw-alias-label-secondary); transition: background .12s ease, color .12s ease; }
      .opb-switch:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
      .opb-switch:focus-visible { outline: 1.5px solid var(--dsw-alias-label-primary); outline-offset: 1px; }
      .opb-switch-track { position: relative; flex: none; width: 22px; height: 13px; border-radius: 999px; }
      .opb-switch-track::before { content: ''; position: absolute; inset: 0; border-radius: 999px;
        background: currentColor; opacity: .26; transition: opacity .15s ease; }
      .opb-switch-knob { position: absolute; top: 2px; left: 2px; width: 9px; height: 9px; border-radius: 999px;
        background: currentColor; transition: transform .15s ease; }
      .opb-switch.on { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
      .opb-switch.on:hover { color: var(--dsw-alias-label-primary); }
      .opb-switch.on .opb-switch-track::before { opacity: .55; }
      .opb-switch.on .opb-switch-knob { transform: translateX(9px); }
      .opb-switch.ok { color: var(--dsw-alias-state-success-primary); }
      .opb-switch.err { color: var(--dsw-alias-state-error-primary); }
      .opb-group { display: inline-flex; align-items: center; border-radius: 6px;
        transition: background .12s ease; }
      .opb-group:hover { background: var(--dsw-alias-bg-layer-2); }
      .opb-group .opb-switch { padding: 0 4px 0 6px; background: transparent; }
      .opb-group .opb-switch:hover { background: transparent; }
      .opb-queue { display: inline-flex; align-items: center; gap: 4px; height: 26px;
        padding: 0 6px 0 2px; cursor: pointer; font-family: inherit; font-size: 11px; line-height: 1;
        border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary);
        transition: color .12s ease; }
      .opb-queue:hover, .opb-queue.open { color: var(--dsw-alias-label-primary); }
      .opb-queue:focus { outline: none; }
      .opb-queue:focus-visible { outline: 1.5px solid var(--dsw-alias-label-primary); outline-offset: 1px; }
      /* 徽章底走 currentColor 的淡色：直接 background:currentColor + color:bg-base 会让
         background 拿到 bg-base（近黑），数字也跟着变黑，最后只剩一个黑点。 */
      .opb-append { height: 26px; padding: 0 6px; border: 0; border-radius: 6px; background: transparent;
        font-family: inherit; font-size: 11px; line-height: 1; white-space: nowrap; cursor: pointer;
        color: var(--dsw-alias-label-secondary); transition: color .12s ease, background .12s ease; }
      .opb-append:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
      .opb-append.on { color: var(--dsw-alias-label-primary);
        background: color-mix(in srgb, currentColor 14%, transparent); }
      .opb-append:focus { outline: none; }
      .opb-append:focus-visible { outline: 1.5px solid var(--dsw-alias-label-primary); outline-offset: 1px; }
      .opb-count { min-width: 15px; height: 15px; padding: 0 4px; border-radius: 999px; box-sizing: border-box;
        background: var(--dsw-alias-bg-layer-2);
        background: color-mix(in srgb, currentColor 16%, transparent);
        color: inherit; font-size: 9.5px; font-weight: 600; line-height: 1;
        display: inline-flex; align-items: center; justify-content: center; }
      /* 浮层照 Harness 自己的浮层配方：bg-layer-2 + lv3 投影 + radius-lg。
         bg-overlay 是给色块/选项用的中间灰（暗色下 #61666b），铺成一整块像一块突兀的板子。 */
      .opb-qpanel { position: fixed; z-index: 2147483000; width: 264px; max-height: 300px; overflow-y: auto;
        box-sizing: border-box; padding: 5px 10px 7px; border-radius: var(--dsw-radius-lg, 12px);
        pointer-events: auto; color: var(--dsw-alias-label-primary);
        background: var(--dsw-alias-bg-layer-2);
        border: 1px solid var(--dsw-alias-border-l2);
        box-shadow: var(--dsw-shadow-lv3, 0 12px 32px rgb(0 0 0 / 0.18)); }
      .opb-qhead { display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 3px 0 4px; font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-secondary); }
      .opb-qclose { flex: none; width: 18px; height: 18px; display: inline-flex; align-items: center;
        justify-content: center; border: 0; border-radius: 4px; background: transparent; cursor: pointer;
        padding: 0; font-family: inherit; font-size: 11px; line-height: 1; color: var(--dsw-alias-label-secondary); }
      .opb-qclose:hover { background: color-mix(in srgb, currentColor 12%, transparent);
        color: var(--dsw-alias-label-primary); }
      .opb-qrow { padding: 6px 0; border-top: 1px solid var(--dsw-alias-border-l1); }
      .opb-qtext { font-size: 12px; line-height: 1.45; color: var(--dsw-alias-label-primary);
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
        word-break: break-word; }
      .opb-qmeta { display: flex; align-items: center; gap: 6px; margin-top: 2px;
        font-size: 10.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
      .opb-qactions { margin-left: auto; display: inline-flex; align-items: center; gap: 2px; }
      .opb-qcancel { border: 0; background: transparent; cursor: pointer; padding: 1px 4px;
        border-radius: 4px; font-family: inherit; font-size: 10.5px; line-height: 1.5;
        color: var(--dsw-alias-label-secondary); }
      .opb-qcancel:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary);
        background: color-mix(in srgb, currentColor 12%, transparent); }
      .opb-qcancel:disabled { opacity: .45; cursor: default; }
      .opb-qempty { padding: 5px 0 4px; font-size: 11.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
      .opb-qerr { padding: 2px 0; font-size: 11px; line-height: 1.5; color: var(--dsw-alias-state-error-primary); }
    `

    function pad2(n) {
      return String(n).padStart(2, '0')
    }

    function fmtClock(ms) {
      const d = new Date(ms)
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    }

    async function api(route, body) {
      const init = body === undefined
        ? { headers: { accept: 'application/json' } }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      const response = await fetch(API + route, init)
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (!response.ok) throw new Error((data && (data.message || data.error)) || `HTTP ${response.status}`)
      return data
    }

    // -------------------------------------------- 打字栏「谷价时发送」开关
    //
    // Harness 的发送动作（回车 / 发送键）收敛在 InputBar 内部的 keyboard.submit()
    // 里，插槽拿不到它，也没有「拦截提交」的公开钩子。所以开关打开后，用 window
    // 捕获阶段的 keydown / click 把这一次提交拦下来改排到谷价窗口；开关关掉时
    // 监听器第一行就 return，对回车和发送键零影响。

    const SEND_LABELS = [
      /发送消息/, /排队发送/, /插话发送/,
      /send message/i, /queue message/i, /steer message/i,
    ]

    // 开关状态按会话存：切会话、切面板、刷新页面回来还保持原样。
    const ARMED_KEY = 'dsh-offpeak-board.armed.v1'

    function readArmedList() {
      try {
        const raw = window.localStorage.getItem(ARMED_KEY)
        const parsed = raw ? JSON.parse(raw) : []
        return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : []
      } catch {
        return []
      }
    }

    function readArmed(sessionId) {
      if (!sessionId) return false
      return readArmedList().includes(sessionId)
    }

    function persistArmed(sessionId, armed) {
      if (!sessionId) return
      try {
        const next = new Set(readArmedList())
        if (armed) next.add(sessionId)
        else next.delete(sessionId)
        window.localStorage.setItem(ARMED_KEY, JSON.stringify([...next]))
      } catch {
        // 隐私模式或配额满：写不进去就只在本次挂载内有效
      }
    }

    /**
     * 鼠标点完把焦点交回去。插槽外层对 focus-within 画的那圈描边尺寸比按钮大一圈，
     * 看起来像输入框旁边又多了一个按钮——键盘操作（detail 为 0）仍然保留焦点圈。
     */
    function dropPointerFocus(event) {
      if (!event || typeof event.detail !== 'number' || event.detail <= 0) return
      const node = event.currentTarget
      if (node && typeof node.blur === 'function') node.blur()
    }

    function draftText(value) {
      if (typeof value === 'string') return value
      if (value && typeof value.text === 'string') return value.text
      return ''
    }

    /** 从开关自身往上找「包含编辑器的那层」——就是输入框卡片。 */
    function composerBox(from) {
      let node = from
      while (node && node !== document.body && node.parentElement) {
        if (typeof node.querySelector === 'function' && node.querySelector('[contenteditable="true"]')) return node
        node = node.parentElement
      }
      return null
    }

    const IMAGE_SRC = /^(blob:|data:image\/(png|jpeg|webp|gif))/
    const IMAGE_MAX = 12

    function blobToBase64(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const result = String(reader.result || '')
          const comma = result.indexOf(',')
          resolve(comma >= 0 ? result.slice(comma + 1) : '')
        }
        reader.onerror = () => reject(reader.error || new Error('read failed'))
        reader.readAsDataURL(blob)
      })
    }

    /**
     * 把输入框里的附件缩略图读成 base64。
     * schedule 只能投递纯文本，所以图片必须先变成宿主机上的文件，到点由 agent 读图。
     * 读不全就返回失败原因让调用方退回原生发送——绝不悄悄丢附件。
     */
    async function collectDraftImages(box, expected) {
      if (expected > IMAGE_MAX) return { ok: false, reason: 'too_many' }
      const sources = []
      for (const img of box.querySelectorAll('img')) {
        const src = img.currentSrc || img.src || ''
        if (!IMAGE_SRC.test(src)) continue
        if (!sources.includes(src)) sources.push(src)
      }
      if (sources.length !== expected) return { ok: false, reason: 'missing', found: sources.length }
      const images = []
      for (const src of sources) {
        try {
          const response = await fetch(src)
          if (!response.ok) return { ok: false, reason: 'missing', found: images.length }
          const blob = await response.blob()
          if (!/^image\/(png|jpeg|webp|gif)$/.test(blob.type)) return { ok: false, reason: 'type' }
          images.push({ mediaType: blob.type, data: await blobToBase64(blob) })
        } catch {
          return { ok: false, reason: 'missing', found: images.length }
        }
      }
      return { ok: true, images }
    }

    /** 依赖 useInput / inputActions 的实现细节，缺任何一样就整个不渲染。 */
    function OffPeakSwitch(props) {
      if (!props || typeof props.useInput !== 'function' || !props.inputActions || !props.sessionId) {
        return null
      }
      return h(OffPeakSwitchScoped, props)
    }

    /**
     * 会话行（blank / cwd）。空白会话在 Harness 里点「新会话」会复用同一个，
     * 所以这种会话排队时要让 Host 到点新建会话，用户才真的得到一条新对话。
     * slot 一定会给 useSessions；万一没给就退化成投递到当前会话。
     */
    function OffPeakSwitchScoped(props) {
      // 只用第一次拿到的 hook，保证 hook 调用顺序前后一致
      const hookRef = useRef(props.useSessions)
      const useSessions = typeof hookRef.current === 'function' ? hookRef.current : null
      const row = useSessions
        ? useSessions((state) => (state && state.byId ? state.byId[props.sessionId] : undefined))
        : undefined
      return h(OffPeakSwitchInner, { ...props, sessionRow: row })
    }

    function OffPeakSwitchInner(props) {
      const { useInput, inputActions, sessionId } = props
      const sessionRow = props.sessionRow
      const blank = Boolean(sessionRow && sessionRow.blank)
      const cwd = sessionRow && typeof sessionRow.cwd === 'string' ? sessionRow.cwd : ''
      const draft = useInput((state) => (state ? state.draft : undefined))
      const attachmentCount = useInput((state) => (
        state && Array.isArray(state.attachmentIds) ? state.attachmentIds.length : 0
      ))
      const inputPhase = useInput((state) => (state ? state.phase : undefined))

      const [armed, setArmed] = useState(() => readArmed(sessionId))
      const [flash, setFlash] = useState(null)
      // 「补充」模式：下一条不新建任务，而是追加到最近一条排队任务里（同一条会话）
      const [appendMode, setAppendMode] = useState(false)
      // 「修改」模式：正在原地改一条排队任务的内容（任务和附件都留在队列里）
      const [editing, setEditing] = useState(null)
      const rootRef = useRef(null)
      const queueRef = useRef(null)
      const armedSession = useRef(sessionId)
      const queue = useQueueStore()

      // 切会话时组件可能被复用而不是重挂，这里同步把状态换成新会话自己的。
      if (armedSession.current !== sessionId) {
        armedSession.current = sessionId
        setArmed(readArmed(sessionId))
      }

      const toggleArmed = () => {
        const next = !armed
        setArmed(next)
        persistArmed(sessionId, next)
      }

      // 队列条数：切会话时重读，之后每 20 秒问一次宿主（页面不可见时跳过）。
      useEffect(() => {
        setAppendMode(false)
        setEditing(null)
        queueStore.patch({ sessionId, items: [], error: '', open: false })
        refreshQueue(sessionId)
        const timer = setInterval(() => {
          if (!document.hidden) refreshQueue(sessionId)
        }, 20000)
        return () => clearInterval(timer)
      }, [sessionId])

      useEffect(() => {
        if (queue.items.length === 0) setAppendMode(false)
      }, [queue.items.length])

      const toggleQueue = () => {
        if (queue.open) {
          queueStore.patch({ open: false })
          return
        }
        const rect = queueRef.current && queueRef.current.getBoundingClientRect()
        queueStore.patch({
          open: true,
          sessionId,
          anchorEl: queueRef.current,
          anchor: rect
            ? { left: Math.min(rect.left, window.innerWidth - 280), bottom: window.innerHeight - rect.top + 8 }
            : null,
        })
        refreshQueue(sessionId)
      }

      // 监听器只挂一次，必须从 ref 读最新状态，否则拿到的是首次渲染的闭包。
      const live = useRef({})
      const latestTask = queue.items.length > 0 ? queue.items[queue.items.length - 1] : null
      const appendTarget = appendMode && latestTask
        ? { id: latestTask.id, preview: String(latestTask.preview || '').slice(0, 12) || '上一条' }
        : null
      live.current = { armed, draft, attachmentCount, inputPhase, sessionId, blank, cwd, appendTarget, editing }

      useEffect(() => {
        if (!flash) return undefined
        const timer = setTimeout(() => setFlash(null), 6000)
        return () => clearTimeout(timer)
      }, [flash])

      // 面板点了「修改」：把原文写回输入框并进入编辑态（任务本身不动）
      useEffect(() => {
        const pending = queue.pendingEdit
        if (!pending) return
        setEditing(pending)
        queueStore.patch({ pendingEdit: null })
      }, [queue.pendingEdit])

      // 面板取回内容后，真正写回输入框要在这里做（只有这里拿得到 inputActions）
      useEffect(() => {
        const pending = queue.pendingDraft
        if (pending === null) return
        try {
          if (typeof inputActions.setDraft === 'function') inputActions.setDraft(pending)
        } catch {
          // 写不进去至少别崩，内容在 flash 里也留了说明
        }
        const box = composerBox(rootRef.current)
        const editor = box && box.querySelector('[contenteditable="true"]')
        if (editor && typeof editor.focus === 'function') editor.focus()
        queueStore.patch({ pendingDraft: null })
      }, [queue.pendingDraft])

      // 面板里的动作（取回修改等）没法直接调这里的 setFlash，走 queueStore 转一手
      useEffect(() => {
        const notice = queue.notice
        if (!notice) return
        setFlash({ kind: notice.kind || 'ok', text: notice.text })
        queueStore.patch({ notice: null })
      }, [queue.notice])

      const defer = useCallback(async (text, expectedImages) => {
        setFlash({ kind: 'busy', text: '处理中…' })

        // 带附件时先把图片从输入框里读成 base64；读不到就退回原生发送，绝不悄悄丢附件。
        let images = []
        if (expectedImages > 0) {
          const box = composerBox(rootRef.current)
          const collected = box ? await collectDraftImages(box, expectedImages) : { ok: false, reason: 'missing', found: 0 }
          if (!collected.ok) {
            // 读不齐就把原因说清楚，然后老老实实按原生发送——不能悄悄少图。
            const why = collected.reason === 'too_many'
              ? `附件超过 ${IMAGE_MAX} 张，已改为立即发送`
              : collected.reason === 'type'
                ? '附件不是可延后的图片格式，已改为立即发送'
                : `只读到 ${collected.found} / ${expectedImages} 个附件，已改为立即发送`
            setFlash({ kind: 'err', text: why })
            try {
              inputActions.submit()
            } catch {
              // 连 submit 都不可用的话，草稿还在，用户自己按回车即可
            }
            return
          }
          images = collected.images
        }

        try {
          const editTarget = live.current.editing
          let appendTarget = editTarget ? null : live.current.appendTarget
          let result = null
          if (editTarget) {
            // 原地改：只换文字，任务里的附件段由宿主原样保留
            result = await api('/update', {
              sessionId: live.current.sessionId,
              id: editTarget.id,
              text,
              images,
            })
          } else if (appendTarget) {
            result = await api('/append', {
              sessionId: live.current.sessionId,
              id: appendTarget.id,
              text,
              images,
            })
          } else {
            result = await api('/send', {
              sessionId: live.current.sessionId,
              text,
              images,
              newSession: live.current.blank === true,
              cwd: live.current.cwd || '',
            })
          }
          // 目标任务在改/补充期间被取消或已经投递：退回「新建一条」，别把用户卡住
          if (result && result.ok !== true && (result.error === 'not_found' || result.error === 'not_active')) {
            appendTarget = null
            result = await api('/send', {
              sessionId: live.current.sessionId,
              text,
              images,
              newSession: live.current.blank === true,
              cwd: live.current.cwd || '',
            })
          }
          if (!result || result.ok !== true) {
            throw new Error((result && (result.message || result.error)) || (appendTarget ? '补充失败' : '排队失败'))
          }

          // 现在就是谷价：没什么可等的，直接走原生发送。
          if (result.immediate === true) {
            if (typeof inputActions.submit !== 'function') {
              setFlash({ kind: 'err', text: '当前版本无法直接发送，请关掉开关再发' })
              return
            }
            setFlash({ kind: 'ok', text: '谷价中 · 直接发送' })
            try {
              inputActions.submit()
            } catch (err) {
              setFlash({ kind: 'err', text: err && err.message ? err.message : String(err) })
            }
            return
          }

          try {
            inputActions.setDraft('')
          } catch {
            // 草稿清不掉不影响已经排好的提醒
          }
          if (expectedImages > 0 && typeof inputActions.pruneAttachments === 'function') {
            try {
              inputActions.pruneAttachments([])
            } catch {
              // 附件留着只是碍眼，提醒已经排好
            }
          }
          setAppendMode(false)
          setEditing(null)
          if (editTarget) {
            const kept = result.attachments > 0 ? `（${result.attachments} 个附件保留）` : ''
            setFlash({ kind: 'ok', text: `已更新「${editTarget.preview}」${kept}` })
            refreshQueue(live.current.sessionId)
            return
          }
          if (appendTarget) {
            setFlash({ kind: 'ok', text: `已补充到「${appendTarget.preview}」` })
            refreshQueue(live.current.sessionId)
            return
          }
          const at = Date.parse(result.scheduledAt)
          const suffix = expectedImages > 0 ? `（含 ${expectedImages} 张图）` : ''
          // 宿主可能在排队时把目标改判成「到点新建会话」，以它回的为准
          const mode = result.newSession === true ? ' · 到点新建会话' : ''
          setFlash({ kind: 'ok', text: `已排到 ${Number.isNaN(at) ? result.scheduledAt : fmtClock(at)}${suffix}${mode}` })
        } catch (err) {
          try {
            inputActions.setDraft(text)
          } catch {
            // 恢复失败就把原文留在输入框外，用户至少能看到报错
          }
          setFlash({ kind: 'err', text: err && err.message ? err.message : String(err) })
        }
      }, [inputActions])

      useEffect(() => {
        const takeOver = (event) => {
          const state = live.current
          if (!state.armed) return false
          const box = composerBox(rootRef.current)
          if (!box || !(event.target instanceof Node) || !box.contains(event.target)) return false
          if (!state.sessionId) return false
          if (state.inputPhase && state.inputPhase !== 'plain') return false
          const text = draftText(state.draft)
          const attachments = state.attachmentCount > 0 ? state.attachmentCount : 0
          if (!text.trim() && attachments === 0) return false
          if (text.trimStart().startsWith('/')) return false
          event.preventDefault()
          event.stopPropagation()
          event.stopImmediatePropagation()
          void defer(text, attachments)
          return true
        }

        const onKeyDown = (event) => {
          if (event.key !== 'Enter') return
          if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
          if (event.isComposing || event.keyCode === 229) return
          takeOver(event)
        }

        const onClick = (event) => {
          const target = event.target
          const button = target && typeof target.closest === 'function' ? target.closest('button') : null
          if (!button) return
          const label = `${button.getAttribute('aria-label') || ''} ${button.getAttribute('title') || ''}`.trim()
          if (!label || !SEND_LABELS.some((pattern) => pattern.test(label))) return
          takeOver(event)
        }

        window.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('click', onClick, true)
        return () => {
          window.removeEventListener('keydown', onKeyDown, true)
          window.removeEventListener('click', onClick, true)
        }
      }, [defer])

      const label = flash ? flash.text : t('send.label', '谷价时发送')
      // 空白会话（还没开始过任何一轮）在 Harness 里点「新会话」会回到同一个会话，
      // 所以这里的提示要说清楚：排队后到点会新建一条对话，不必再点新会话。
      const hint = armed
        ? blank
          ? '已开启：这个会话还是空的，消息会排到谷价，到点自动新建一条对话发送'
          : t('send.hintOn', '已开启：回车 / 发送键会改为排到谷价窗口（/ 命令仍立即发送）')
        : blank
          ? '开启后：这个空会话里的消息会排到谷价，到点自动新建一条对话发送'
          : t('send.hint', '开启后，回车发送会改为排到谷价窗口')

      const classes = [
        'opb-switch',
        armed ? 'on' : '',
        flash && flash.kind === 'ok' ? 'ok' : '',
        flash && flash.kind === 'err' ? 'err' : '',
      ].filter(Boolean).join(' ')

      const count = queue.items.length

      return h('span', { ref: rootRef, className: 'opb-group' },
        h('style', { key: 'css' }, SEND_CSS),
        h('button', {
          key: 'switch',
          type: 'button',
          role: 'switch',
          'aria-checked': armed,
          'aria-label': t('send.label', '谷价时发送'),
          className: classes,
          title: hint,
          onClick: (event) => {
            dropPointerFocus(event)
            toggleArmed()
          },
        },
          h('span', { className: 'opb-switch-track' }, h('span', { className: 'opb-switch-knob' })),
          h('span', { style: { maxWidth: 230, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
        ),
        h('button', {
          key: 'queue',
          type: 'button',
          ref: queueRef,
          className: `opb-queue${queue.open ? ' open' : ''}`,
          title: count > 0 ? `${count} 条消息等谷价发送` : '查看排队中的消息',
          'aria-label': '查看排队中的消息',
          onClick: (event) => {
            dropPointerFocus(event)
            toggleQueue()
          },
        },
          h(QueueGlyph),
          count > 0 ? h('span', { className: 'opb-count' }, count > 99 ? '99+' : String(count)) : null,
        ),
        // 编辑态优先：显示「✎ 编辑中」，点一下退出（任务保持原样）
        editing ? h('button', {
          key: 'editing',
          type: 'button',
          className: 'opb-append on',
          title: '正在改队列里的这条任务；回车保存。点这里退出，任务保持原样',
          onClick: (event) => {
            dropPointerFocus(event)
            setEditing(null)
            setAppendMode(false)
            setFlash({ kind: 'ok', text: '已退出修改，排队任务保持原样' })
          },
        }, '✎ 编辑中')
          // 有排队任务时才出现：下一条是「另开一条」，还是「补充到上一条」
          : count > 0 ? h('button', {
          key: 'append',
          type: 'button',
          className: `opb-append${appendMode ? ' on' : ''}`,
          'aria-pressed': appendMode,
          title: appendMode
            ? '下一条会补充到上一条排队任务（同一条会话）— 再点一下改回另开一条'
            : '下一条补充到上一条排队任务（同一条会话）',
          onClick: (event) => {
            dropPointerFocus(event)
            setAppendMode((value) => !value)
          },
        }, '补充') : null,
      )
    }


    // ------------------------------------------ 排队面板（查看 / 取消）

    const queueStore = {
      open: false,
      anchor: null,
      anchorEl: null,
      sessionId: '',
      items: [],
      error: '',
      busyId: '',
      notice: null,
      pendingDraft: null,
      pendingEdit: null,
      listeners: new Set(),
      subscribe(fn) {
        queueStore.listeners.add(fn)
        return () => queueStore.listeners.delete(fn)
      },
      patch(next) {
        Object.assign(queueStore, next)
        for (const fn of [...queueStore.listeners]) {
          try {
            fn()
          } catch {
            // 单个订阅者出错不影响其他订阅者
          }
        }
      },
    }

    async function refreshQueue(sessionId) {
      if (!sessionId) return
      try {
        const result = await api(`/queue?sessionId=${encodeURIComponent(sessionId)}`)
        if (!result || result.ok !== true) {
          throw new Error((result && (result.message || result.error)) || '读取失败')
        }
        queueStore.patch({ items: Array.isArray(result.items) ? result.items : [], error: '' })
      } catch (err) {
        queueStore.patch({ error: err && err.message ? err.message : String(err) })
      }
    }

    function useQueueStore() {
      const [, bump] = useState(0)
      useEffect(() => queueStore.subscribe(() => bump((value) => value + 1)), [])
      return queueStore
    }

    function QueueGlyph() {
      return h('svg', {
        width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { display: 'block', flex: 'none' },
      },
        h('path', { d: 'M4.5 13.5h3.2l1.4 2.2h5.8l1.4-2.2h3.2' }),
        h('path', { d: 'M6 6.8h12l1.6 6.7v4.1a1.6 1.6 0 0 1-1.6 1.6H6a1.6 1.6 0 0 1-1.6-1.6v-4.1z' }),
      )
    }

    function OffPeakQueuePanel() {
      const store = useQueueStore()
      const panelRef = useRef(null)

      useEffect(() => {
        if (!store.open) return undefined
        const onDown = (event) => {
          const target = event.target
          if (!(target instanceof Node)) return
          if (panelRef.current && panelRef.current.contains(target)) return
          if (store.anchorEl && store.anchorEl.contains(target)) return
          queueStore.patch({ open: false })
        }
        const onKey = (event) => {
          if (event.key === 'Escape') queueStore.patch({ open: false })
        }
        document.addEventListener('mousedown', onDown, true)
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('mousedown', onDown, true)
          document.removeEventListener('keydown', onKey, true)
        }
      }, [store.open, store.anchorEl])

      if (!store.open) return null

      // 「修改」：原地改这条任务的内容——任务和附件都留在队列里，只把文字拿到输入框
      const editOpen = async (item) => {
        queueStore.patch({ busyId: item.id })
        try {
          const result = await api('/load', { sessionId: queueStore.sessionId, id: item.id })
          if (!result || result.ok !== true) {
            throw new Error((result && (result.message || result.error)) || '取回失败')
          }
          queueStore.patch({
            open: false,
            pendingDraft: result.text || '',
            pendingEdit: { id: item.id, preview: String(item.preview || '').slice(0, 12) || '这条任务' },
            notice: {
              kind: 'ok',
              text: result.attachments > 0
                ? `已取回修改草稿，${result.attachments} 个附件留在队列里；回车保存`
                : '已取回修改草稿；回车保存，点「编辑中」可退出',
            },
          })
          await refreshQueue(queueStore.sessionId)
        } catch (err) {
          queueStore.patch({ error: err && err.message ? err.message : String(err) })
        } finally {
          queueStore.patch({ busyId: '' })
        }
      }

      const cancel = async (item) => {
        queueStore.patch({ busyId: item.id })
        try {
          const result = await api('/cancel', { sessionId: queueStore.sessionId, id: item.id })
          if (!result || result.ok !== true) {
            throw new Error((result && (result.message || result.error)) || '取消失败')
          }
          await refreshQueue(queueStore.sessionId)
        } catch (err) {
          queueStore.patch({ error: err && err.message ? err.message : String(err) })
        } finally {
          queueStore.patch({ busyId: '' })
        }
      }

      const anchor = store.anchor
      return h('div', {
        ref: panelRef,
        className: 'opb-qpanel',
        style: anchor
          ? { left: Math.max(8, anchor.left), bottom: anchor.bottom, top: 'auto' }
          : { left: 24, bottom: 90, top: 'auto' },
      },
        h('style', { key: 'css' }, SEND_CSS),
        h('div', { className: 'opb-qhead' },
          h('span', null, `待谷价发送 · ${store.items.length}`),
          h('button', {
            type: 'button',
            className: 'opb-qclose',
            'aria-label': '关闭',
            title: '关闭',
            onClick: () => queueStore.patch({ open: false }),
          }, '✕'),
        ),
        store.error ? h('div', { className: 'opb-qerr' }, store.error) : null,
        store.items.length === 0
          ? h('div', { className: 'opb-qempty' }, '没有排队中的消息')
          : store.items.map((item) => {
              const at = typeof item.scheduledAt === 'string' ? Date.parse(item.scheduledAt) : NaN
              const when = Number.isNaN(at) ? item.scheduledAt : fmtClock(at)
              return h('div', { key: item.id, className: 'opb-qrow' },
                h('div', { className: 'opb-qtext' }, item.preview || '（无文字）'),
                h('div', { className: 'opb-qmeta' },
                  h('span', null, `排到 ${when}`),
                  item.newSession ? h('span', null, '新会话') : null,
                  item.amended ? h('span', null, '已补充') : null,
                  item.attachments ? h('span', null, '含附件') : null,
                  h('span', { className: 'opb-qactions' },
                    h('button', {
                      type: 'button',
                      className: 'opb-qcancel',
                      disabled: store.busyId === item.id,
                      title: '取出内容修改（任务和附件留在队列里）',
                      onClick: () => editOpen(item),
                    }, '修改'),
                    h('button', {
                      type: 'button',
                      className: 'opb-qcancel',
                      disabled: store.busyId === item.id,
                      onClick: () => cancel(item),
                    }, store.busyId === item.id ? '处理中…' : '取消'),
                  ),
                ),
              )
            }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try {
          if (ctx.locale && typeof ctx.locale.register === 'function') {
            ctx.locale.register(NS, 'zh', ZH)
            ctx.locale.register(NS, 'en', EN)
          }
          if (ctx.locale && typeof ctx.locale.bind === 'function') {
            translator = ctx.locale.bind(NS)
            translate = (key) => translator(key)
          }
        } catch {
          translate = null
        }

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'offpeak-switch',
          order: 5,
        }, OffPeakSwitch))

        // 弹层走 shell.overlay：输入框卡片可能有 overflow 裁切，放里面会被切掉。
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'offpeak-queue-panel',
          order: 200,
        }, OffPeakQueuePanel))
      },
    }
  },
})
