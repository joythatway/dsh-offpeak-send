// 谷价时发送 — 宿主半
//
// DeepSeek 按峰谷两档计价：高峰为北京时间周一至周五 09:00–12:00、14:00–18:00
// （法定节假日除外），其余时间为空闲时段，价格为高峰的一半。
//
// 插件把输入框里的消息排进 Harness 的 schedule 服务，到下一个谷价窗口再投递
// 回同一个会话；带图的消息先把图片校验并落盘，投递内容里给出文件路径，由
// agent 到点读取。界面通过同源 JSON 路由（/api/offpeak-board/*）访问这些能力。

import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataPaths } from './paths.js'
import { createScheduleApi } from './schedule-api.js'
import { isPeak, localAt, offPeakStartAt, peakStartAt } from './window.js'

const nowMs = () => Date.now()


const PREFIX = '/api/offpeak-board'
// 带图片的消息走 base64，上限放宽；超出部分由客户端先截断。
const MAX_BODY = 24 * 1024 * 1024
const MAX_IMAGES = 12
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
// schedule.create 只接受未来时间；现在就是谷价时给一点点提前量，别让用户干等。
const MIN_LEAD_MS = 2000
// 同一窗口内每多一条，就往后挪这么多秒，用时间戳把「谁先发的」编码进去。
const ORDER_GAP_MS = 3000
// 本插件建的任务用固定标题前缀标记，排队面板靠它和其他提醒区分开。
const COMPOSE_TITLE = '谷价发送 · '

function scheduleErrorCode(error) {
  const code = error && typeof error === 'object' ? error.code : undefined
  return typeof code === 'string' ? code : 'schedule_failed'
}

/** Host 拒绝「投递到一个还不存在的会话」时的那条错误。 */
function isMissingSession(error) {
  const message = error && typeof error.message === 'string' ? error.message : ''
  return /target Session .* does not exist/i.test(message)
}

function describeScheduleError(error) {
  const code = scheduleErrorCode(error)
  const message = error && typeof error.message === 'string' ? error.message : String(error)
  switch (code) {
    case 'subagent_session':
      return '执行会话是子代理会话，投递无法送达，请换一个普通会话'
    case 'not_future':
      return '预定时间不在未来，请重试'
    case 'frequency_too_high':
      return '排得太密了，请减少同一时间的任务'
    case 'invalid_prompt':
      return '任务内容为空或过长'
    case 'schedule_not_found':
      return '这条提醒已经不在了，可能刚被取消'
    case 'invalid_rule':
    case 'invalid_input':
    case 'invalid_request':
    case 'schedule/input-invalid':
      // 新旧两代接口都试过还不行，基本就是 Harness 又改了定时服务的调用约定。
      return `定时服务不认这个请求（${message}）——Harness 升级可能改了接口，请反馈这条提示`
    default:
      return `${code}: ${message}`
  }
}

export const name = 'offpeak-board'
export const inject = ['webServer', 'schedule', 'attachments']

export function apply(ctx) {
  const outboxDir = join(dataPaths().dir, 'outbox')
  cleanupOutbox().catch(() => {})

  // 定时服务的调用约定会随 Harness 升级变化，这一层负责认版本、两边都兼容。
  const scheduleApi = createScheduleApi({
    schedule: ctx.schedule,
    logger: (line) => {
      try {
        ctx.logger?.info?.(`[offpeak-board] ${line}`)
      } catch {
        // 日志写不进去不影响排队
      }
    },
  })

  let chain = Promise.resolve()
  function serial(operation) {
    const next = chain.then(operation, operation)
    chain = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * 打字栏「谷价时发送」：当前已是谷价 → 让客户端立即正常发送；仍在峰价 → 排到下一个窗口。
   *
   * 带附件时：schedule 只能投递纯文本，所以先把图片校验并落盘到 outbox，
   * 投递的 prompt 里给出文件路径，到点由 agent 用 read_image 读取。
   * 空白会话（尚未产生任何轮次）在 Harness 里会被「新会话」复用，因此这类会话
   * 排队时改为到点新建一条对话，每条任务各自落进一个新会话。
   */
  async function sendLater(sessionId, text, images, options = {}) {
    const trimmed = String(text || '').trim()
    // 空白会话（还没开始过任何一轮）在 Harness 里点「新会话」会被复用，
    // 也就是说用户没法「再新开一个」。所以这种会话排队时改成到点新建会话，
    // 每条任务各自落进一个新对话。
    let fresh = options.newSession === true
    const cwd = typeof options.cwd === 'string' && options.cwd ? options.cwd : ''
    const supplied = Array.isArray(images) ? images : []
    const list = supplied.filter(isImagePart)

    if (!sessionId) return { ok: false, error: 'no_session' }
    // 有附件被静默丢掉是最坏的结果，宁可整条拒绝。
    if (list.length !== supplied.length) return { ok: false, error: 'bad_image_part', message: '有附件格式无法识别' }
    if (list.length > MAX_IMAGES) return { ok: false, error: 'too_many_images', message: `一次最多 ${MAX_IMAGES} 张` }
    if (!trimmed && list.length === 0) return { ok: false, error: 'empty' }
    if (trimmed.length > 8000) return { ok: false, error: 'too_long' }

    const now = nowMs()
    if (!isPeak(now)) {
      // 谷价：什么都不用存，客户端会走原生发送，附件保持原样。
      return { ok: true, immediate: true }
    }

    const rejected = await checkImages(list)
    if (rejected) return rejected

    const bundleId = `ob_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    let files = []
    if (list.length > 0) {
      try {
        files = await persistImages(bundleId, list)
      } catch (error) {
        return { ok: false, error: 'image_store_failed', message: String(error && error.message) }
      }
    }

    const title = `${COMPOSE_TITLE}${(trimmed || '附件').replace(/\s+/g, ' ').slice(0, 20)}`
    const newSessionTarget = () => ({ kind: 'new_once', create: cwd ? { cwd } : {} })
    // 排队要串行：两条同时进来时，后一条必须读到前一条刚占的位。
    const createTask = (target) => serial(async () => {
      const at = await nextSlot(sessionId, now)
      const spec = { title, prompt: buildComposePrompt(trimmed, files, fresh), at: localAt(at) }
      if (target) spec.target = target
      return scheduleApi.create(sessionId, spec)
    })

    try {
      let record
      try {
        record = await createTask(fresh ? newSessionTarget() : undefined)
      } catch (error) {
        // 会话还没落盘（刚打开的空白会话、或会话列表还没加载到）时，Host 会拒绝
        // 投递到它。改成到点新建会话，任务照样排上，用户拿到的是一条新对话。
        if (fresh || !isMissingSession(error)) throw error
        fresh = true
        record = await createTask(newSessionTarget())
      }
      return {
        ok: true,
        immediate: false,
        newSession: fresh,
        scheduledAt: record.scheduledAt,
        scheduleId: record.id,
        scheduleSessionId: sessionId,
        attachmentCount: files.length,
      }
    } catch (error) {
      await discardBundle(bundleId)
      return { ok: false, error: 'schedule_rejected', message: describeScheduleError(error) }
    }
  }

  /**
   * 「补充」：把这条消息追加进一条已经排好的任务，到点作为同一条消息投递。
   * 这样用户在空白新会话里先写 A、再补 B，A+B 会落在同一个新会话里，
   * 不用等谷价真的投递完再手动发 B。
   */
  async function appendLater(sessionId, id, text, images) {
    const trimmed = String(text || '').trim()
    const supplied = Array.isArray(images) ? images : []
    const list = supplied.filter(isImagePart)
    if (!sessionId || !id) return { ok: false, error: 'bad_request' }
    if (list.length !== supplied.length) return { ok: false, error: 'bad_image_part', message: '有附件格式无法识别' }
    if (list.length > MAX_IMAGES) return { ok: false, error: 'too_many_images', message: `一次最多 ${MAX_IMAGES} 张` }
    if (!trimmed && list.length === 0) return { ok: false, error: 'empty' }
    if (trimmed.length > 8000) return { ok: false, error: 'too_long' }

    const rejected = await checkImages(list)
    if (rejected) return rejected

    const now = nowMs()
    const bundleId = `ob_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    let files = []
    if (list.length > 0) {
      try {
        files = await persistImages(bundleId, list)
      } catch (error) {
        return { ok: false, error: 'image_store_failed', message: String(error && error.message) }
      }
    }

    try {
      const records = await scheduleApi.list(sessionId)
      const record = records.find((entry) => entry && entry.id === id)
      if (!record) {
        await discardBundle(bundleId)
        return { ok: false, error: 'not_found', message: '这条排队任务已经不在了' }
      }
      if (record.status && record.status !== 'active') {
        await discardBundle(bundleId)
        return { ok: false, error: 'not_active', message: '这条排队任务已经不在排队中了' }
      }
      const prompt = amendedPrompt(String(record.prompt || ''), trimmed, files)
      const outcome = await serial(() => scheduleApi.update(sessionId, id, prompt))
      if (!outcome || outcome.updated !== true) {
        await discardBundle(bundleId)
        return { ok: false, error: 'not_found', message: '这条排队任务已经不在了' }
      }
      return { ok: true, scheduleId: id, attachmentCount: files.length }
    } catch (error) {
      await discardBundle(bundleId)
      return { ok: false, error: 'append_failed', message: describeScheduleError(error) }
    }
  }

  /** 校验图片（宿主自己的规则），失败时返回错误对象，成功返回 null。 */
  async function checkImages(list) {
    for (const image of list) {
      try {
        await ctx.attachments.validateImage({
          data: Buffer.from(image.data, 'base64'),
          mediaType: image.mediaType,
        })
      } catch (error) {
        const reason = error && error.code ? error.code : 'invalid'
        return { ok: false, error: 'image_rejected', message: `附件被拒绝：${reason}` }
      }
    }
    return null
  }

  /** 把「补充」拼进原投递内容：原话在前，补充在后，附件路径各归各的。 */
  function amendedPrompt(previous, text, files) {
    const body = text || '（这条消息只有附件，没有文字）'
    const parts = [previous, '', '用户补充：', body]
    if (files.length > 0) {
      parts.push(
        '',
        `补充里还带了 ${files.length} 个附件，已保存到本机。回答前先用 read_image 逐个看：`,
        ...files.map((file) => `- ${file}`),
      )
    }
    return parts.join('\n')
  }

  /**
   * 给这一条算一个不早于窗口起点的时刻，并且接在同一窗口里已有提醒的后面。
   * schedule 只保证按 scheduledAt 升序投递，时间戳相同的行顺序是随机的——
   * 所以同一个整点排多条会乱序，必须错开几秒才能保证先进先出。
   */
  async function nextSlot(sessionId, now) {
    const windowStart = offPeakStartAt(now)
    let at = Math.max(windowStart, now + MIN_LEAD_MS)
    try {
      const records = await scheduleApi.list(sessionId)
      const windowEnd = peakStartAt(windowStart) || windowStart + 24 * 60 * 60 * 1000
      let latest = 0
      for (const record of records) {
        const raw = record && record.scheduledAt
        const time = typeof raw === 'number' ? raw : Date.parse(raw)
        if (!Number.isFinite(time)) continue
        if (time < windowStart || time >= windowEnd) continue
        if (time > latest) latest = time
      }
      if (latest > 0) at = Math.max(at, latest + ORDER_GAP_MS)
    } catch {
      // 读不到已有提醒就按窗口起点排，顺序退化成服务端默认
    }
    return at
  }

  function isImagePart(value) {
    if (!value || typeof value !== 'object') return false
    if (typeof value.data !== 'string' || value.data.length === 0) return false
    return IMAGE_TYPES.includes(value.mediaType)
  }

  /** 排队面板：列出本会话还在等谷价的消息（只认本插件建的任务）。 */
  async function listQueued(sessionId) {
    if (!sessionId) return { ok: false, error: 'no_session' }
    let records
    try {
      records = await scheduleApi.list(sessionId)
    } catch (error) {
      return { ok: false, error: 'list_failed', message: String(error && error.message) }
    }
    const items = (Array.isArray(records) ? records : [])
      // 新版列表是 Host 全量，别把已经跑完/暂停的任务算进队列。
      .filter((record) => !record || record.status === undefined || record.status === 'active')
      .filter((record) => record && typeof record.title === 'string' && record.title.startsWith(COMPOSE_TITLE))
      .map((record) => {
        const prompt = String(record.prompt || '')
        const at = Date.parse(record.scheduledAt)
        return {
          id: record.id,
          at: Number.isFinite(at) ? at : 0,
          scheduledAt: typeof record.scheduledAt === 'string' ? record.scheduledAt : '',
          preview: previewOf(prompt),
          attachments: prompt.includes('个附件'),
          // 到点新建会话的任务：面板上标出来，用户知道它会长成一条新对话
          newSession: Boolean(record.target && record.target.kind === 'new_once'),
          // 被「补充」过的任务：面板上标一下，免得以为内容丢了
          amended: prompt.includes('用户补充：'),
        }
      })
      .sort((a, b) => a.at - b.at)
      .map(({ at, ...rest }) => rest)
    return { ok: true, items }
  }

  /**
   * 「修改」第一步：把一条排队任务的原文取出来交给输入框。
   * 只读——任务继续留在队列里、附件目录也不动，所以用户改不完也不会丢东西。
   */
  async function loadQueued(sessionId, id) {
    if (!sessionId || !id) return { ok: false, error: 'bad_request' }
    let record = null
    try {
      const records = await scheduleApi.list(sessionId)
      record = (Array.isArray(records) ? records : []).find((entry) => entry && entry.id === id) || null
    } catch (error) {
      return { ok: false, error: 'list_failed', message: String(error && error.message) }
    }
    if (!record) return { ok: false, error: 'not_found', message: '这条排队任务已经不在了' }
    const prompt = String(record.prompt || '')
    return {
      ok: true,
      id,
      text: userTextOf(prompt),
      attachments: countAttachments(prompt),
    }
  }

  /**
   * 「修改」第二步：把改好的文字写回那条任务。
   * 投递内容里的附件段原样保留——截图过了那一刻就复现不了，不能因为改字就丢；
   * 用户在编辑时新加的附件会再接一段。
   */
  async function updateQueued(sessionId, id, text, images) {
    const trimmed = String(text || '').trim()
    const supplied = Array.isArray(images) ? images : []
    const list = supplied.filter(isImagePart)
    if (!sessionId || !id) return { ok: false, error: 'bad_request' }
    if (list.length !== supplied.length) return { ok: false, error: 'bad_image_part', message: '有附件格式无法识别' }
    if (list.length > MAX_IMAGES) return { ok: false, error: 'too_many_images', message: `一次最多 ${MAX_IMAGES} 张` }
    if (trimmed.length > 8000) return { ok: false, error: 'too_long' }

    const rejected = await checkImages(list)
    if (rejected) return rejected

    const now = nowMs()
    const bundleId = `ob_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    let files = []
    if (list.length > 0) {
      try {
        files = await persistImages(bundleId, list)
      } catch (error) {
        return { ok: false, error: 'image_store_failed', message: String(error && error.message) }
      }
    }

    try {
      const records = await scheduleApi.list(sessionId)
      const record = records.find((entry) => entry && entry.id === id)
      if (!record) {
        await discardBundle(bundleId)
        return { ok: false, error: 'not_found', message: '这条排队任务已经不在了' }
      }
      const previous = String(record.prompt || '')
      const prompt = promptWithText(previous, trimmed, files)
      const outcome = await serial(() => scheduleApi.update(sessionId, id, prompt))
      if (!outcome || outcome.updated !== true) {
        await discardBundle(bundleId)
        return { ok: false, error: 'not_found', message: '这条排队任务已经不在了' }
      }
      return { ok: true, scheduleId: id, attachments: countAttachments(prompt) }
    } catch (error) {
      await discardBundle(bundleId)
      return { ok: false, error: 'update_failed', message: describeScheduleError(error) }
    }
  }

  /** 投递内容里的附件段：从「还带了 N 个附件」那句开始到结尾。 */
  function attachmentBlockOf(prompt) {
    const match = /\n*\n?(?:同一条消息|这条消息|补充里|这次)还?带了 \d+ 个附件[\s\S]*$/.exec(String(prompt || ''))
    return match ? match[0] : ''
  }

  function countAttachments(prompt) {
    const match = /(?:同一条消息|这条消息|补充里|这次)还?带了 (\d+) 个附件/.exec(String(prompt || ''))
    return match ? Number(match[1]) : 0
  }

  /** 用新文字重组投递内容：抬头 + 新文字 + 原来的附件段（+ 新加的附件段）。 */
  function promptWithText(prompt, text, extraFiles) {
    const source = String(prompt || '')
    const header = /^【谷价发送】[\s\S]*?\n用户的话：\n/.exec(source)
    const preserved = attachmentBlockOf(source)
    const parts = [`${header ? header[0] : ''}${text}`]
    if (preserved) parts.push(preserved)
    if (extraFiles.length > 0) {
      parts.push(
        `\n\n这次还带了 ${extraFiles.length} 个附件，已保存到本机。回答前先用 read_image 逐个看：`,
        ...extraFiles.map((file) => `- ${file}`),
      )
    }
    return parts.join('')
  }

  async function cancelQueued(sessionId, id) {
    if (!sessionId || !id) return { ok: false, error: 'bad_request' }
    let bundle = null
    try {
      const records = await scheduleApi.list(sessionId)
      const record = (Array.isArray(records) ? records : []).find((entry) => entry && entry.id === id)
      if (record) bundle = bundleOf(record.prompt)
    } catch {
      // 读不到就去删，删失败会如实返回
    }
    try {
      const result = await scheduleApi.remove(sessionId, id)
      if (bundle) await discardBundle(bundle)
      if (result && result.code === 'schedule_not_found') {
        return { ok: false, error: 'not_found', message: '这条提醒已经不在了' }
      }
      return { ok: true, deleted: Boolean(result && result.deleted) }
    } catch (error) {
      return { ok: false, error: 'delete_failed', message: String(error && error.message) }
    }
  }

  /**
   * 把投递内容还原成用户当初写的那段话，给「修改」用：
   * 去掉【谷价发送】抬头、去掉附件路径段，补充段之间用空行接起来。
   */
  function userTextOf(prompt) {
    let text = String(prompt || '')
    const block = attachmentBlockOf(text)
    if (block) text = text.slice(0, text.length - block.length)
    text = text.replace(/^【谷价发送】[\s\S]*?\n用户的话：\n/, '')
    text = text.replace(/\n\n用户补充：\n/g, '\n\n')
    return text.trim()
  }

  /** 从投递内容里还原用户原文，给面板做预览。 */
  function previewOf(prompt) {
    const marker = '用户的话：\n'
    const index = prompt.indexOf(marker)
    if (index < 0) return prompt.replace(/\s+/g, ' ').slice(0, 160)
    const rest = prompt.slice(index + marker.length)
    const end = rest.indexOf('\n\n')
    return (end < 0 ? rest : rest.slice(0, end)).replace(/\s+/g, ' ').slice(0, 160)
  }

  /** 从投递内容里认回附件目录名，取消时顺手把图片删掉。 */
  function bundleOf(prompt) {
    const match = /\/outbox\/([A-Za-z0-9_-]+)\//.exec(String(prompt || ''))
    return match ? match[1] : null
  }

  async function persistImages(bundleId, images) {
    const dir = join(outboxDir, bundleId)
    await mkdir(dir, { recursive: true })
    const written = []
    for (const [index, image] of images.entries()) {
      const file = join(dir, `${index}.${IMAGE_EXT[image.mediaType] || 'img'}`)
      await writeFile(file, Buffer.from(image.data, 'base64'))
      written.push(file)
    }
    return written
  }

  async function discardBundle(bundleId) {
    try {
      await rm(join(outboxDir, bundleId), { recursive: true, force: true })
    } catch {
      // 清不掉就算了，cleanupOutbox 之后会再收一次
    }
  }

  /**
   * 投递时给 agent 的 prompt：原话 + 附件路径。
   * 到点要新建会话时，Harness 会拿这第一句话当会话标题，所以不再加「【谷价发送】」
   * 前缀，原话直接送进去，新会话看起来才像用户自己开的。
   */
  function buildComposePrompt(text, files, fresh = false) {
    const body = text || '（这条消息只有附件，没有文字）'
    if (fresh) {
      if (files.length === 0) return body
      return [
        body,
        '',
        `这条消息带了 ${files.length} 个附件，已保存到本机。回答前先用 read_image 逐个看：`,
        ...files.map((file) => `- ${file}`),
      ].join('\n')
    }
    if (files.length === 0) return body
    return [
      '【谷价发送】用户在峰价时段留下这条消息，现在到达谷价时段，原样送达：',
      '',
      '用户的话：',
      body,
      '',
      `同一条消息还带了 ${files.length} 个附件，已保存到本机。回答前先用 read_image 逐个看：`,
      ...files.map((file) => `- ${file}`),
    ].join('\n')
  }

  /** 清掉两周前的附件目录；被删的提醒不会自己回收文件，只能靠这个兜底。 */
  async function cleanupOutbox() {
    let entries = []
    try {
      entries = await readdir(outboxDir)
    } catch {
      return
    }
    const cutoff = nowMs() - 14 * 24 * 60 * 60 * 1000
    for (const name of entries) {
      const target = join(outboxDir, name)
      try {
        const info = await stat(target)
        if (info.mtimeMs < cutoff) await rm(target, { recursive: true, force: true })
      } catch {
        // 单个目录失败不影响其他清理
      }
    }
  }

  // ---------------------------------------------------------------- HTTP API

  function send(res, status, payload) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  async function readJson(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BODY) throw new Error('body_too_large')
      chunks.push(chunk)
    }
    if (chunks.length === 0) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  async function handler(req, res) {
    // webServer 注册的路由不会自动获得 Harness 的 Host/Origin 与浏览器登录态检查，
    // 这里显式复用 connection 服务；宿主未提供该服务时退回同源检查。
    let rejection
    try {
      rejection = ctx.get('connection')?.requestRejection?.(req)
    } catch {
      send(res, 500, { ok: false, error: 'internal' })
      return
    }
    if (rejection !== undefined) {
      send(res, rejection, { ok: false, error: 'forbidden' })
      return
    }
    const site = req.headers['sec-fetch-site']
    if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
      send(res, 403, { ok: false, error: 'cross_site' })
      return
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const route = url.pathname.slice(PREFIX.length) || '/'
    const method = req.method || 'GET'

    try {
      if (method === 'GET' && route === '/queue') {
        send(res, 200, await listQueued(url.searchParams.get('sessionId') || ''))
        return
      }
      if (method !== 'POST') {
        send(res, 405, { ok: false, error: 'method_not_allowed' })
        return
      }

      const body = await readJson(req)
      switch (route) {
        case '/send':
          send(res, 200, await sendLater(body.sessionId, body.text, body.images, {
            newSession: body.newSession,
            cwd: body.cwd,
          }))
          return
        case '/append':
          send(res, 200, await appendLater(body.sessionId, String(body.id || ''), body.text, body.images))
          return
        case '/load':
          send(res, 200, await loadQueued(body.sessionId, String(body.id || '')))
          return
        case '/update':
          send(res, 200, await updateQueued(body.sessionId, String(body.id || ''), body.text, body.images))
          return
        case '/cancel':
          send(res, 200, await cancelQueued(body.sessionId, String(body.id || '')))
          return
        default:
          send(res, 404, { ok: false, error: 'not_found' })
      }
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      send(res, 500, { ok: false, error: 'internal', message })
    }
  }

  ctx.effect(() =>
    ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler }),
  )
}
