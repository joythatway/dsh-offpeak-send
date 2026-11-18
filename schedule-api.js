// schedule 服务的兼容层
//
// DSH 改版时把定时服务的调用约定整个换了一代（2026-11 的更新）：
//
//   旧版（插件最初按这个写的）                  新版（当前）
//   create(sessionId, { title, prompt, at })   create({ title, prompt, timing, target })
//   list({ sessionId }) -> Task[]              list({ limit, offset }) -> { items, total, … }
//   delete({ sessionId, id })                  edit({ id, action: 'delete' })
//
// 插件拿不到「我跑在哪个 DSH 版本上」，只能按形状认：先按新版试，只有错误看起来
// 是「参数形状不对」才退回旧版。真正的业务错误（时间不在未来、目标是子代理会话…）
// 直接抛出——绝不重试、绝不吞掉，否则用户会看到「排好了」但其实没排。
// 认出来的那一代记在 mode 上，后面的调用直接走对的路，不再每次先失败一次。

const V2 = 'v2'
const V1 = 'v1'

/** 这些 code 表示「调用形状不对」，而不是业务被拒绝。 */
const SHAPE_CODES = new Set([
  'invalid_rule',
  'invalid_input',
  'invalid_request',
  'invalid_params',
  'schedule/input-invalid',
  'schedule_input_invalid',
])

/**
 * 决定性地说明「这一代接口不认这种调用」：类型错、方法不存在、参数结构不符。
 * 业务拒绝（时间不在未来、目标会话不存在）不算。
 */
export function isSignatureError(error) {
  if (!error || typeof error !== 'object') return false
  if (error instanceof TypeError) return true
  const message = typeof error.message === 'string' ? error.message : ''
  return /must contain exactly|is not a function|Cannot read|Cannot destructure/i.test(message)
}

/** 形状不对的样子：结构性错误，或者参数校验失败。 */
export function isShapeError(error) {
  if (!error || typeof error !== 'object') return false
  if (isSignatureError(error)) return true
  return typeof error.code === 'string' && SHAPE_CODES.has(error.code)
}

/**
 * 服务已经收下请求、但返回的东西不是我们认识的样子。
 * 这不是「接口换代」，是「已经写进去了但回包变了」——绝不能再拿另一种形状重试，
 * 否则同一条消息会被排两次。
 */
class BadResponse extends Error {
  constructor(message) {
    super(message)
    this.name = 'BadResponse'
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 新版记录归属于哪个会话：投递目标，或者「被通知过变化」的会话列表。
 * 旧版 list 本身就是按会话查的，不需要这一层过滤。
 */
function belongsTo(row, sessionId) {
  if (!isRecord(row) || !sessionId) return false
  if (isRecord(row.target) && row.target.sessionId === sessionId) return true
  return Array.isArray(row.involvedSessionIds) && row.involvedSessionIds.includes(sessionId)
}

/**
 * @param options.schedule - ctx.schedule
 * @param options.logger - 日志回调，只在认出版本变化时叫一次
 * @param options.pageLimit - 新版分页大小
 * @param options.maxPages - 最多翻几页，防止 Host 任务特别多时把列表拖死
 */
export function createScheduleApi(options = {}) {
  const schedule = options.schedule
  if (!schedule || typeof schedule !== 'object') throw new TypeError('schedule-api: schedule service is required')
  const log = typeof options.logger === 'function' ? options.logger : () => {}
  const pageLimit = Number.isSafeInteger(options.pageLimit) && options.pageLimit > 0 ? options.pageLimit : 200
  const maxPages = Number.isSafeInteger(options.maxPages) && options.maxPages > 0 ? options.maxPages : 25

  let mode = null

  function note(next) {
    if (mode === next) return
    mode = next
    log(`schedule api: ${next}`)
  }

  /** 先试当前认识的版本；形状不对才换另一条，而且只换一次。 */
  async function attempt(v2, v1) {
    const order = mode === V1 ? [[V1, v1], [V2, v2]] : [[V2, v2], [V1, v1]]
    let firstError = null
    let lastError = null
    for (const [name, run] of order) {
      try {
        const value = await run()
        note(name)
        return value
      } catch (error) {
        if (!isShapeError(error)) throw error
        // 版本已经认定了：只有结构性错误才可能是「又换代了」，其余（invalid_rule）
        // 是业务拒绝，必须原样抛出去，别拿另一种写法再试一遍。
        if (mode !== null && !isSignatureError(error)) throw error
        if (firstError === null) firstError = error
        lastError = error
      }
    }
    // 两条都失败时，优先抛「有信息量」的那条：另一条只是在抱怨参数形状。
    if (lastError !== null && firstError !== null && isSignatureError(lastError) && !isSignatureError(firstError)) {
      throw firstError
    }
    throw lastError
  }

  return {
    /** 'v2' | 'v1' | null（还没成功调过一次）。 */
    get mode() {
      return mode
    },

    /**
     * 建一条定时任务；spec = { title, prompt, at, target? }，at 是 LocalAtInput。
     * 不传 target 就是投递到给定会话；传 { kind:'new_once' } 则到点由 Host 新建会话。
     * 第二个参数是 actorSessionId：到点新建会话时 target.sessionId 是预留的新 id，
     * 只有把当前会话记进 involvedSessionIds，排队面板才认得出这条任务属于它。
     */
    create(sessionId, spec) {
      const target = isRecord(spec.target) ? spec.target : { kind: 'session', sessionId }
      return attempt(
        async () => {
          const entry = await schedule.create({
            title: spec.title,
            prompt: spec.prompt,
            timing: { kind: 'at', at: spec.at },
            target,
          }, sessionId)
          if (!isRecord(entry) || typeof entry.id !== 'string') {
            throw new BadResponse('schedule.create did not return a task entry')
          }
          return entry
        },
        async () => {
          const entry = await schedule.create(sessionId, { title: spec.title, prompt: spec.prompt, at: spec.at })
          if (!isRecord(entry) || typeof entry.id !== 'string') {
            throw new BadResponse('schedule.create did not return a task entry')
          }
          return entry
        },
      )
    },

    /** 列出某个会话的定时任务（新版拉全量再按会话筛，旧版本来就是按会话查）。 */
    list(sessionId) {
      return attempt(
        async () => {
          const rows = []
          for (let page = 0, offset = 0; page < maxPages; page += 1, offset += pageLimit) {
            const result = await schedule.list({ limit: pageLimit, offset })
            // 返回数组说明对面是旧版，别把旧结果当新版用。
            if (!isRecord(result) || !Array.isArray(result.items)) {
              throw new TypeError('schedule.list did not return a page')
            }
            rows.push(...result.items)
            const total = Number.isSafeInteger(result.total) ? result.total : rows.length
            if (result.items.length === 0 || rows.length >= total) break
          }
          return rows.filter((row) => belongsTo(row, sessionId))
        },
        async () => {
          const result = await schedule.list({ sessionId })
          if (!Array.isArray(result)) throw new TypeError('schedule.list did not return an array')
          return result
        },
      )
    },

    /** 改一条定时任务的投递内容（「补充」用）；返回 { updated, code }。 */
    update(sessionId, id, prompt) {
      return attempt(
        async () => {
          const result = await schedule.edit({ id, action: 'update', patch: { prompt } }, sessionId)
          if (!isRecord(result)) throw new BadResponse('schedule.edit did not return a task entry')
          if (typeof result.code === 'string') return { updated: false, code: result.code }
          if (typeof result.id !== 'string') throw new BadResponse('schedule.edit did not return a task entry')
          return { updated: true, code: undefined }
        },
        async () => {
          // 旧版没有可靠的「改内容」入口，直接报不认，让上层退化成新建一条
          throw new TypeError('schedule edit is not available on this schedule api')
        },
      )
    },

    /** 删掉一条定时任务；返回 { deleted, code }，任务本来就不在了是正常结果而不是异常。 */
    remove(sessionId, id) {
      return attempt(
        async () => {
          const result = await schedule.edit({ id, action: 'delete' })
          if (!isRecord(result) || !('deleted' in result || 'code' in result)) {
            throw new BadResponse('schedule.edit did not return a delete result')
          }
          return { deleted: result.deleted === true, code: typeof result.code === 'string' ? result.code : undefined }
        },
        async () => {
          const result = await schedule.delete({ sessionId, id })
          if (Array.isArray(result)) throw new TypeError('schedule.delete returned an array')
          if (!isRecord(result)) return { deleted: true, code: undefined }
          if (result.deleted === false) return { deleted: false, code: 'schedule_not_found' }
          return { deleted: result.deleted !== false, code: typeof result.code === 'string' ? result.code : undefined }
        },
      )
    },
  }
}
