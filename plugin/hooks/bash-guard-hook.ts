// The outermost Bash tool.call hook: the command as Claude typed it, judged by
// the 6 guard rules (bash-guard.ts) over the deny list (user settings plus
// managed) and the deck rows (recursive delete, Command guards). A block returns
// its reason and one economy row. A throw or an unread settings file fails open:
// the command runs. The temp-root check behind a recursive delete fails closed.
import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import { check, guardOn } from './bash-guard'
import { denyOf } from './claude'
import { DEFAULT_CONFIG } from './config'
import { logAction } from './economy'
import { readManaged } from './forced'
import { logError } from './health-log'
import { parseObject, readSettings } from './settings-file'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

/**
 * The guard's temp-root check: whether an absolute path lands strictly below the realpath of /tmp or of
 * TMPDIR (os.tmpdir's variable; a relative one, or a root that resolves to /, is none). The path's own
 * realpath, else, only while the path is missing, its nearest existing parent's plus the rest, a `..` in the
 * rest a no; any other stat error is a no. The roots resolve once, at the first ask.
 */
export function tmpCheck($: EngineInterface): (path: string) => Promise<boolean> {
  // The realpath; null for a missing path (ENOENT, ENOTDIR), undefined for any other error or a link that leads nowhere.
  const real = (path: string): Promise<string | null | undefined> =>
    $.fs.stat(path, { resolve: true }).then(
      stat => stat.realPath,
      (err: unknown) => (/ENOENT|ENOTDIR/.test(String((err as { code?: unknown } | undefined)?.code ?? err)) ? null : undefined),
    )
  let roots: Promise<string[]> | undefined
  return async path => {
    roots ??= $.env.get('TMPDIR').then(async tmp => {
      const found = await Promise.all(['/tmp', ...(tmp?.startsWith('/') ? [tmp] : [])].map(real))
      return found.filter((root): root is string => typeof root === 'string' && root !== '/')
    })
    const parts = path.split('/').filter(one => one !== '')
    for (let n = parts.length; n >= 0; n--) {
      const rest = parts.slice(n)
      if (rest.includes('..')) return false
      const base = await real(`/${parts.slice(0, n).join('/')}`)
      if (base === null) continue
      if (base === undefined) return false
      const landed = [base.replace(/\/$/, ''), ...rest].join('/')
      return (await roots).some(root => landed.startsWith(`${root}/`))
    }
    return false
  }
}

/** The Bash tool.call hook; register.tsx calls it just before registerEconomy, so no other hook rewrites the command first. */
export function registerBashGuard(on: On): void {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const values = (await read($, CONFIG)).values
    // shortcut: reads 2 settings files per Bash call; cache by mtime if a profile shows it.
    const [user, managed] = await Promise.all([
      readSettings($).then(({ text }) => parseObject(text)).catch(() => undefined),
      readManaged($).catch(() => undefined),
    ])
    const hit = await check(e.command, guardOn(values, [...denyOf(user), ...denyOf(managed)]), tmpCheck($))
    if (hit === undefined) return next(e)
    void logAction($, { agent: e.agentId ?? 'main', feature: hit.rule, tool: 'Bash', before_chars: e.command.length, after_chars: e.command.length })
    return { deny: hit.reason }
  }).catch(($, e, next) => {
    logError($, `deck: the bash guard hook: ${next.error.kind} ${next.error.message ?? ''}`)
    return next(e)
  })
}
