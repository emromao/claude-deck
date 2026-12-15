// Image thumbnails (switch layout.imageThumbnails): pasted images as tiles above the prompt.
// The open button shows the picture big in a row at the end of the chat where the terminal draws
// pictures. Based on claude-image-view by Jarrod Watts (MIT, see NOTICE).
// Off, nothing here draws or reads: the band and the prompts are deck's and the engine's alone.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, Timer } from 'claude-code'

import type { PastedImage } from '../types'
import { DEFAULT_CONFIG, transcriptPath } from './config'
import { logError } from './health-log'
import { bump } from './redraw'
import { decodeThumb } from './png'
import type { Thumb } from './png'
import { bubbleInsets } from './scroll'
import { blockCells, closeLabel, drawsPictures, fitBox, fitRow, fromBase64, imageNumbers, pastedIds, pngSize, TILE_CHROME_ROWS, tileLabel, uuidPrefix, withoutTagLines } from './thumb-layout'
import type { Size } from './thumb-layout'
import { runAtRoot } from './run'

// Pasting an image raises no prompt.edit (the tag only shows up on the next keystroke),
// so the draft is polled instead: quick while it holds an image tag, slower while it holds none.
const POLL_MS = 200
const IDLE_POLL_MS = 1000

const images = atom({ plugin: 'deck', key: 'images' } as const, [] as PastedImage[])
const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)
// The loader takes this literal from this file: the band topic's redraw counter.
const REDRAW = { plugin: 'deck', key: 'redraw' } as const
// the frame's two edges, the title line and the close line
const FRAME_ROWS = 4
// shortcut: the engine tells a placed row no room of its own, so the picture leaves 10 screen rows to the prompt and the status lines, beside the tile band's rows; read the real room when the engine gives one.
const ROW_RESERVE = 10

/** The Image thumbnails switch; read while drawing, so a change in the panel draws again. */
async function thumbnailsOn($: EngineInterface): Promise<boolean> {
  return (await read($, CONFIG)).values['layout.imageThumbnails'] !== false
}

// The draft's poll and its number (a timer of a replaced poll arms no next one); a session.start
// that finds it running (a resume, a reload) starts it anew.
let poll: Timer | undefined
let polls = 0

let tmpRoot: string | undefined
let found: { sessionId: string; dir: string | undefined; at: number } | undefined
// The scan in flight, with the session id it looks for: a draw for another id starts its own.
let scanning: { sessionId: string; job: Promise<string | undefined> } | undefined
// The image numbers last drawn, so an unchanged draft doesn't rewrite state; undefined
// while a drawn image's file is still missing, so the next poll looks again.
let shownKey: string | undefined
// The list last written, so a poll that finds the same tiles doesn't redraw the band.
let written: string | undefined
let isChecking = false
const sizes = new Map<string, Size | null>()
// Files whose first bytes aren't a PNG's: they never will be, so they aren't read again.
const notPng = new Set<string>()
// Source files vipsthumbnail couldn't convert, by their size then: one still being written
// grows, and is tried again; a broken one is not retried on every poll.
const unconvertible = new Map<string, number>()
// Copies being made, so a render or a press waits for that run instead of starting its own.
const copying = new Map<string, Promise<string | undefined>>()
// The images of sent messages, by `<session id>#<number>`: their files no longer change, so a render
// looks once. By session too: a /clear or an in-process /resume starts numbering anew with no session.start.
const sent = new Map<string, PastedImage>()
// The images a sent message really carried, by its requestId, from the transcript row's
// imagePasteIds: the text may quote an older message's tag. Found results are kept for good.
const pasteIds = new Map<string, number[]>()
// RequestIds whose transcript row didn't exist yet: read again at most once per window, by $.clock.
const pasteMisses = new Map<string, number>()
const MISS_MS = 2000
// Reads per requestId that missed: the row is written within seconds or never, so past MISS_TRIES
// the miss is kept for good (a row of another transcript, after a /clear or a /resume).
const pasteTries = new Map<string, number>()
const MISS_TRIES = 5
// Small decoded copies for terminals that can't draw pictures, which get colored blocks instead.
const thumbs = new Map<string, Thumb | null>()
const THUMB_CACHE_MAX = 200
let pictures: boolean | undefined
let big: { image: PastedImage; png: string | null } | undefined
let bigRow: string | undefined
let bandRows = 0
// Over ssh the terminal can't open a file the mod names, so the picture goes as bytes: at most
// 2 MiB of them, which is this many base64 characters. A bigger PNG gets the colored blocks.
const MAX_PNG_BYTES = 2 * 1024 * 1024
const MAX_PNG_BASE64 = Math.floor(MAX_PNG_BYTES / 3) * 4
// The bytes of the PNGs on screen, by path (null: unreadable or too big); kept to the drawn tiles.
const pngBytes = new Map<string, string | null>()

// Claude Code doesn't tell mods whether its Image draws a picture, so go by the environment
// it decides from.
async function canDrawPictures($: EngineInterface): Promise<boolean> {
  if (pictures === undefined) {
    pictures = drawsPictures({
      TERM: await $.env.get('TERM'),
      TERM_PROGRAM: await $.env.get('TERM_PROGRAM'),
      TMUX: await $.env.get('TMUX'),
      STY: await $.env.get('STY'),
      KITTY_WINDOW_ID: await $.env.get('KITTY_WINDOW_ID'),
      GHOSTTY_RESOURCES_DIR: await $.env.get('GHOSTTY_RESOURCES_DIR'),
      CLAUDE_CODE_FORCE_TERMINAL_IMAGES: await $.env.get('CLAUDE_CODE_FORCE_TERMINAL_IMAGES'),
      CLAUDE_CODE_SESSION_KIND: await $.env.get('CLAUDE_CODE_SESSION_KIND'),
      CLAUDE_IMAGE_VIEW_RENDERER: await $.env.get('CLAUDE_IMAGE_VIEW_RENDERER'),
    })
  }
  return pictures
}

// Claude Code keeps its temp files in <base>/claude-<uid>, or <base>\claude on Windows. The base
// is CLAUDE_CODE_TMPDIR when set, else /tmp (%TEMP% on Windows): the variable names the folder
// Claude Code nests its own in, not that folder itself.
async function tempRoot($: EngineInterface): Promise<string | undefined> {
  const fromEnv = await $.env.get('CLAUDE_CODE_TMPDIR')
  if ((await $.env.get('OS')) === 'Windows_NT') {
    const base = fromEnv ?? (await $.env.get('TEMP'))
    return base === undefined ? undefined : `${base.replace(/[\\/]+$/, '')}/claude`
  }
  const ran = await runAtRoot($, ['id', '-u']).catch(() => undefined)
  const uid = ran?.exitCode === 0 ? ran.stdout.trim() : ''
  // Not kept (undefined): the next draw asks again instead of looking in /tmp/claude- for good.
  if (uid === '') return undefined
  return `${(fromEnv ?? '/tmp').replace(/\/+$/, '')}/claude-${uid}`
}

// Claude Code caches each paste as <tmp>/<project>/<session>/images/<n>.png. The project
// folder is named after a working directory that may since have moved, so find it by the
// session id instead of rebuilding it.
async function imagesDir($: EngineInterface): Promise<string | undefined> {
  const sessionId = await $.session.id()
  if (found?.sessionId !== sessionId) return scan($, sessionId)
  // A miss draws at once and looks again behind the drawing, at most once per MISS_MS: the temp
  // folder holds thousands of entries, and a draw that waited for a scan took seconds, so the chat
  // jumped on a fast scroll. A find redraws the rows.
  if (found.dir === undefined && (await $.clock.now()) - found.at >= MISS_MS) {
    void scan($, sessionId).then(dir => dir !== undefined && bump($, 'band'), () => undefined)
  }
  return found.dir
}

// Draws at once for 1 session share 1 scan.
function scan($: EngineInterface, sessionId: string): Promise<string | undefined> {
  if (scanning?.sessionId === sessionId) return scanning.job
  const job = scanImages($, sessionId).finally(() => {
    if (scanning?.job === job) scanning = undefined
  })
  scanning = { sessionId, job }
  return job
}

async function scanImages($: EngineInterface, sessionId: string): Promise<string | undefined> {
  tmpRoot ??= await tempRoot($)
  if (tmpRoot === undefined) return undefined
  const entries = await $.fs.list(tmpRoot).catch(() => [])
  let dir: string | undefined
  for (const entry of entries) {
    const path = `${tmpRoot}/${entry.name}/${sessionId}/images`
    if (entry.kind === 'dir' && (await $.fs.exists(path))) {
      dir = path
      break
    }
  }
  found = { sessionId, dir, at: await $.clock.now() }
  return dir
}

// The ids of the images the message with this requestId really carried. A miss (its transcript
// row not written yet when the row first draws) is undefined and read again at most once per
// MISS_MS, on the row's next draw.
async function sentIds($: EngineInterface, uuid: string): Promise<number[] | undefined> {
  const known = pasteIds.get(uuid)
  if (known !== undefined) return known
  const tries = pasteTries.get(uuid) ?? 0
  if (tries >= MISS_TRIES) return undefined
  const now = await $.clock.now()
  if (now - (pasteMisses.get(uuid) ?? -MISS_MS) < MISS_MS) return undefined
  pasteMisses.set(uuid, now)
  const path = await transcriptPath($)
  if (path === undefined) return undefined
  const found = await runAtRoot($, ['grep', '-F', `"uuid":"${uuidPrefix(uuid)}`, path]).then(ran => ran.stdout, () => undefined)
  const ids = found === undefined ? undefined : pastedIds(found, uuid)
  if (ids !== undefined) pasteIds.set(uuid, ids)
  else {
    pasteTries.set(uuid, tries + 1)
    // A static row draws again only on a redraw: ask for one past the miss window, so the buttons come.
    if (tries + 1 < MISS_TRIES) $.clock.after(MISS_MS + 250, () => bump($, 'band'))
  }
  return ids
}

// Pastes are cached as <n>.png or <n>.webp (or another format), but the terminal only
// decodes PNG. vipsthumbnail (libvips-tools) makes a PNG copy once, beside the images folder;
// without it a non-PNG paste shows "no preview".
function pngCopy($: EngineInterface, dir: string, n: number, side: number, out: string): Promise<string | undefined> {
  const running = copying.get(out)
  if (running) return running
  const job = makeCopy($, dir, n, side, out).finally(() => copying.delete(out))
  copying.set(out, job)
  return job
}

async function makeCopy($: EngineInterface, dir: string, n: number, side: number, out: string): Promise<string | undefined> {
  if (await $.fs.exists(out)) return out
  const entries = await $.fs.list(dir).catch(() => [])
  const source = entries.find(entry => entry.kind === 'file' && entry.name.startsWith(`${n}.`))
  if (source === undefined) return undefined
  const sourcePath = `${dir}/${source.name}`
  const size = await $.fs.stat(sourcePath).then(stat => stat.size, () => -1)
  if (unconvertible.get(sourcePath) === size) return undefined
  // Made under another name and moved in whole, so no reader sees half a PNG.
  const part = `${out}.part.png`
  const made = await $.process
    .run(['vipsthumbnail', sourcePath, '--size', `${side}x${side}`, '-o', part])
    .then(ran => ran.exitCode === 0, () => false)
  if (made && (await runAtRoot($, ['mv', '-f', part, out]).then(ran => ran.exitCode === 0, () => false))) return out
  unconvertible.set(sourcePath, size)
  return undefined
}

// The tile's PNG. An Image takes at most 2 MiB: a bigger PNG is drawn from an 800 px copy,
// or as blocks when no copy can be made.
async function pngFor($: EngineInterface, dir: string, n: number): Promise<string | undefined> {
  const png = `${dir}/${n}.png`
  const isPng = await $.fs.exists(png)
  if (isPng && (await $.fs.stat(png).then(stat => stat.size, () => 0)) <= MAX_PNG_BYTES) return png
  const copy = await pngCopy($, dir, n, 800, `${dir.replace(/\/images$/, '')}/image-view-${n}.png`)
  return copy ?? (isPng ? png : undefined)
}

async function describe($: EngineInterface, dir: string | undefined, n: number): Promise<PastedImage> {
  const path = dir === undefined ? undefined : await pngFor($, dir, n)
  if (path === undefined || notPng.has(path)) return { n, path: null, size: null }
  if (!sizes.has(path)) {
    const base64 = await $.fs.read(path, { as: 'bytes' }).then(
      bytes => bytes.base64,
      () => undefined, // too big to read: still drawable, just without its aspect ratio
    )
    const head = base64 === undefined ? undefined : pngSize(base64)
    if (head === null) {
      // A file no longer than the 24-byte header may still be being written; a longer one is settled.
      if (base64!.length > 32) notPng.add(path)
      return { n, path: null, size: null }
    }
    sizes.set(path, head ?? null)
    if (base64 !== undefined && (base64.length > MAX_PNG_BASE64 || !(await canDrawPictures($)))) {
      thumbs.set(path, decodeThumb(fromBase64(base64)))
      // Map keys keep insertion order: the first is the oldest. Its size goes too, so a later draw decodes it again.
      while (thumbs.size > THUMB_CACHE_MAX) {
        const oldest = thumbs.keys().next().value!
        thumbs.delete(oldest)
        sizes.delete(oldest)
      }
    }
  }
  return { n, path, size: sizes.get(path) ?? null }
}

async function show($: EngineInterface, draft: string) {
  const numbers = imageNumbers(draft)
  const key = numbers.join(',')
  if (key === shownKey) return
  const dir = numbers.length > 0 ? await imagesDir($) : undefined
  const list: PastedImage[] = []
  for (const n of numbers) list.push(await describe($, dir, n))
  shownKey = list.every(image => image.path !== null) ? key : undefined
  const json = JSON.stringify(list)
  if (json === written) return
  await update($, images, () => list)
  written = json
}

/** One poll of the draft; whether it holds an image tag (the next poll comes quick then). */
async function check($: EngineInterface): Promise<boolean> {
  if (isChecking || !(await thumbnailsOn($))) return false
  isChecking = true
  try {
    const draft = (await $.prompt.read()).text
    await show($, draft)
    return imageNumbers(draft).length > 0
  } finally {
    isChecking = false
  }
}

async function openRow($: EngineInterface, image: PastedImage) {
  const base64 = image.path === null ? undefined : await $.fs.read(image.path, { as: 'bytes' }).then(bytes => bytes.base64, () => undefined)
  // floor: a row id takes letters, digits, `_` and `-` only, so no fraction's dot.
  const id = `image-${Math.floor(await $.clock.now())}`
  const placed = await $.ui.place({ id })
  // Set only once placed: a refused place leaves no open row, so the same label tries again.
  if (!placed.isPlaced) return $.ui.toast(`deck: ${placed.reason}`)
  big = { image, png: base64 !== undefined && base64.length <= MAX_PNG_BASE64 ? base64 : null }
  bigRow = id
  bump($, 'image')
  await $.ui.scroll({ to: { requestId: placed.requestId } })
}

function closeRow($: EngineInterface) {
  big = undefined
  bigRow = undefined
  bump($, 'image')
}

function press($: EngineInterface, image: PastedImage) {
  if (bigRow !== undefined && big?.image.path === image.path) return closeRow($)
  void openRow($, image).catch(err => $.ui.toast(`deck: ${err}`))
}

/** The thumbnails' start, from deck's session.start (one hook per event without a matcher). */
export function startThumbnails($: EngineInterface): void {
  pictures = undefined
  big = undefined
  bigRow = undefined
  bandRows = 0
  sent.clear()
  poll?.cancel()
  const mine = ++polls
  const arm = (ms: number): void => {
    poll = $.clock.after(ms, () =>
      void check($)
        .catch(err => (logError($, `deck: the image thumbnails: ${err}`), false))
        .then(live => {
          if (mine === polls) arm(live ? POLL_MS : IDLE_POLL_MS)
        }),
    )
  }
  arm(POLL_MS)
}

/** The tiles above the prompt and the open buttons under a sent message; call before registerPanel, whose band they wrap. */
export function registerThumbnails(on: On): void {
  on('ui.render', { component: 'Placed' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.plugin !== 'deck' || !e.props.id.startsWith('image-')) return next(e)
    await read($, { ...REDRAW, id: 'image' })
    if (big === undefined || big.image.path === null || e.props.id !== bigRow) return next(e)
    const { Box, Button, Image, Text } = $.ui.resolve(e)
    const { columns, rows } = fitBox(big.image.size, (e.viewport?.columns ?? 80) - 4, (e.viewport?.rows ?? 24) - ROW_RESERVE - bandRows - FRAME_ROWS)
    const size = big.image.size
    return (
      <Box flexDirection="column" width={columns + 2} borderStyle="round" borderDimColor>
        <Text dimColor wrap="truncate">Image #{big.image.n}{size ? `  ${size.width} x ${size.height} px` : ''}</Text>
        <Image
          key="big"
          // shortcut: a PNG over 2 MiB shows from its 800 px copy (pngFor), so it looks soft when big; make a larger copy under 2 MiB if such pastes turn up.
          source={big.png ? { png: big.png } : { file: big.image.path, format: 'png' }}
          columns={columns}
          rows={rows}
          alt={`[Image #${big.image.n}]`}
        />
        <Button key="close-image" label={closeLabel(columns)} onPress={() => closeRow($)} />
      </Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.hasSurvey || !(await thumbnailsOn($))) return next(e)
    // Read while drawing: the band's bump redraws this row alone.
    await read($, { ...REDRAW, id: 'band' })
    const list = await read($, images)
    if (list.length === 0) {
      bandRows = 0
      // No tiles: no bytes on screen, so none kept (up to 2 MiB per pasted image).
      pngBytes.clear()
      return next(e)
    }

    const { Box, Button, Image, Raster, Text } = $.ui.resolve(e)
    const drawPictures = await canDrawPictures($)
    const cells = fitRow(list.map(image => image.size), e.props.maxRows, e.props.bodyColumns)
    if (cells.length === 0) {
      bandRows = 0
      pngBytes.clear()
      return next(e)
    }
    bandRows = cells[0]!.rows + TILE_CHROME_ROWS
    const hidden = list.length - cells.length
    const drawn = new Set(list.slice(0, cells.length).map(image => image.path))
    for (const path of pngBytes.keys()) if (!drawn.has(path)) pngBytes.delete(path)
    for (const path of drawn) {
      if (path === null || thumbs.get(path) || pngBytes.has(path)) continue
      const base64 = await $.fs.read(path, { as: 'bytes' }).then(bytes => bytes.base64, () => undefined)
      pngBytes.set(path, base64 !== undefined && base64.length <= MAX_PNG_BASE64 ? base64 : null)
    }
    const below = await next(e)

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" columnGap={1}>
          {list.slice(0, cells.length).map((image, i) => {
            const box = cells[i] ?? { columns: 4, rows: 1 }
            const pic = fitBox(image.size, box.columns, box.rows)
            const thumb = image.path === null ? null : thumbs.get(image.path)
            return (
              <Box key={`tile-${image.n}`} flexDirection="column" alignItems="center" borderStyle="round" borderDimColor>
                <Box width={box.columns} height={box.rows} alignItems="center" justifyContent="center">
                  {image.path === null ? (
                    <Text dimColor wrap="truncate">no preview</Text>
                  ) : thumb ? (
                    <Raster
                      key={`blocks-${image.n}`}
                      columns={pic.columns}
                      rows={pic.rows}
                      cells={blockCells(thumb, pic.columns, pic.rows)}
                    />
                  ) : (
                    <Image
                      key={`image-${image.n}`}
                      // shortcut: an unreadable PNG (over 4 MiB) falls back to the file, which draws a
                      // blank box over ssh; downscale it to { rgba } if such pastes turn up.
                      source={pngBytes.get(image.path) ? { png: pngBytes.get(image.path)! } : { file: image.path, format: 'png' }}
                      columns={pic.columns}
                      rows={pic.rows}
                      alt={`[Image #${image.n}]`}
                    />
                  )}
                </Box>
                {image.path !== null && drawPictures && !thumb ? (
                  <Button key={`view-${image.n}`} label={tileLabel(image.n, box.columns)} onPress={() => press($, image)} />
                ) : (
                  <Text dimColor>#{image.n}</Text>
                )}
              </Box>
            )
          })}
          {hidden > 0 && <Text dimColor>+{hidden}</Text>}
        </Box>
        {below}
      </Box>
    )
  })

  // Under a sent message, a button per image it carried, so it opens big after the band is gone.
  // The images come from the message's transcript row, not its text: the text may quote an
  // older message's tag. Claude Code's own "⎿ [Image #n]" row below takes no hook, so the
  // message drops its lines of bare tags it carried instead of naming each image twice.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    // The tag in the text is the cheap gate: without one, no transcript read.
    if (e.surface !== 'terminal' || imageNumbers(e.props.text).length === 0) return next(e)
    if (!(await canDrawPictures($)) || !(await thumbnailsOn($))) return next(e)
    // Read while drawing: the band's bump (a sent row's ids found) redraws this row alone.
    await read($, { ...REDRAW, id: 'band' })
    const numbers = (await sentIds($, e.requestId)) ?? []
    const dir = numbers.length > 0 ? await imagesDir($) : undefined
    if (dir === undefined) return next(e)
    const shown: PastedImage[] = []
    const session = await $.session.id()
    for (const n of numbers) {
      // Kept once found: an image not found yet (its copy failed for now) is looked up again.
      const image = sent.get(`${session}#${n}`) ?? (await describe($, dir, n))
      if (image.path === null) continue
      sent.set(`${session}#${n}`, image)
      if (thumbs.get(image.path)) continue
      shown.push(image)
    }
    if (shown.length === 0) return next(e)
    const text = withoutTagLines(e.props.text, numbers)
    // A message of tags alone keeps them: an empty row would hide that the person sent it.
    const body = await next(text === '' ? e : { ...e, props: { ...e.props, text } })
    const { Box, Button } = $.ui.resolve(e)
    // Under deck's prompt box: in from the left as far as the box.
    const inset = e.viewport?.isFullscreen && e.props.origin.kind === 'composer' ? { marginLeft: bubbleInsets(e.viewport.columns).left } : {}
    return (
      <Box flexDirection="column">
        {body}
        <Box flexDirection="row" columnGap={1} {...inset}>
          {shown.map(image => (
            <Button key={`view-${image.n}`} label={`open #${image.n}`} onPress={() => press($, image)} />
          ))}
        </Box>
      </Box>
    )
  })
}
