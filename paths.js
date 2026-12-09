import { join } from 'node:path'
import { homedir } from 'node:os'

/** 插件数据目录：附件落盘与清理都在这里，跨工作区共用一份。 */
export function dataPaths() {
  const base = process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh')
  return { dir: join(base, 'offpeak-board') }
}
