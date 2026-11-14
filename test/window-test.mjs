// 时间窗计算的快速自检：node test/window-test.mjs
import { isPeak, offPeakStartAt, peakStartAt, localAt, labelOf } from '../window.js'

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

// 2026-11-12 是周四（工作日）
const at = (iso) => Date.parse(iso)

check('周四 10:00 是高峰', isPeak(at('2026-11-12T10:00:00+08:00')), true)
check('周四 08:59 不是高峰', isPeak(at('2026-11-12T08:59:00+08:00')), false)
check('周四 12:00 不是高峰', isPeak(at('2026-11-12T12:00:00+08:00')), false)
check('周四 13:59 不是高峰', isPeak(at('2026-11-12T13:59:00+08:00')), false)
check('周四 14:00 是高峰', isPeak(at('2026-11-12T14:00:00+08:00')), true)
check('周四 18:00 不是高峰', isPeak(at('2026-11-12T18:00:00+08:00')), false)
check('周四 23:30 不是高峰', isPeak(at('2026-11-12T23:30:00+08:00')), false)

// 2026-11-14 是周六
check('周六 10:00 不是高峰', isPeak(at('2026-11-14T10:00:00+08:00')), false)
// 2026-10-01 是国庆，周四
check('国庆 10:00 不是高峰', isPeak(at('2026-10-01T10:00:00+08:00')), false)

check('高峰中 → 12:00 转谷价',
  labelOf(offPeakStartAt(at('2026-11-12T10:30:00+08:00'))), '11-12 12:00')
check('下午高峰 → 18:00 转谷价',
  labelOf(offPeakStartAt(at('2026-11-12T15:10:00+08:00'))), '11-12 18:00')
check('谷价中 → 就是现在',
  labelOf(offPeakStartAt(at('2026-11-12T20:00:00+08:00'))), '11-12 20:00')

check('周四晚上 → 周五 09:00 高峰',
  labelOf(peakStartAt(at('2026-11-12T20:00:00+08:00'))), '11-13 09:00')
check('周四午休 → 14:00 高峰',
  labelOf(peakStartAt(at('2026-11-12T13:00:00+08:00'))), '11-12 14:00')
check('周五晚上 → 下周一 09:00 高峰',
  labelOf(peakStartAt(at('2026-11-13T20:00:00+08:00'))), '11-16 09:00')
check('国庆连假中 → 假期后首个工作日 09:00',
  labelOf(peakStartAt(at('2026-10-02T10:00:00+08:00'))), '10-08 09:00')

check('localAt 输出可被 schedule 解析',
  localAt(at('2026-11-12T12:00:00+08:00')),
  { date: '2026-11-12', time: '12:00:00', time_zone: 'Asia/Shanghai' })

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
