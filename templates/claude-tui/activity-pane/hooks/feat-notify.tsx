import type { Hook } from 'claude-code'
import { atom, read, update } from 'claude-code'

import type { CommitRecord, ToolEntry } from '../types'
import type { Api } from './register'
import { CHANGE_TOOLS, baseName, env, fit, isTestCommand, oneLine, readTurnWork, transcriptPathOf } from './register'
import { elapsed } from './feat-running'

/** One finished thing worth telling the person about, keyed so it is told once. */
export type NotifyItem = { key: string; text: string; what?: string } & Partial<Where>

/** What is waiting to go out, and the keys already told. */
export type NotifyQueue = { pending: NotifyItem[]; seen: string[] }

export type Where = { project: string; session?: string }

export type Notice = { title: string; subtitle?: string; body: string[] }

export type TurnEnd = {
  reason: string
  durationMs: number
  agentId?: string
  answer?: string
  refusal?: { category: string | null; explanation: string | null }
}

export type TurnWork = { entries: readonly ToolEntry[]; commits: readonly CommitRecord[] }

export type ProjectPlace = { root: string; repoRoot?: string; top?: string; branch?: string }

export const COALESCE_MS = 5000
export const LONG_TURN_MS = 120_000
export const FALLBACK_TITLE = 'Claude'
export const MASK = '•••'
const SEEN_MAX = 200
const LINE_MAX = 240
const WHAT_MAX = 90
const WHAT_IN_BURST_MAX = 40
const SESSION_MAX = 50
const DETAIL_MAX = 80
const SUBJECT_MAX = 50
const SHOWN_IN_BURST = 3
const REQUESTS_KEPT = 20
const RUN_TIMEOUT_MS = 3000
const TITLE_SCAN_TIMEOUT_MS = 30_000
const TITLE_TAIL_BYTES = 262_144
const REDACT_WINDOW = 1000

const notifyOn = atom({ plugin: 'project-brain-activity', key: 'notify' } as const, true, { shape: 'notify-1' })

// A reload drops these: what was pending is lost, and the transitions that raise items are not replayed.
let queue: NotifyQueue = { pending: [], seen: [] }
let flushTimer: { cancel: () => void } | undefined
let osKind: 'darwin' | 'linux' | 'other' | undefined
let jtermSession: string | undefined
let requests: { turnId: string; what: string }[] = []
let whereCache: Where | undefined
let whereLoading: Promise<Where> | undefined
let titleScanned = false

// ---------------------------------------------------------------- queue

/** Adds an item unless its key was already told or is waiting; `isFirst` says a new burst starts. */
export const enqueue = (state: NotifyQueue, item: NotifyItem): { queue: NotifyQueue; isAdded: boolean; isFirst: boolean } => {
  if (state.seen.includes(item.key) || state.pending.some(one => one.key === item.key)) return { queue: state, isAdded: false, isFirst: false }
  return { queue: { ...state, pending: [...state.pending, item] }, isAdded: true, isFirst: state.pending.length === 0 }
}

/** Empties the pending list into one message, remembering its keys. */
export const drain = (state: NotifyQueue): { queue: NotifyQueue; notice: Notice | undefined } => {
  const notice = noticeOf(state.pending)
  const seen = [...state.seen, ...state.pending.map(one => one.key)].slice(-SEEN_MAX)
  return { queue: { pending: [], seen }, notice }
}

const projectOf = (item: NotifyItem): string => item.project ?? FALLBACK_TITLE

export const titleOf = (where: Partial<Where>): string => {
  const project = where.project ?? FALLBACK_TITLE
  return where.session === undefined ? project : `${project} — ${where.session}`
}

const burstLine = (item: NotifyItem, isMixed: boolean): string =>
  [isMixed ? `${projectOf(item)}:` : '', item.what === undefined ? '' : `${fit(item.what, WHAT_IN_BURST_MAX)} —`, item.text].filter(part => part !== '').join(' ')

export const noticeOf = (items: readonly NotifyItem[]): Notice | undefined => {
  const first = items[0]
  if (first === undefined) return undefined
  if (items.length === 1) return { title: titleOf(first), ...(first.what === undefined ? {} : { subtitle: first.what }), body: [first.text] }
  const projects = [...new Set(items.map(projectOf))]
  const isMixed = projects.length > 1
  const shown = items.slice(0, SHOWN_IN_BURST).map(one => burstLine(one, isMixed))
  const rest = items.length - shown.length
  const title = isMixed ? `${items.length} terminaron en ${projects.length} proyectos` : `${projects[0]} · ${items.length} terminaron`
  return { title, body: rest > 0 ? [...shown, `y ${rest} más`] : shown }
}

// ---------------------------------------------------------------- text

const SECRET_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})/g,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g,
  /\bxox[abpor]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
]
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const AUTHORIZATION = /\b(Authorization:\s*[A-Za-z]+\s+)[^\s'"]+/gi
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s@]+@/gi
const SECRET_WORD = String.raw`(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)`
const SECRET_FLAG = new RegExp(String.raw`(--?[\w-]*${SECRET_WORD}[\w-]*(?:\s+|=))(?:"[^"]*"|'[^']*'|[^\s"']+)`, 'gi')
const SECRET_ASSIGNMENT = new RegExp(String.raw`([\w.-]*${SECRET_WORD}[\w.-]{0,40}["']?\s{0,8}[:=]\s{0,8})(?:"[^"]*"|'[^']*'|[^\s"',;]{4,})`, 'gi')

export const redact = (line: string): string =>
  SECRET_SHAPES.reduce((text, shape) => text.replace(shape, MASK), line)
    .replace(BEARER, `$1${MASK}`)
    .replace(AUTHORIZATION, `$1${MASK}`)
    .replace(SECRET_FLAG, `$1${MASK}`)
    .replace(URL_CREDENTIALS, `$1${MASK}@`)
    .replace(SECRET_ASSIGNMENT, `$1${MASK}`)

const safeLine = (raw: string, max: number): string | undefined => {
  const line = redact(oneLine(raw).slice(0, REDACT_WINDOW))
  return line === '' ? undefined : fit(line, max)
}

const ATTACHMENT = /\[(?:Image|Pasted text|File) #\d+[^\]]*\]/gi
const MARKUP = /<[^>]+>/g
const LEADING_MARKERS = /^(?:#+|[-*>]|\d+[.)])\s+/

export const requestOf = (text: string): string | undefined => {
  const first = text
    .split('\n')
    .map(line => oneLine(line.replace(ATTACHMENT, ' ').replace(MARKUP, ' ')).replace(LEADING_MARKERS, ''))
    .find(line => line !== '')
  return first === undefined ? undefined : safeLine(first, WHAT_MAX)
}

const ASKS_BACK = /[?？][\s*_)`"'»]*$/

export const asksBack = (answer: string): boolean => {
  const last = answer
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .at(-1)
  return last !== undefined && ASKS_BACK.test(last)
}

export const isLongMainTurn = (e: TurnEnd): boolean => e.agentId === undefined && e.reason !== 'aborted' && e.durationMs >= LONG_TURN_MS

/** The line a main turn of over two minutes raises; nothing for a short or interrupted one. */
export const turnLine = (e: TurnEnd, result: readonly string[] = []): string | undefined => {
  if (!isLongMainTurn(e)) return undefined
  const took = elapsed(e.durationMs)
  if (e.reason === 'error') return `✗ Falló: ${safeLine(e.answer ?? '', DETAIL_MAX) ?? 'error de la API'} · ${took}`
  if (e.reason === 'refusal') {
    const category = e.refusal?.category
    return `⊘ El modelo rechazó el turno${category ? ` (${oneLine(category)})` : ''} · ${took}`
  }
  const head = asksBack(e.answer ?? '') ? '❓ Espera tu respuesta' : '✓ Terminó'
  return [head, took, ...result].join(' · ')
}

const subjectOf = (commit: CommitRecord): string => `«${fit(oneLine(commit.subject), SUBJECT_MAX)}»`

const commitFact = (commits: readonly CommitRecord[]): string | undefined => {
  const last = commits.reduce<CommitRecord | undefined>((newest, one) => (newest === undefined || one.at >= newest.at ? one : newest), undefined)
  if (last === undefined) return undefined
  return commits.length === 1 ? `commit ${subjectOf(last)}` : `${commits.length} commits, el último ${subjectOf(last)}`
}

const filesFact = (count: number): string | undefined => {
  if (count === 0) return undefined
  return count === 1 ? '1 archivo cambiado' : `${count} archivos cambiados`
}

const testsFact = (entry: ToolEntry | undefined): string | undefined => {
  if (entry === undefined) return undefined
  return entry.status === 'ok' ? 'tests pasaron' : 'tests fallaron'
}

export const turnResult = (work: TurnWork, since: number): string[] => {
  const entries = work.entries.filter(one => one.startedAt >= since)
  const commits = work.commits.filter(one => one.at >= since)
  const changed = new Set(entries.filter(one => CHANGE_TOOLS.has(one.tool) && one.status === 'ok' && one.file !== undefined).map(one => one.file))
  const lastTest = entries.filter(one => one.command !== undefined && isTestCommand(one.command) && (one.status === 'ok' || one.status === 'error')).at(-1)
  return [commitFact(commits) ?? filesFact(changed.size), testsFact(lastTest)].filter((fact): fact is string => fact !== undefined)
}

export const projectLabel = (place: ProjectPlace): string => {
  const name = baseName(place.repoRoot ?? place.top ?? place.root)
  if (place.top === undefined || place.repoRoot === undefined || place.top === place.repoRoot) return name
  const isBranch = place.branch !== undefined && place.branch !== '' && place.branch !== 'HEAD'
  return `${name} · ${isBranch ? place.branch : baseName(place.top)}`
}

const TITLE_FIELD = /"(customTitle|aiTitle)":"((?:[^"\\]|\\.)*)"/g
const TITLE_GREP = '"(customTitle|aiTitle)":"([^"\\\\]|\\\\.)*"'

const decoded = (raw: string): string => {
  try {
    return String(JSON.parse(`"${raw}"`))
  } catch {
    return ''
  }
}

export const sessionTitleOf = (found: string): string | undefined => {
  const titles = [...found.matchAll(TITLE_FIELD)].map(match => ({ kind: match[1], value: safeLine(decoded(match[2] ?? ''), SESSION_MAX) }))
  const latest = (kind: string) => titles.filter(one => one.kind === kind && one.value !== undefined).at(-1)?.value
  return latest('customTitle') ?? latest('aiTitle')
}

/** AppleScript string literal body: backslashes and quotes escaped, one line. */
export const appleScriptText = (value: string): string => oneLine(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')

const APPLESCRIPT_NEWLINE = '\\n'

export const engineText = (notice: Notice): string => [notice.subtitle, notice.body.join(' | ')].filter(part => part !== undefined && part !== '').join(' — ')

export const jtermNotifyArgv = (session: string, notice: Notice): string[] =>
  ['jt', 'notify', '--session', session, '--title', oneLine(notice.title), '--', oneLine(engineText(notice))]

/** The argv that raises a desktop notification on this system; none where there is no known command. */
export const osNotifyArgv = (kind: 'darwin' | 'linux' | 'other', notice: Notice): string[] | undefined => {
  if (kind === 'darwin') {
    const body = notice.body.map(appleScriptText).join(APPLESCRIPT_NEWLINE)
    const subtitle = notice.subtitle === undefined ? '' : ` subtitle "${appleScriptText(notice.subtitle)}"`
    return ['/usr/bin/osascript', '-e', `display notification "${body}" with title "${appleScriptText(notice.title)}"${subtitle}`]
  }
  if (kind === 'linux') return ['notify-send', '--app-name=Claude', '--', oneLine(notice.title), [notice.subtitle, ...notice.body].filter((line): line is string => line !== undefined).map(oneLine).join('\n')]
  return undefined
}

/** `/<pane command> notify on|off|test`: the new setting, a test, or a status read; undefined for any other args. */
export const parseNotifyArgs = (args: string): 'on' | 'off' | 'test' | 'status' | undefined => {
  const words = args.trim().toLowerCase().split(/\s+/)
  if (words[0] !== 'notify') return undefined
  const word = words[1] ?? ''
  if (word === '') return 'status'
  if (word === 'on' || word === 'off' || word === 'test') return word
  return undefined
}

// ---------------------------------------------------------------- engine

function quietRun($: Api, argv: string[]) {
  return $.process.run(argv, { timeoutMs: RUN_TIMEOUT_MS }).catch(() => undefined)
}

const GREP_ANSWERED = new Set([0, 1])

async function readTitles($: Api, transcript: string): Promise<string> {
  const scan = titleScanned
    ? ['/usr/bin/tail', '-c', String(TITLE_TAIL_BYTES), transcript]
    : ['/usr/bin/grep', '-a', '-o', '-E', TITLE_GREP, transcript]
  const found = await $.process.run(scan, { timeoutMs: TITLE_SCAN_TIMEOUT_MS }).catch(() => undefined)
  if (found?.exitCode !== undefined && found.exitCode !== null && GREP_ANSWERED.has(found.exitCode)) titleScanned = true
  return found?.stdout ?? ''
}

async function loadWhere($: Api): Promise<Where> {
  const [root, repo, id, home] = await Promise.all([$.session.root(), $.session.repo().catch(() => null), $.session.id(), env($, 'HOME')])
  const [git, titles] = await Promise.all([
    quietRun($, ['git', '-C', root, 'rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD']),
    home === '' ? '' : readTitles($, transcriptPathOf(home, root, id)),
  ])
  const [top, branch] = git?.exitCode === 0 ? git.stdout.trim().split('\n') : []
  const session = sessionTitleOf(titles) ?? whereCache?.session
  whereCache = { project: projectLabel({ root, repoRoot: repo?.root, top, branch }), ...(session === undefined ? {} : { session }) }
  return whereCache
}

export function whereOf($: Api): Promise<Where> {
  whereLoading ??= loadWhere($).finally(() => {
    whereLoading = undefined
  })
  return whereLoading
}

async function currentWhere($: Api): Promise<Where | undefined> {
  return whereCache ?? (await whereOf($).catch(() => undefined))
}

const safeItem = ({ what, project, session, ...item }: NotifyItem): NotifyItem => {
  const shown = what === undefined ? undefined : safeLine(what, WHAT_MAX)
  const place = project === undefined ? undefined : safeLine(project, SESSION_MAX * 2)
  const named = session === undefined ? undefined : safeLine(session, SESSION_MAX)
  return {
    ...item,
    text: safeLine(item.text, LINE_MAX) ?? '',
    ...(shown === undefined ? {} : { what: shown }),
    ...(place === undefined ? {} : { project: place }),
    ...(named === undefined ? {} : { session: named }),
  }
}

/** Queues one finished thing; the first of a burst starts the 5 s window that coalesces the rest. */
export async function notify($: Api, item: NotifyItem): Promise<void> {
  if (!(await read($, notifyOn))) return
  const where = item.project === undefined ? await currentWhere($) : undefined
  const added = enqueue(queue, safeItem({ ...where, ...item }))
  queue = added.queue
  if (!added.isFirst) return
  flushTimer?.cancel()
  flushTimer = $.clock.after(COALESCE_MS, () => {
    flushTimer = undefined
    void flushNotify($).catch(() => undefined)
  })
}

/** Sends what the window gathered, unless the person turned notifications off. */
export async function flushNotify($: Api): Promise<void> {
  const drained = drain(queue)
  queue = drained.queue
  if (drained.notice === undefined || !(await read($, notifyOn))) return
  await sendNotification($, drained.notice)
}

async function currentJtermSession($: Api): Promise<string> {
  jtermSession ??= (await env($, 'TERM_PROGRAM')) === 'jterm' ? await env($, 'T_SESSION_ID') : ''
  return jtermSession
}

async function isSentByJterm($: Api, notice: Notice): Promise<boolean> {
  const session = await currentJtermSession($)
  return session !== '' && (await quietRun($, jtermNotifyArgv(session, notice)))?.exitCode === 0
}

/** The engine's own channel first; then jterm, whose notification leads back to this session; the system's notifier last. */
export async function sendNotification($: Api, notice: Notice): Promise<string> {
  const sent = await $.ui.notify(engineText(notice), { title: notice.title }).catch(() => undefined)
  if (sent?.isSent === true && sent.channel !== 'terminal_bell') return sent.channel
  if (sent?.isSent === false && sent.reason !== 'no-channel') return sent.reason
  if (await isSentByJterm($, notice)) return 'jterm'
  const argv = osNotifyArgv(await systemKind($), notice)
  if (argv === undefined) return sent?.isSent === true ? sent.channel : 'no-channel'
  const ran = await $.process.run(argv, { timeoutMs: 5000 }).catch(() => undefined)
  return ran?.exitCode === 0 ? argv[0] ?? 'os' : 'os-failed'
}

export async function systemKind($: Api): Promise<'darwin' | 'linux' | 'other'> {
  if (osKind !== undefined) return osKind
  const ran = await $.process.run(['uname', '-s'], { timeoutMs: 3000 }).catch(() => undefined)
  const name = ran?.exitCode === 0 ? ran.stdout.trim() : ''
  osKind = name === 'Darwin' ? 'darwin' : name === 'Linux' ? 'linux' : 'other'
  return osKind
}

/** Answers `/<pane command> notify …`; undefined when the args are not about notifications. */
export async function notifyCommand($: Api, command: string, args: string): Promise<{ text: string } | undefined> {
  const asked = parseNotifyArgs(args)
  if (asked === undefined) return undefined
  if (asked === 'on' || asked === 'off') {
    await update($, notifyOn, () => asked === 'on')
    return { text: asked === 'on' ? 'Notificaciones del sistema activadas.' : 'Notificaciones del sistema desactivadas.' }
  }
  if (asked === 'test') {
    const where = await whereOf($).catch(() => ({ project: FALLBACK_TITLE }))
    const channel = await sendNotification($, { title: titleOf(where), subtitle: 'Prueba del panel de actividad', body: ['✓ Así se verá cuando algo termine'] })
    return { text: `Notificación de prueba enviada (${channel}).` }
  }
  const isOn = await read($, notifyOn)
  return { text: `Notificaciones del sistema: ${isOn ? 'activadas' : 'desactivadas'}. Usa /${command} notify on|off|test.` }
}

const takeRequest = (turnId: string): string | undefined => {
  const found = requests.find(one => one.turnId === turnId)?.what
  requests = requests.filter(one => one.turnId !== turnId)
  return found
}

export async function notifyTurnStart($: Api, e: Parameters<Hook<'turn.start'>>[1], next: Parameters<Hook<'turn.start'>>[2]): Promise<Awaited<ReturnType<Hook<'turn.start'>>>> {
  const what = e.agentId === undefined ? requestOf(e.text) : undefined
  if (what !== undefined) requests = [...requests.filter(one => one.turnId !== e.turnId), { turnId: e.turnId, what }].slice(-REQUESTS_KEPT)
  if (e.agentId === undefined) void whereOf($).catch(() => undefined)
  return next(e)
}

export async function notifyTurnComplete($: Api, e: Parameters<Hook<'turn.complete'>>[1], next: Parameters<Hook<'turn.complete'>>[2]): Promise<Awaited<ReturnType<Hook<'turn.complete'>>>> {
  const endedAt = await $.clock.now()
  const done = await next(e)
  const what = takeRequest(e.turnId)
  if (!isLongMainTurn(e)) return done
  const since = endedAt - e.durationMs
  const work = await readTurnWork($).catch(() => ({ entries: [], commits: [] }))
  const line = turnLine(e, turnResult(work, since))
  if (line !== undefined) await notify($, { key: `turn:${e.turnId}`, text: line, ...(what === undefined ? {} : { what }) }).catch(() => undefined)
  return done
}
