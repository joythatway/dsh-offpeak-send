// 宿主半的端到端自检：node test/host-test.mjs
//
// 用假的 ctx 把 apply() 挂起来，再用假请求走一遍 HTTP 路由。重点验三件事：
//   1. 空白会话排队 → 任务目标是 new_once（到点由 Host 新建会话）
//   2. 普通会话排队 → 任务目标是当前会话
//   3. 谷价时段 → 直接让客户端原生发送，不建任务
// 时间用 stub 的 Date.now() 控制，跑测试不挑钟点。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const profileDir = await mkdtemp(join(tmpdir(), 'offpeak-host-test-'))
process.env.DSH_PROFILE_DIR = profileDir

const { apply } = await import('../index.js')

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

const PEAK = Date.parse('2026-11-18T10:00:00+08:00') // 周三 10:00，高峰期
const VALLEY = Date.parse('2026-11-18T20:00:00+08:00') // 周三 20:00，谷价

const realNow = Date.now

/** 起一个假宿主：记录 schedule 调用，抓出路由处理器。 */
function startHost() {
  const created = []
  const schedule = {
    async create(request, actorSessionId) {
      created.push({ request, actorSessionId })
      return { id: `schedule-${created.length}`, kind: 'at', title: request.title, prompt: request.prompt, scheduledAt: '2026-11-18T04:00:00.000Z' }
    },
    async list() {
      return { items: [], shown: 0, total: 0, limit: 200, offset: 0 }
    },
    async edit() {
      return { id: 'x', deleted: true }
    },
  }
  let handler = null
  const ctx = {
    schedule,
    attachments: { async validateImage() {} },
    logger: { info() {}, warn() {}, error() {} },
    get() { return undefined },
    webServer: {
      register(options) {
        handler = options.handler
        return () => { handler = null }
      },
    },
    effect(factory) {
      const dispose = factory()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }
  apply(ctx)
  return { created, handler }
}

/** 走一次 POST 路由，返回解析后的 JSON。 */
async function post(handler, route, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  const req = {
    method: 'POST',
    url: `/api/offpeak-board${route}`,
    headers: { 'sec-fetch-site': 'same-origin' },
    async *[Symbol.asyncIterator]() {
      yield payload
    },
  }
  let text = ''
  const res = {
    writeHead() {},
    end(chunk) { text += chunk || '' },
  }
  await handler(req, res)
  return JSON.parse(text)
}

// ---------------------------------------------------------------- 高峰期

Date.now = () => PEAK
{
  const { created, handler } = startHost()
  const result = await post(handler, '/send', {
    sessionId: 'session-blank',
    text: '帮我总结这本书',
    images: [],
    newSession: true,
    cwd: '/tmp/example-workspace',
  })
  check('空白会话：排队成功', result.ok, true)
  check('空白会话：目标是 new_once', created[0].request.target, {
    kind: 'new_once',
    create: { cwd: '/tmp/example-workspace' },
  })
  check('空白会话：记下动作会话', created[0].actorSessionId, 'session-blank')
  check('空白会话：投递内容就是原话', created[0].request.prompt, '帮我总结这本书')
  check('空白会话：标题带前缀', created[0].request.title.startsWith('谷价发送 · '), true)
  check('空白会话：返回排期时间', result.scheduledAt, '2026-11-18T04:00:00.000Z')
  check('空白会话：不是立即发送', result.immediate, false)
}

{
  const { created, handler } = startHost()
  await post(handler, '/send', {
    sessionId: 'session-real',
    text: '继续上次的话题',
    images: [],
    newSession: false,
    cwd: '/tmp/example-workspace',
  })
  check('普通会话：目标是当前会话', created[0].request.target, { kind: 'session', sessionId: 'session-real' })
  check('普通会话：投递内容就是原话', created[0].request.prompt, '继续上次的话题')
}

{
  const { created, handler } = startHost()
  const result = await post(handler, '/send', { sessionId: 'session-real', text: '   ', images: [] })
  check('空内容被拒绝', result.error, 'empty')
  check('空内容不建任务', created.length, 0)
}

// 会话还没落盘时（空白会话、或列表还没加载到），Host 会拒绝投递到它；
// 插件要自动改判成「到点新建会话」，而不是把错误丢给用户。
Date.now = () => PEAK
{
  const created = []
  const schedule = {
    async create(request, actorSessionId) {
      created.push({ request, actorSessionId })
      if (!request || typeof request !== 'object' || request.timing === undefined) {
        const error = new Error('timing must contain exactly kind and its matching selector.')
        error.code = 'invalid_rule'
        throw error
      }
      const target = request.target
      if (target && target.kind === 'session') {
        const error = new Error(`target Session "${target.sessionId}" does not exist.`)
        error.code = 'invalid_rule'
        throw error
      }
      return { id: `schedule-${created.length}`, kind: 'at', title: request.title, prompt: request.prompt, scheduledAt: '2026-11-18T04:00:00.000Z' }
    },
    async list() { return { items: [], shown: 0, total: 0, limit: 200, offset: 0 } },
    async edit() { return { id: 'x', deleted: true } },
  }
  let handler = null
  apply({
    schedule,
    attachments: { async validateImage() {} },
    logger: { info() {}, warn() {}, error() {} },
    get() { return undefined },
    webServer: { register(options) { handler = options.handler; return () => {} } },
    effect(factory) { factory(); return () => {} },
  })
  const result = await post(handler, '/send', { sessionId: 'session-unknown', text: '会话还没落盘', images: [] })
  check('会话不存在：自动改判后仍然成功', result.ok, true)
  check('会话不存在：最终目标是 new_once', created[1].request.target.kind, 'new_once')
  check('会话不存在：回包标了 newSession', result.newSession, true)
}

// 「补充」：把新消息追加进一条已排好的任务，而不是另建一条
Date.now = () => PEAK
{
  const edits = []
  const schedule = {
    async create() { throw new Error('补充不应该新建任务') },
    async list() {
      return {
        items: [{
          id: 'schedule-1',
          title: '谷价发送 · 任务A',
          prompt: '任务A',
          scheduledAt: '2026-11-19T04:00:00.000Z',
          target: { kind: 'new_once', sessionId: 'session-reserved' },
          involvedSessionIds: ['session-blank'],
          status: 'active',
        }],
        shown: 1, total: 1, limit: 200, offset: 0,
      }
    },
    async edit(request) {
      edits.push(request)
      return { id: request.id, kind: 'at', title: '谷价发送 · 任务A', prompt: request.patch.prompt, scheduledAt: '2026-11-19T04:00:00.000Z' }
    },
  }
  let handler = null
  apply({
    schedule,
    attachments: { async validateImage() {} },
    logger: { info() {}, warn() {}, error() {} },
    get() { return undefined },
    webServer: { register(options) { handler = options.register ? options.handler : options.handler; return () => {} } },
    effect(factory) { factory(); return () => {} },
  })
  const result = await post(handler, '/append', { sessionId: 'session-blank', id: 'schedule-1', text: '补充：要用中文回答' })
  check('补充：成功', result.ok, true)
  check('补充：没有新建任务', result.scheduleId, 'schedule-1')
  check('补充：走的是改内容', edits.length, 1)
  check('补充：动作是 update', edits[0].action, 'update')
  check('补充：原话保留在前', edits[0].patch.prompt.startsWith('任务A'), true)
  check('补充：补充内容拼在后面', edits[0].patch.prompt.includes('用户补充：\n补充：要用中文回答'), true)

  const missing = await post(handler, '/append', { sessionId: 'session-blank', id: 'schedule-404', text: '补充' })
  check('补充：任务不存在时报 not_found', missing.error, 'not_found')
}

// 「修改」第一步：只读取回原文，任务和附件都不能动
Date.now = () => PEAK
{
  const cases = [
    { name: '普通任务', prompt: '任务A', expect: '任务A', attachments: 0 },
    {
      name: '带附件任务',
      prompt: '任务B\n\n同一条消息还带了 2 个附件，已保存到本机。回答前先用 read_image 逐个看：\n- /tmp/outbox/ob_1/0.png\n- /tmp/outbox/ob_1/1.png',
      expect: '任务B',
      attachments: 2,
    },
    { name: '补充过的任务', prompt: '任务A\n\n用户补充：\n补充B', expect: '任务A\n\n补充B', attachments: 0 },
  ]
  for (const item of cases) {
    const touched = []
    const schedule = {
      async create() { throw new Error('取回不应该新建任务') },
      async list() {
        return {
          items: [{ id: 'schedule-1', title: '谷价发送 · 任务A', prompt: item.prompt, scheduledAt: '2026-11-19T04:00:00.000Z', target: { kind: 'new_once', sessionId: 'session-r' }, involvedSessionIds: ['session-blank'], status: 'active' }],
          shown: 1, total: 1, limit: 200, offset: 0,
        }
      },
      async edit(request) { touched.push(request); return { id: request.id, deleted: true } },
    }
    let handler = null
    apply({
      schedule,
      attachments: { async validateImage() {} },
      logger: { info() {}, warn() {}, error() {} },
      get() { return undefined },
      webServer: { register(options) { handler = options.handler; return () => {} } },
      effect(factory) { factory(); return () => {} },
    })
    const result = await post(handler, '/load', { sessionId: 'session-blank', id: 'schedule-1' })
    check(`取回（${item.name}）：还原原文`, result.text, item.expect)
    check(`取回（${item.name}）：附件数`, result.attachments, item.attachments)
    check(`取回（${item.name}）：任务没被改动`, touched.length, 0)
  }

  const empty = { async list() { return { items: [], shown: 0, total: 0, limit: 200, offset: 0 } }, async edit() { throw new Error('不该写') }, async create() {} }
  let handler2 = null
  apply({
    schedule: empty,
    attachments: { async validateImage() {} },
    logger: { info() {}, warn() {}, error() {} },
    get() { return undefined },
    webServer: { register(options) { handler2 = options.handler; return () => {} } },
    effect(factory) { factory(); return () => {} },
  })
  const missing = await post(handler2, '/load', { sessionId: 'session-blank', id: 'schedule-404' })
  check('取回：任务不存在时报 not_found', missing.error, 'not_found')
}

// 「修改」第二步：改文字，附件段必须原样留着
Date.now = () => PEAK
{
  const edits = []
  const original = '任务B\n\n同一条消息还带了 1 个附件，已保存到本机。回答前先用 read_image 逐个看：\n- /tmp/outbox/ob_1/0.png'
  const schedule = {
    async create() { throw new Error('修改不应该新建任务') },
    async list() {
      return {
        items: [{ id: 'schedule-1', title: '谷价发送 · 任务B', prompt: original, scheduledAt: '2026-11-19T04:00:00.000Z', target: { kind: 'new_once', sessionId: 'session-r' }, involvedSessionIds: ['session-blank'], status: 'active' }],
        shown: 1, total: 1, limit: 200, offset: 0,
      }
    },
    async edit(request) { edits.push(request); return { id: request.id, prompt: request.patch.prompt } },
  }
  let handler = null
  apply({
    schedule,
    attachments: { async validateImage() {} },
    logger: { info() {}, warn() {}, error() {} },
    get() { return undefined },
    webServer: { register(options) { handler = options.handler; return () => {} } },
    effect(factory) { factory(); return () => {} },
  })
  const result = await post(handler, '/update', { sessionId: 'session-blank', id: 'schedule-1', text: '任务B（改过）' })
  check('修改：成功', result.ok, true)
  check('修改：没有新建任务', result.scheduleId, 'schedule-1')
  check('修改：写的是同一条任务', edits.length, 1)
  check('修改：动作是 update', edits[0].action, 'update')
  check('修改：文字换新', edits[0].patch.prompt.startsWith('任务B（改过）'), true)
  check('修改：附件段保留', edits[0].patch.prompt.includes('/tmp/outbox/ob_1/0.png'), true)
  check('修改：附件数仍为 1', result.attachments, 1)
}

// 连接准入：宿主 connection 服务拒绝时，路由不处理业务
Date.now = () => PEAK
{
  let handler = null
  apply({
    schedule: {
      async create() { throw new Error('被拒绝的请求不应建任务') },
      async list() { return { items: [], shown: 0, total: 0, limit: 200, offset: 0 } },
      async edit() { throw new Error('被拒绝的请求不应改任务') },
    },
    attachments: { async validateImage() {} },
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name !== 'connection') return undefined
      return { requestRejection: () => 403 }
    },
    webServer: { register(options) { handler = options.handler; return () => {} } },
    effect(factory) { factory(); return () => {} },
  })
  const rejected = await post(handler, '/send', { sessionId: 'session-blank', text: '不该进来' })
  check('准入拒绝：返回 forbidden', rejected.error, 'forbidden')
}

// ---------------------------------------------------------------- 谷价时段

Date.now = () => VALLEY
{
  const { created, handler } = startHost()
  const result = await post(handler, '/send', { sessionId: 'session-blank', text: '现在直接发', images: [], newSession: true })
  check('谷价时段：走立即发送', result.immediate, true)
  check('谷价时段：不建任务', created.length, 0)
}

// ---------------------------------------------------------------- 宿主拒绝

Date.now = () => PEAK
{
  const { handler } = startHost()
  const result = await post(handler, '/cancel', { sessionId: 'session-real', id: '' })
  check('缺少 id 的取消被拒绝', result.error, 'bad_request')
}

Date.now = realNow
await rm(profileDir, { recursive: true, force: true })

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
