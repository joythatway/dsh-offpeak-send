// schedule 兼容层的自检：node test/schedule-api-test.mjs
//
// 这些假服务照着两代真实接口的行为写：参数形状不对时先「拒绝」，而不是假装成功。
// 重点是证明三件事——新版能用、旧版能用、真正的业务错误不会被当成版本问题吞掉。
import { createScheduleApi, isShapeError } from '../schedule-api.js'

let failed = 0
function check(name, actual, expected) {
  const pass = JSON.stringify(actual) === JSON.stringify(expected)
  if (!pass) {
    failed += 1
    console.error(`FAIL ${name}\n  actual   ${JSON.stringify(actual)}\n  expected ${JSON.stringify(expected)}`)
  } else {
    console.log(`ok   ${name}`)
  }
}

function bizError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

const AT = { date: '2026-11-12', time: '12:00:00', time_zone: 'Asia/Shanghai' }

/** 当前版本：create(request) / list({limit,offset}) / edit({id,action}) */
function v2Service(options = {}) {
  const rows = (options.rows || []).map((row) => ({ status: 'active', ...row }))
  const calls = { create: 0, list: 0, edit: 0, delete: 0 }
  return {
    calls,
    rows,
    async create(request) {
      calls.create += 1
      if (!request || typeof request !== 'object') throw bizError('invalid_rule', 'request must be an object')
      if (!request.timing || typeof request.timing !== 'object') {
        throw bizError('invalid_rule', 'timing must contain exactly kind and its matching selector.')
      }
      if (options.createError) throw options.createError
      const row = {
        id: `schedule-${calls.create}`,
        kind: 'at',
        title: request.title,
        prompt: request.prompt,
        scheduledAt: '2026-11-12T04:00:00.000Z',
        target: request.target,
        involvedSessionIds: [request.target.sessionId],
        status: 'active',
      }
      rows.push(row)
      return row
    },
    async list(request = {}) {
      calls.list += 1
      const offset = request.offset || 0
      const limit = Math.min(request.limit || 100, 500)
      return { items: rows.slice(offset, offset + limit), shown: limit, total: rows.length, limit, offset }
    },
    async edit(request) {
      calls.edit += 1
      const index = rows.findIndex((row) => row.id === request.id)
      if (index < 0) return { id: request.id, deleted: false, code: 'schedule_not_found' }
      if (request.action === 'delete') {
        rows.splice(index, 1)
        return { id: request.id, deleted: true }
      }
      rows[index] = { ...rows[index], ...request.patch }
      return rows[index]
    },
  }
}

/** 老版本：create(sessionId, spec) / list({sessionId}) / delete({sessionId,id}) */
function v1Service(options = {}) {
  const rows = (options.rows || []).map((row) => ({ ...row }))
  const calls = { create: 0, list: 0, edit: 0, delete: 0 }
  let created = 0
  return {
    calls,
    rows,
    async create(sessionId, spec) {
      calls.create += 1
      if (typeof sessionId !== 'string') throw new TypeError('sessionId must be a string')
      if (!spec || typeof spec !== 'object' || !spec.at) throw bizError('invalid_rule', 'at is required')
      if (options.createError) throw options.createError
      created += 1
      const row = {
        id: `task-${created}`,
        kind: 'at',
        title: spec.title,
        prompt: spec.prompt,
        scheduledAt: '2026-11-12T04:00:00.000Z',
        sessionId,
      }
      rows.push(row)
      return row
    },
    async list(request = {}) {
      calls.list += 1
      return rows.filter((row) => row.sessionId === request.sessionId)
    },
    async delete(request = {}) {
      calls.delete += 1
      const index = rows.findIndex((row) => row.id === request.id && row.sessionId === request.sessionId)
      if (index < 0) return { deleted: false }
      rows.splice(index, 1)
      return { deleted: true }
    },
  }
}

// ---------------------------------------------------------------- isShapeError

check('invalid_rule 算形状错', isShapeError(bizError('invalid_rule', 'timing must contain exactly kind')), true)
check('TypeError 算形状错', isShapeError(new TypeError('x is not a function')), true)
check('not_future 不算形状错', isShapeError(bizError('not_future', 'target is in the past')), false)
check('null 不算形状错', isShapeError(null), false)

// ---------------------------------------------------------------- 新版

{
  const service = v2Service()
  const api = createScheduleApi({ schedule: service })
  const entry = await api.create('sess-A', { title: '谷价发送 · 你好', prompt: '你好', at: AT })
  check('新版 create 成功', entry.id, 'schedule-1')
  check('新版 create 记下版本', api.mode, 'v2')
  check('新版 create 带上 target', service.rows[0].target, { kind: 'session', sessionId: 'sess-A' })
  check('新版 create 只调了 1 次', service.calls.create, 1)
}

{
  const service = v2Service({
    rows: [
      { id: 'a', title: '谷价发送 · A', prompt: 'A', scheduledAt: '2026-11-12T04:00:00.000Z', target: { kind: 'session', sessionId: 'sess-A' }, involvedSessionIds: ['sess-A'] },
      { id: 'b', title: '谷价发送 · B', prompt: 'B', scheduledAt: '2026-11-12T04:00:00.000Z', target: { kind: 'session', sessionId: 'sess-B' }, involvedSessionIds: ['sess-B'] },
    ],
  })
  const api = createScheduleApi({ schedule: service })
  const rows = await api.list('sess-A')
  check('新版 list 只返回本会话', rows.map((row) => row.id), ['a'])
}

{
  const rows = []
  for (let index = 0; index < 450; index += 1) {
    rows.push({ id: `r${index}`, title: '谷价发送 · x', prompt: 'x', scheduledAt: '2026-11-12T04:00:00.000Z', target: { kind: 'session', sessionId: 'sess-A' }, involvedSessionIds: ['sess-A'] })
  }
  const service = v2Service({ rows })
  const api = createScheduleApi({ schedule: service, pageLimit: 200 })
  const all = await api.list('sess-A')
  check('新版 list 会翻页', all.length, 450)
  check('新版 list 翻页次数', service.calls.list, 3)
}

{
  const service = v2Service({ rows: [{ id: 'a', title: '谷价发送 · A', prompt: 'A', scheduledAt: '2026-11-12T04:00:00.000Z', target: { kind: 'session', sessionId: 'sess-A' }, involvedSessionIds: ['sess-A'] }] })
  const api = createScheduleApi({ schedule: service })
  check('新版 remove 成功', await api.remove('sess-A', 'a'), { deleted: true, code: undefined })
  check('新版 remove 不存在的返回 not_found', (await api.remove('sess-A', 'a')).code, 'schedule_not_found')
}

{
  const service = v2Service({ rows: [{ id: 'a', title: '谷价发送 · A', prompt: 'A', scheduledAt: '2026-11-12T04:00:00.000Z', target: { kind: 'session', sessionId: 'sess-A' }, involvedSessionIds: ['sess-A'] }] })
  const api = createScheduleApi({ schedule: service })
  check('新版 update 成功', await api.update('sess-A', 'a', 'A 补充'), { updated: true, code: undefined })
  check('新版 update 改的是 prompt', service.rows[0].prompt, 'A 补充')
  check('新版 update 找不到时回 code', (await api.update('sess-A', 'zz', 'x')).code, 'schedule_not_found')
}

// ---------------------------------------------------------------- 旧版

{
  const service = v1Service()
  const api = createScheduleApi({ schedule: service })
  const entry = await api.create('sess-A', { title: '谷价发送 · 你好', prompt: '你好', at: AT })
  check('旧版 create 成功', entry.id, 'task-1')
  check('旧版 create 记下版本', api.mode, 'v1')
  check('旧版 create 第一次先用新版撞一次', service.calls.create, 2)
}

{
  const service = v1Service()
  const api = createScheduleApi({ schedule: service })
  await api.create('sess-A', { title: 't', prompt: 'p', at: AT })
  // 认出旧版以后不该再先用新版撞一次
  const before = service.calls.create
  await api.create('sess-A', { title: 't2', prompt: 'p2', at: AT })
  check('旧版第二次只调一次', service.calls.create - before, 1)
}

{
  const service = v1Service({
    rows: [
      { id: 'a', sessionId: 'sess-A', title: '谷价发送 · A', prompt: 'A', scheduledAt: '2026-11-12T04:00:00.000Z' },
      { id: 'b', sessionId: 'sess-B', title: '谷价发送 · B', prompt: 'B', scheduledAt: '2026-11-12T04:00:00.000Z' },
    ],
  })
  const api = createScheduleApi({ schedule: service })
  const rows = await api.list('sess-A')
  check('旧版 list 按会话过滤', rows.map((row) => row.id), ['a'])
  check('旧版 remove 成功', await api.remove('sess-A', 'a'), { deleted: true, code: undefined })
  check('旧版 remove 不存在的返回 not_found', (await api.remove('sess-A', 'zz')).code, 'schedule_not_found')
}

// ---------------------------------------------------------------- 不能吞业务错误

{
  const service = v2Service({ createError: bizError('not_future', 'target must be in the future') })
  const api = createScheduleApi({ schedule: service })
  let caught = null
  try {
    await api.create('sess-A', { title: 't', prompt: 'p', at: AT })
  } catch (error) {
    caught = error
  }
  check('业务错误原样抛出', caught && caught.code, 'not_future')
  check('业务错误不重试', service.calls.create, 1)
}

{
  const service = v1Service({ createError: bizError('subagent_session', 'target is a delegated child') })
  const api = createScheduleApi({ schedule: service })
  let caught = null
  try {
    await api.create('sess-A', { title: 't', prompt: 'p', at: AT })
  } catch (error) {
    caught = error
  }
  check('旧版业务错误原样抛出', caught && caught.code, 'subagent_session')
}

// ---------------------------------------------------------------- 写进去了但回包变了

{
  const calls = { create: 0 }
  const weird = {
    async create() {
      calls.create += 1
      return { ok: true } // 写成功了，但没有 id
    },
    async list() {
      return { items: [] }
    },
  }
  const api = createScheduleApi({ schedule: weird })
  let caught = null
  try {
    await api.create('sess-A', { title: 't', prompt: 'p', at: AT })
  } catch (error) {
    caught = error
  }
  check('回包不对时报错', caught && caught.name, 'BadResponse')
  check('回包不对时绝不重试', calls.create, 1)
}

// ---------------------------------------------------------------- 版本已知后的业务拒绝

{
  const service = v2Service({ createError: bizError('invalid_rule', 'target Session "nope" does not exist.') })
  const api = createScheduleApi({ schedule: service })
  await api.list('sess-A') // 先学会 v2
  let caught = null
  try {
    await api.create('sess-A', { title: 't', prompt: 'p', at: AT })
  } catch (error) {
    caught = error
  }
  check('已知版本后 invalid_rule 原样抛出', caught && caught.code, 'invalid_rule')
  check('已知版本后不拿老写法重试', service.calls.create, 1)
}

{
  const hybrid = {
    async create(request) {
      if (request && typeof request === 'object' && request.timing !== undefined) {
        throw bizError('invalid_rule', 'target Session "nope" does not exist.')
      }
      throw new TypeError('sessionId must be a string')
    },
  }
  const api = createScheduleApi({ schedule: hybrid })
  let caught = null
  try {
    await api.create('sess-A', { title: 't', prompt: 'p', at: AT })
  } catch (error) {
    caught = error
  }
  check('两代都失败时优先报有信息量的那条', caught && caught.code, 'invalid_rule')
}

// ---------------------------------------------------------------- 认不出来的服务

{
  const broken = { create: async () => { throw bizError('invalid_rule', 'unknown shape') }, list: async () => [], edit: async () => ({}) }
  const api = createScheduleApi({ schedule: broken })
  let caught = null
  try {
    await api.create('sess-A', { title: 't', prompt: 'p', at: AT })
  } catch (error) {
    caught = error
  }
  check('两代都不认时报错而不是静默成功', caught && caught.code, 'invalid_rule')
  check('两代都不认时不记版本', api.mode, null)
}

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
