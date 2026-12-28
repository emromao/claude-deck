import type { EngineInterface } from 'claude-code'

/** This session's name in Claude Code's process registry: the newest updatedAt's for `id`, '' when none. */
export function sessionName(files: { sessionId?: string; name?: string; updatedAt?: number }[], id: string): string {
  let best = ''
  let bestAt = -1
  for (const file of files) {
    if (file.sessionId !== id) continue
    const at = typeof file.updatedAt === 'number' ? file.updatedAt : 0
    if (at > bestAt) {
      bestAt = at
      best = typeof file.name === 'string' ? file.name : ''
    }
  }
  return best
}

/** One entry of <claude dir>/sessions/<pid>.json, Claude Code's process registry, as far as deck reads it. */
export type DeckSessionFile = { name?: unknown; sessionId?: unknown; pid?: unknown; status?: unknown; messagingSocketPath?: unknown; updatedAt?: unknown }

/** Every readable object in <claude dir>/sessions/*.json; an unreadable or bad file is skipped. */
export async function readSessions($: EngineInterface, claude: string): Promise<DeckSessionFile[]> {
  const dir = `${claude}/sessions`
  const entries = await $.fs.list(dir).catch(() => [])
  // Only the .json files: the folder also holds each process's .key file.
  const files = await Promise.all(
    entries
      .filter(entry => entry.kind === 'file' && entry.name.endsWith('.json'))
      .map(entry =>
        $.fs
          .read(`${dir}/${entry.name}`)
          .then(text => JSON.parse(text) as unknown)
          .catch(() => undefined),
      ),
  )
  return files.filter((file): file is DeckSessionFile => typeof file === 'object' && file !== null && !Array.isArray(file))
}
