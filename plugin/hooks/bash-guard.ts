// The 6 block rules over a parsed command (bash-parse.ts): the Safety acts
// (a recursive delete, and the 3 git deny acts) matched however they are
// spelled, plus find on the whole disk and pkill -f. A recursive delete whose
// every target lands strictly below a temp root runs. Pure: no I/O, the hook
// reads the rows and the deny list and passes the path check. A command the
// parser cannot read runs: check gives undefined, and the hook logs it.
import { commands, type Cmd } from './bash-parse'
import type { DeckConfigValues } from '../types'

export type GuardRule = 'rmRf' | 'pushForce' | 'resetHard' | 'clean' | 'findRoot' | 'pkillF'
export type GuardOn = Record<GuardRule, boolean>

const REASONS: Record<GuardRule, string> = {
  rmRf: 'deck: a recursive delete is denied (Safety › recursive delete). Remove named paths without -r, rmdir empty dirs, use a literal absolute path below /tmp (or below /home/<user>, with Safety › rm -r in /home On), or ask the operator.',
  pushForce: 'deck: force push is denied (Safety › git push --force). Push without force, or ask the operator.',
  resetHard: 'deck: git reset --hard is denied (Safety › git reset --hard). Stash or branch instead, or ask the operator.',
  clean: 'deck: git clean is denied (Safety › git clean). Ask the operator.',
  findRoot: 'deck: find / crawls the whole disk (Command guards › find /). Search a path such as the repo or ~.',
  pkillF: 'deck: pkill -f can match and kill its own shell (Command guards › pkill -f). Run pgrep -af <pattern>, then kill <PID>.',
}

/** A short-option cluster (`-rf`, `-uf`, `-9f`) that carries `letter`. */
const cluster = (a: string, letter: string): boolean => a[0] === '-' && a[1] !== '-' && a.length > 1 && a.includes(letter)

/**
 * `a` is the long option `name` or a prefix of it at least `min` long: GNU getopt_long and git take any
 * unique prefix (`rm --rec`, `git reset --ha`). `min` is the shortest unique one in the tool's option list.
 */
const longOpt = (a: string, name: string, min: number): boolean => a.length >= min && name.startsWith(a)

// With or without -f: Claude's Bash has no terminal on stdin, so rm -r asks nothing.
const rmRecursive = (args: (string | undefined)[]): boolean => {
  for (const a of args) {
    if (a === undefined) continue
    if (a === '--') break
    // rm's long options: --dir, --force, --help, --interactive, --no-preserve-root, --one-file-system,
    // --preserve-root, --recursive, --verbose, --version: --r is unique.
    if (a.startsWith('--') ? longOpt(a, '--recursive', 3) : a[0] === '-' && (a.includes('r') || a.includes('R'))) return true
  }
  return false
}

/** rm's operands: its non-option args, and every arg after `--`; an unread arg (undefined) counts as one. */
function rmTargets(args: (string | undefined)[]): (string | undefined)[] {
  const dash = args.indexOf('--')
  const before = dash < 0 ? args : args.slice(0, dash)
  return [...before.filter(a => a === undefined || a[0] !== '-' || a === '-'), ...(dash < 0 ? [] : args.slice(dash + 1))]
}

// Git global options before the subcommand: these take the next word as their
// value when written without =; any other option word is a flag.
const GIT_GLOBAL_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix'])

function gitSubcommand(args: (string | undefined)[]): { sub: string; rest: (string | undefined)[] } | undefined {
  let i = 0
  for (;;) {
    const a = args[i]
    if (a === undefined) return undefined
    if (GIT_GLOBAL_VALUE.has(a)) i += 2
    else if (a[0] === '-') i += 1
    else return { sub: a, rest: args.slice(i + 1) }
  }
}

const forcePush = (rest: (string | undefined)[]): boolean =>
  rest.some(a => a !== undefined && (a.startsWith('--force') || a[0] === '+' || cluster(a, 'f')))

// The path operands end at the first expression word (-, ( or !); find's own
// -H -L -P -O<n> -D <arg> come before them. A root path is only slashes and .
// segments (`/`, `//`, `/.`, `/./`) or a glob starting at one (`/*`).
const isRootPath = (a: string): boolean => (a[0] === '/' && /^[./]+$/.test(a)) || /^\/+(\.\/)*\*/.test(a)

/** find's path operands, an unread one (undefined) included; none when they are implicit (`find -delete` is `.`). */
function findPaths(args: (string | undefined)[]): (string | undefined)[] {
  const paths: (string | undefined)[] = []
  let lead = true
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === undefined) {
      paths.push(a)
      continue
    }
    if (lead && (a === '-H' || a === '-L' || a === '-P' || /^-O\d*$/.test(a) || /^-D/.test(a))) {
      if (a === '-D') i += 1
      continue
    }
    lead = false
    if (a[0] === '-' || a === '(' || a === '!') break
    paths.push(a)
  }
  return paths
}

// -maxdepth 0, 1 or 2 reads a few dirs, never the whole disk.
const shallow = (args: (string | undefined)[]): boolean => /^[012]$/.test(args[args.indexOf('-maxdepth') + 1] ?? '') && args.includes('-maxdepth')

const findRootPath = (args: (string | undefined)[]): boolean => findPaths(args).some(a => a !== undefined && isRootPath(a))

// find options that follow a symbolic link out of the tree it was given.
const FIND_FOLLOW = ['-L', '-H', '-follow']

/**
 * The targets of a recursive delete (rm -r, find -delete, find -exec rm), or undefined when the command is none.
 * None (no exception) when xargs runs it, as its input adds targets, or when find follows links. A find -exec rm
 * leaves out its {} args: the find's own paths are checked; with no other target it is no delete to judge here.
 */
function deleteTargets({ name, args, exec, xargs, remote, findExec, trap }: Cmd): (string | undefined)[] | undefined {
  let targets: (string | undefined)[] | undefined
  if (name === 'rm') {
    targets = rmRecursive(args) ? rmTargets(args) : undefined
    if (findExec && !xargs && !remote && targets !== undefined) {
      targets = targets.filter(t => t !== '{}')
      if (targets.length === 0) targets = undefined
    }
  }
  else if (name === 'find' && (args.includes('-delete') || exec?.includes('rm') === true)) targets = FIND_FOLLOW.some(one => args.includes(one)) ? [] : findPaths(args)
  // shortcut: a trap's unread targets pass, as they are mostly the script's own mktemp dir; read the variable's assignment if one deletes more.
  if (trap && !xargs && targets?.includes(undefined)) {
    targets = targets.filter(t => t !== undefined)
    if (targets.length === 0) targets = undefined
  }
  return targets !== undefined && (xargs || remote) ? [] : targets
}

const GLOB = /[*?[]/

/** Whether a delete may run: at least one target, each literal, absolute, glob-free and below a temp root by `underTmp`; a throw there is a no. */
async function allUnderTmp(targets: (string | undefined)[], underTmp: (path: string) => Promise<boolean>): Promise<boolean> {
  if (targets.length === 0) return false
  for (const t of targets) {
    if (t === undefined || t[0] !== '/' || GLOB.test(t)) return false
    try {
      if (!(await underTmp(t))) return false
    } catch {
      return false
    }
  }
  return true
}

const pkillFull = (args: (string | undefined)[]): boolean => {
  for (const a of args) {
    if (a === undefined) continue
    if (a === '--') return false
    // --full is pkill's one long option starting with f.
    if (longOpt(a, '--full', 3) || cluster(a, 'f')) return true
  }
  return false
}

function ruleFor({ name, args }: Cmd): GuardRule | undefined {
  if (name === 'pkill' && pkillFull(args)) return 'pkillF'
  if (name === 'find' && findRootPath(args) && !shallow(args)) return 'findRoot'
  if (name === 'git') {
    const sub = gitSubcommand(args)
    if (sub?.sub === 'push' && forcePush(sub.rest)) return 'pushForce'
    // --hard is reset's one long option starting with h. push needs no prefix rule: --forc is ambiguous.
    if (sub?.sub === 'reset' && sub.rest.some(a => a !== undefined && longOpt(a, '--hard', 3))) return 'resetHard'
    if (sub?.sub === 'clean') return 'clean'
  }
  return undefined
}

/**
 * The first blocked command wins; undefined when nothing blocks or the command is unread. `underTmp` says
 * whether an absolute path lands strictly below a temp root (the hook resolves it); without it no delete runs.
 * `unread` gets the reason when the command is unread.
 */
export async function check(
  command: string,
  on: GuardOn,
  underTmp: (path: string) => Promise<boolean> = async () => false,
  unread?: (why: string) => void,
): Promise<{ rule: GuardRule; reason: string } | undefined> {
  const list = commands(command, false, unread)
  if (!list) return undefined
  for (const cmd of list) {
    const targets = on.rmRf ? deleteTargets(cmd) : undefined
    if (targets !== undefined && !(await allUnderTmp(targets, underTmp))) return { rule: 'rmRf', reason: REASONS.rmRf }
    const rule = ruleFor(cmd)
    if (rule !== undefined && on[rule]) return { rule, reason: REASONS[rule] }
  }
  return undefined
}

/**
 * A rule is on when its deny row (or the pair alias of the merged rows) is in the deny list, or its deck value is
 * true: recursive delete's Safety value, a Command guards value. A hand-written or managed rm -rf row still counts.
 */
export function guardOn(values: DeckConfigValues, deny: readonly string[]): GuardOn {
  return {
    rmRf: values['claude.deny.rmRf'] === true || deny.includes('Bash(rm -rf:*)') || deny.includes('Bash(rm -fr:*)'),
    pushForce: deny.includes('Bash(git push --force:*)') || deny.includes('Bash(git push -f:*)'),
    resetHard: deny.includes('Bash(git reset --hard:*)'),
    clean: deny.includes('Bash(git clean:*)'),
    findRoot: values['claude.guard.findRoot'] === true,
    pkillF: values['claude.guard.pkillF'] === true,
  }
}
