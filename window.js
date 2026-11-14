// DeepSeek 峰谷时段计算（纯函数，可单独用 node 测试）
//
// 高峰 = 北京时间 周一至周五（不含法定节假日）09:00-12:00、14:00-18:00
// 其余全部为空闲时段（含周末、法定节假日全天、调休上班的周末）
// 中国不实行夏令时，所以固定 +8 小时偏移即可，不需要 Intl 时区库。

import { isHoliday } from './holidays.js'

const OFF_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const PEAK_BLOCKS = [
  [9 * 60, 12 * 60],
  [14 * 60, 18 * 60],
]

function shift(ms) {
  return new Date(ms + OFF_MS)
}

export function dateStringOf(ms) {
  const t = shift(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`
}

export function startOfLocalDay(ms) {
  const t = shift(ms)
  return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) - OFF_MS
}

export function isWorkday(ms) {
  const day = shift(ms).getUTCDay()
  if (day === 0 || day === 6) return false
  return !isHoliday(dateStringOf(ms))
}

export function minuteOfDay(ms) {
  const t = shift(ms)
  return t.getUTCHours() * 60 + t.getUTCMinutes() + t.getUTCSeconds() / 60
}

export function isPeak(ms) {
  if (!isWorkday(ms)) return false
  const minutes = minuteOfDay(ms)
  return PEAK_BLOCKS.some(([start, end]) => minutes >= start && minutes < end)
}

/** 从 ms 起，最早一个「已经开始/正在」空闲时段的时刻。 */
export function offPeakStartAt(ms) {
  if (!isPeak(ms)) return ms
  const minutes = minuteOfDay(ms)
  const end = minutes < PEAK_BLOCKS[0][1] ? PEAK_BLOCKS[0][1] : PEAK_BLOCKS[1][1]
  return startOfLocalDay(ms) + end * 60_000
}

/** 从 ms 起，下一个高峰时段的起点；不在任何高峰时返回该时段起点本身。 */
export function peakStartAt(ms) {
  if (isPeak(ms)) return ms
  const day0 = startOfLocalDay(ms)
  for (let offset = 0; offset < 16; offset += 1) {
    const dayStart = day0 + offset * DAY_MS
    if (!isWorkday(dayStart + 12 * 60 * 60_000)) continue
    for (const [start] of PEAK_BLOCKS) {
      const at = dayStart + start * 60_000
      if (at > ms) return at
    }
  }
  return null
}

/**
 * 把毫秒时间戳转成 schedule 的本地时间描述（LocalAtInput）。
 * 向上取整到整秒：schedule 的时间精度是秒，截断会让「2 秒后」变成「已经过去」。
 */
export function localAt(ms) {
  const t = shift(Math.ceil(ms / 1000) * 1000)
  const pad = (value) => String(value).padStart(2, '0')
  return {
    date: `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`,
    time: `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`,
    time_zone: 'Asia/Shanghai',
  }
}

/** 人类可读的「MM-DD HH:mm」本地时间。 */
export function labelOf(ms) {
  const t = shift(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return `${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`
}

export { PEAK_BLOCKS }
