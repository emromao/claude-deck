// Reads a Bash command into the plain commands the shell would run, so a guard
// can match `rm -r` however it is spelled: in a chain, behind sudo, su or env,
// inside $( ) or find -exec, run through ssh, docker, podman or kubectl exec, or in a
// script fed to bash -c, eval, trap, a heredoc or a pipe from a literal echo, printf or cat <<E. The parser is
// unbash, vendored under ./vendor/unbash (see ../THIRD-PARTY.md). A parse error
// at any level gives undefined: the caller then lets the command run, and the guard logs it.
import { forEachChild, parse } from './vendor/unbash/parser.js'
import type { Command, CommandArgument, CommandNode, SyntaxNode, Word, WordPart } from './vendor/unbash/parser.js'

/**
 * `name` is the basename of a literal command word; an arg is its text with quotes removed, or undefined when it holds an expansion.
 * Asked for (commands' `withText`): `text` is the command as typed from its name word on, its redirects included, and `raw`
 * each of its words as typed, the name word first. `exec` (find only, when it has one): the name of each command its -exec,
 * -execdir, -ok or -okdir runs, wrappers peeled. `xargs`: xargs runs it, directly or through a wrapper, shell or find -exec
 * under xargs, so its input adds to the args. `findExec`: a find -exec (or its kin) runs it directly, so a `{}` arg is a path find gives.
 * `trap`: a trap's script runs it, at a signal.
 */
export type Cmd = { name: string; args: (string | undefined)[]; text?: string; raw?: string[]; exec?: string[]; xargs?: true; remote?: true; findExec?: true; trap?: true }

// dash: a bare `-` is an option (env's `-` means -i), not the command.
type Wrapper = { short: string; long: string[]; operands?: number; assigns?: boolean; dash?: boolean }

// Option letters and long options that take the next word as their value.
const WRAPPERS: Record<string, Wrapper> = {
  sudo: { short: 'ugpCDhrtTUR', long: ['--user', '--group', '--prompt', '--close-from', '--chdir', '--host', '--role', '--type', '--command-timeout', '--other-user', '--chroot'], assigns: true },
  doas: { short: 'uC', long: [] },
  run0: { short: 'ugD', long: ['--user', '--group', '--chdir', '--nice', '--setenv', '--unit', '--property', '--description', '--slice', '--machine', '--background'] },
  env: { short: 'uCS', long: ['--unset', '--chdir', '--split-string'], assigns: true, dash: true },
  xargs: { short: 'adEILnPs', long: ['--arg-file', '--delimiter', '--max-lines', '--max-args', '--max-procs', '--max-chars', '--process-slot-var'] },
  nice: { short: 'n', long: ['--adjustment'] },
  nohup: { short: '', long: [] },
  timeout: { short: 'sk', long: ['--signal', '--kill-after'], operands: 1 },
  time: { short: 'fo', long: ['--format', '--output'] },
  stdbuf: { short: 'ioe', long: ['--input', '--output', '--error'] },
  command: { short: '', long: [] },
  builtin: { short: '', long: [] },
  exec: { short: 'a', long: [] },
  setsid: { short: '', long: [] },
  ionice: { short: 'cnpPu', long: ['--class', '--classdata', '--pid', '--pgid', '--uid'] },
  pkexec: { short: '', long: ['--user'] },
  busybox: { short: '', long: [] },
  // c: `flock <file> -c <script>` runs a script (SCRIPT_OPTIONS), no command word follows.
  flock: { short: 'wEc', long: ['--timeout', '--wait', '--conflict-exit-code', '--command'], operands: 1 },
  'systemd-run': { short: 'HMupE', long: ['--host', '--machine', '--unit', '--property', '--description', '--slice', '--expand-environment', '--service-type', '--uid', '--gid', '--nice', '--working-directory', '--root-directory', '--setenv', '--json', '--job-mode', '--background', '--path-property', '--socket-property', '--on-active', '--on-boot', '--on-startup', '--on-unit-active', '--on-unit-inactive', '--on-calendar', '--timer-property'] },
  runuser: { short: 'ugGcsw', long: ['--user', '--group', '--supp-group', '--command', '--session-command', '--shell', '--whitelist-environment'] },
}

// Programs that run a command elsewhere: ssh on a host (the words after the host, joined, are a script the
// remote shell parses), docker and podman exec in a container (the words after it are the command).
const SSH: Wrapper = { short: 'BbcDEeFIiJLlmOoPpQRSWw', long: [], operands: 1 }
const CONTAINER_EXEC: Wrapper = { short: 'euw', long: ['--env', '--env-file', '--user', '--workdir', '--detach-keys', '--preserve-fds', '--index'], operands: 1 }
// docker's and podman's own options before the subcommand (`docker -H x exec`), and compose's (`docker compose -f f exec`).
const CONTAINER_GLOBAL: Wrapper = { short: 'Hcl', long: ['--host', '--context', '--config', '--log-level', '--tlscacert', '--tlscert', '--tlskey', '--connection', '--url', '--identity', '--root', '--runroot', '--storage-driver', '--module'] }
const COMPOSE_GLOBAL: Wrapper = { short: 'fp', long: ['--file', '--project-name', '--profile', '--env-file', '--project-directory', '--ansi', '--parallel', '--progress'] }

/** Index of the command an exec-through program runs (ssh: its script's first word), or undefined for none or an unread option. */
function execAt(name: string, words: (string | undefined)[], at: number): number | undefined {
  if (name === 'ssh') return skipOptions(words, at + 1, SSH)
  if (name === 'docker' || name === 'podman') {
    let sub = skipOptions(words, at + 1, CONTAINER_GLOBAL)
    if (sub !== undefined && words[sub] === 'container') sub += 1
    else if (sub !== undefined && words[sub] === 'compose') sub = skipOptions(words, sub + 1, COMPOSE_GLOBAL)
    return sub !== undefined && words[sub] === 'exec' ? skipOptions(words, sub + 1, CONTAINER_EXEC) : undefined
  }
  // kubectl exec runs the words after `--`; its own options and the pod come before.
  const dash = name === 'kubectl' ? words.indexOf('--', at + 1) : -1
  return dash > 0 && words.slice(at + 1, dash).includes('exec') ? dash + 1 : undefined
}

// Options whose value is a command line the program runs: env -S, flock's -c, and su's -c, which su also passes on to the
// user's shell after the user. `short` matches the option letter in a cluster of flags (-iS, -lc).
const SU_C = /^-[flmpP]*c/
const SCRIPT_OPTIONS: Record<string, { short: RegExp; long: string[] }> = {
  env: { short: /^-[^-S]*S/, long: ['--split-string'] },
  flock: { short: /^-c$/, long: ['--command'] },
  su: { short: SU_C, long: ['--command', '--session-command'] },
  runuser: { short: SU_C, long: ['--command', '--session-command'] },
}
// runuser's -u before its command: without it, runuser is su and its first operand is a user, not a command.
const RUNUSER_USER = /^(?:-[fhlmpPV]*u|--user\b)/
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir'])

const SHELLS = new Set(['bash', 'sh', 'dash', 'zsh', 'ksh', 'mksh', 'ash'])
const EXPANSIONS = new Set(['SimpleExpansion', 'ParameterExpansion', 'CommandExpansion', 'ArithmeticExpansion', 'ProcessSubstitution', 'BraceExpansion', 'ExtendedGlob', 'LocaleString'])

const expands = (part: WordPart, glob: boolean): boolean =>
  EXPANSIONS.has(part.type) || (glob && part.type === 'Glob') || (part.type === 'DoubleQuoted' && part.parts.some(p => expands(p, glob)))

/** The word's text with quotes removed, or undefined when it holds an expansion (or a glob, when `glob` is set). */
const literal = (word: Word, glob = false): string | undefined => (word.parts?.some(p => expands(p, glob)) ? undefined : word.value)

const argument = (a: CommandArgument): string | undefined =>
  a.type === 'Word' ? literal(a) : a.value.type === 'Word' && literal(a.value) !== undefined ? a.text : undefined

/** The text between a word's double quotes with the double-quote escapes undone, when the word is exactly one double-quoted part; undefined otherwise. */
function doubleQuoted(word: Word | undefined): string | undefined {
  const part = word?.parts?.length === 1 ? word.parts[0] : undefined
  if (part?.type !== 'DoubleQuoted') return undefined
  return part.text.slice(1, -1).replace(/\\([$`"\\\n])/g, (_, c: string) => (c === '\n' ? '' : c))
}

/** doubleQuoted of the node's `index`th argument. */
function quotedArg(node: Command, index: number): string | undefined {
  const arg = node.args[index]
  return arg?.type === 'Word' ? doubleQuoted(arg) : undefined
}

/** The value of `opt` in `word` (`-S v`, `-iSv`, `--split-string v`, `--split-string=v`), `next()` the word after it; undefined when `word` is no such option. */
function optionValue(word: string, next: () => string | undefined, opt: { short: RegExp; long: string[] }): string | undefined {
  for (const long of opt.long) {
    if (word.startsWith(`${long}=`)) return word.slice(long.length + 1)
    if (word === long) return next()
  }
  const short = opt.short.exec(word)
  return short ? (word.length > short[0].length ? word.slice(short[0].length) : next()) : undefined
}

/** Index of the wrapped command's name in `words`, or undefined when an option word is unread. */
function skipOptions(words: (string | undefined)[], from: number, w: Wrapper): number | undefined {
  let i = from
  let operands = w.operands ?? 0
  while (i < words.length) {
    const word = words[i]
    if (word === undefined) return undefined
    // The operands left (ssh's host, timeout's duration) still come after `--`.
    if (word === '--') return i + 1 + operands
    if (word === '-' && w.dash) {
      i += 1
      continue
    }
    if (word.startsWith('--')) {
      i += w.long.includes(word) ? 2 : 1
    } else if (word.startsWith('-') && word.length > 1) {
      // A letter that takes a value takes the rest of the cluster, or the next word.
      const at = [...word.slice(1)].findIndex(c => w.short.includes(c))
      i += at >= 0 && at === word.length - 2 ? 2 : 1
    } else if (w.assigns && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      i += 1
    } else if (operands > 0) {
      operands -= 1
      i += 1
    } else {
      return i
    }
  }
  return i
}

/** The text a heredoc or a herestring on the command's own stdin holds; undefined for none or an unread one. */
function hereText(node: Command): string | undefined {
  for (const r of node.redirects) {
    if (r.type === 'HereDoc') return r.body.text
    if (r.type === 'HereString' && r.target) return literal(r.target) ?? doubleQuoted(r.target)
  }
  return undefined
}

/**
 * The text a `cat` with no file hands on from its heredoc or herestring, or a literal `echo` or `printf`
 * writes, `\n` read as a newline (a printf format, echo -e): echo's
 * words joined by spaces, printf's format and arguments each on its own line (the format repeats per
 * argument); undefined for another command or a word that holds an expansion.
 */
function echoed(node: CommandNode): string | undefined {
  const name = node.type === 'Command' && node.name ? literal(node.name, true) : undefined
  if (node.type === 'Command' && name === 'cat' && node.args.every(a => argument(a) === '-')) return hereText(node)
  if (node.type !== 'Command' || (name !== 'echo' && name !== 'printf')) return undefined
  const args = node.args.map(argument)
  if (!args.every(a => a !== undefined)) return undefined
  const format = args[0]
  if (name === 'printf' && args.length > 1 && format !== undefined && /%[sb]/.test(format)) {
    // shortcut: the format is filled once, with no repeat and no width flags; a full printf reading when a bypass needs it
    let i = 1
    args.push(format.replace(/%[%sb]/g, part => part === '%%' ? part : args[i++] ?? ''))
  }
  const from = name === 'echo' ? args.findIndex(a => !/^-[neE]+$/.test(a)) : 0
  return from < 0 ? '' : args.slice(from).join(name === 'echo' ? ' ' : '\n').replace(/\\n/g, '\n')
}

/**
 * The script a shell runs: its -c string, or its stdin when it has no script operand (a heredoc, a herestring,
 * else `piped`, what a pipe feeds it). Undefined when it runs a file or the text is unread.
 */
function shellScript(words: (string | undefined)[], from: number, node: Command, base: number, piped?: string): string | undefined {
  let c = false
  let stdin = false
  let i = from
  for (; i < words.length; i++) {
    const word = words[i]
    if (word === undefined) {
      if (c) break
      return undefined
    }
    if (word === '--' || word === '-') {
      stdin ||= word === '-'
      i += 1
      break
    }
    if (!/^[-+]/.test(word) || word.length < 2) break
    if (word.startsWith('--')) {
      if (word === '--rcfile' || word === '--init-file') i += 1
      continue
    }
    if (word[0] === '-') {
      c ||= word.includes('c')
      stdin ||= word.includes('s')
    }
    if (/[oO]/.test(word)) i += 1
  }
  if (c) return words[i] ?? quotedArg(node, base + i - 1)
  if (i < words.length && !stdin) return undefined
  return hereText(node) ?? piped
}

// Only the messages that start with "unexpected " quote the command's text, which can hold a secret: cut before the quote.
const safeReason = (message: string): string => (message.startsWith('unexpected ') ? message.split("'")[0]!.trimEnd() : message)

/**
 * Every simple command the shell would run, wrappers peeled, each with its text when `withText`; undefined when any level
 * has a parse error: `unread` then gets, once, the first error's message with none of the command's text.
 */
export function commands(source: string, withText = false, unread?: (why: string) => void): Cmd[] | undefined {
  const out: Cmd[] = []
  let failed = false
  // >0 while a script or find -exec that xargs runs is read: every command in it is xargs'.
  let underXargs = 0
  // A pipeline stage's input when the stage before it is a literal echo, printf or cat <<E.
  const piped = new Map<CommandNode, string>()

  const script = (text: string): void => visit(parse(text), text)

  // The commands in `words`, a run of the node's words: words[i] is node.args[base + i - 1], the run ends at
  // `end` in `src`, the text the node was parsed from.
  const run = (node: Command, src: string, words: (string | undefined)[], base: number, end: number): void => {
    const arg = (i: number) => words[i] ?? quotedArg(node, base + i - 1)
    const nodeWord = (i: number) => (base + i === 0 ? node.name! : node.args[base + i - 1]!)
    let elsewhere = false
    let xargs = underXargs > 0
    // A script, or a find -exec run, read from a command xargs runs.
    const nested = (read: () => void): void => {
      if (xargs) underXargs += 1
      const from = out.length
      try {
        read()
        if (elsewhere) for (let i = from; i < out.length; i++) out[i]!.remote = true
      } finally {
        if (xargs) underXargs -= 1
      }
    }
    const sub = (text: string): void => nested(() => script(text))
    let at = 0
    for (;;) {
      const word = words[at]
      if (word === undefined) return
      const name = word.slice(word.lastIndexOf('/') + 1)
      const via = execAt(name, words, at)
      elsewhere ||= via !== undefined
      const stdin = hereText(node) ?? piped.get(node)
      // ssh with no command runs its stdin on the host's shell.
      if (name === 'ssh' && via !== undefined && via >= words.length && stdin !== undefined) return sub(stdin)
      if (via !== undefined && via < words.length) {
        if (name !== 'ssh') {
          at = via
          continue
        }
        const remote = words.slice(via).map((_, k) => arg(via + k))
        // An unread word leaves the remote script unread: ssh is then one plain command.
        // Piped or heredoc text reaches the remote command's stdin: a heredoc hands it on, so a remote `sh` parses it.
        // shortcut: the heredoc feeds the remote script's last command, not its first; track stdin per stage if that misses one.
        if (remote.every(w => w !== undefined)) return sub(stdin === undefined ? remote.join(' ') : `${remote.join(' ')} <<'DECK_STDIN'\n${stdin}\nDECK_STDIN`)
      }
      const wrapper = WRAPPERS[name]
      let next: number | undefined = wrapper ? skipOptions(words, at + 1, wrapper) : undefined
      // su, and runuser without -u, start the user's shell: their first operand is a user, not a command.
      const su = name === 'su' || (name === 'runuser' && !words.slice(at + 1, next).some(w => w !== undefined && RUNUSER_USER.test(w)))
      if (su) next = undefined
      // env's own options only (before its command word at next), su's every word: a -S or -c value, alone
      // or in a cluster such as -iS, is a command line the program runs, whether or not words follow it.
      const opt = SCRIPT_OPTIONS[name]
      for (let k = at + 1; opt && k < (next ?? words.length); k++) {
        const word = words[k]
        // An unread word may be env's command, but only su's user.
        if (word === undefined) {
          if (su) continue
          break
        }
        const value = optionValue(word, () => arg(k + 1), opt)
        if (value === undefined) continue
        sub(value)
        // su's shell runs its first -c script; a later -c is an argument of that script.
        if (su) break
      }
      if (!wrapper || next === undefined || next >= words.length) {
        const args = words.slice(at + 1)
        const cmd: Cmd = withText ? { name, args, text: src.slice(nodeWord(at).pos, end), raw: words.slice(at).map((_, i) => nodeWord(at + i).text) } : { name, args }
        if (elsewhere && via === undefined) cmd.remote = true
        if (xargs) cmd.xargs = true
        out.push(cmd)
        if (SHELLS.has(name)) {
          const text = shellScript(words, at + 1, node, base, piped.get(node))
          if (text !== undefined) sub(text)
        } else if (name === 'eval') {
          if (args.every(a => a !== undefined)) sub(args.join(' '))
        } else if (name === 'trap') {
          // `trap [--] <script> <signal>`: the shell runs the script at the signal.
          const first = words[at + 1] === '--' ? at + 2 : at + 1
          const text = arg(first)
          if (text !== undefined && text[0] !== '-' && first + 1 < words.length) {
            const from = out.length
            sub(text)
            for (let i = from; i < out.length; i++) out[i]!.trap = true
          }
        } else if (name === 'find') {
          // -exec and its kin run the words up to `;`, or up to a `+` right after `{}`.
          for (let k = at + 1; k < words.length; k++) {
            if (!FIND_EXEC.has(words[k] ?? '')) continue
            let stop = k + 1
            while (stop < words.length && words[stop] !== ';' && !(words[stop] === '+' && words[stop - 1] === '{}')) stop++
            const from = out.length
            nested(() => run(node, src, words.slice(k + 1, stop), base + k + 1, nodeWord(stop - 1).end))
            const ran = out[from]
            if (ran !== undefined) {
              cmd.exec = [...(cmd.exec ?? []), ran.name]
              ran.findExec = true
            }
            k = stop
          }
        }
        return
      }
      if (name === 'run0' || name === 'sudo' || name === 'systemd-run') {
        elsewhere ||= words.slice(at + 1, next).some(w => w !== undefined && (name === 'sudo' ? /^--(?:chroot|host)(?:=|$)|^-[^-]*[Rh]/ : name === 'run0' ? /^--machine(?:=|$)|^-[^-]*M/ : /^--(?:machine|host|root-directory)(?:=|$)|^-[^-]*[MH]/).test(w))
      }
      xargs ||= name === 'xargs'
      at = next
    }
  }

  const visit = (node: SyntaxNode, src: string): void => {
    if (node.type === 'Script' && node.errors?.length) {
      if (!failed) unread?.(safeReason(node.errors[0]!.message))
      failed = true
    }
    if (node.type === 'Pipeline') {
      node.commands.forEach((stage, i) => {
        const text = i > 0 ? echoed(node.commands[i - 1]!) : undefined
        if (text !== undefined) piped.set(stage, text)
      })
    }
    if (node.type === 'Command' && node.name) run(node, src, [literal(node.name, true), ...node.args.map(argument)], 0, node.end)
    forEachChild(node, child => visit(child, src))
  }

  script(source)
  return failed ? undefined : out
}
