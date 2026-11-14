import { join } from 'node:path'
import { homedir } from 'node:os'

/** 白板数据放在 profile 目录下，跨工作区共用一份。 */
export function boardPaths() {
  const base = process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh')
  const dir = join(base, 'offpeak-board')
  return { dir, file: join(dir, 'board.json') }
}
