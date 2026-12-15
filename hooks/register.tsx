import { atom, read, update } from 'claude-code'
import type { EngineInterface, ModelUsage, Register, RenderChildren, RenderInput } from 'claude-code'

import type { BranchUnpushed, CacheInfo, GitInfo, WorktreeDirty } from '../types'

// git-band: a band above the Claude Code prompt with the git state of the session's
// repo on the left and, on the right, time since the last message, the prompt-cache
// countdown, context % and plan usage (5h · 7d). It only reads: nothing is pulled or
// pushed unless you press a button, and it spends no tokens.
const info = atom({ plugin: 'git-band', key: 'info' } as const, null)
const cache = atom({ plugin: 'git-band', key: 'cache' } as const, null)

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0' }
const LOCAL_EVERY_MS = 60_000
const FETCH_EVERY_MS = 15 * 60_000

// Prompt cache TTL. Subscription sessions usually get 1h; it drops to 5m in some
// cases (e.g. usage overage), and the band detects that on its own.
const TTL_1H = 60 * 60_000
const TTL_5M = 5 * 60_000
// How much re-warming an expired cache hurts: the whole context is written again
// (2x input price), so it goes by tokens, not by %. Below COST_HIGH it is cheap
// (an empty session already starts around 85k tokens).
const COST_HIGH = 150_000
const COST_HIGHER = 300_000
const costOf = (tokens: number) => (tokens >= COST_HIGHER ? '$$$' : tokens >= COST_HIGH ? '$$' : '$')

// State saved by an older version may lack fields: it is completed with these
// before drawing, so the band never falls over.
const EMPTY: GitInfo = {
  branch: '?',
  upstream: null,
  head: null,
  upstreamHead: null,
  unknown: false,
  ahead: 0,
  behind: 0,
  base: null,
  baseBehind: 0,
  dirty: 0,
  fetchedAt: null,
  fetchFailed: false,
  hasRemote: true,
  remote: null,
  otherUnpushed: [],
  otherDirty: [],
  stash: 0,
  stashOldestAt: null,
}

// Every git call goes through here. `core.fsmonitor=false`: a repo's configured
// fsmonitor hook is a program, and the band's background `status` should not run it.
async function git($: EngineInterface, args: string[], timeoutMs = 5000): Promise<string | null> {
  try {
    const r = await $.process.run(['git', '-c', 'core.fsmonitor=false', ...args], { env: GIT_ENV, timeoutMs })
    return r.exitCode === 0 ? r.stdout.trim() : null
  } catch {
    return null
  }
}

// Ahead/behind against `ref`, or null if git could not tell (then the band shows
// `?`, never a ✓ it does not know).
async function counts($: EngineInterface, ref: string) {
  const r = await git($, ['rev-list', '--left-right', '--count', `HEAD...${ref}`])
  if (!r) return null
  const [ahead, behind] = r.split(/\s+/).map(Number)
  return Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead: ahead as number, behind: behind as number } : null
}

// Commits of `ref` that are on no known remote: what is lost if this machine is.
// Null if git could not tell.
async function localOnly($: EngineInterface, ref: string): Promise<number | null> {
  const r = await git($, ['rev-list', '--count', ref, '--not', '--remotes'])
  const n = r == null ? NaN : Number(r)
  return Number.isFinite(n) ? n : null
}

// The other local branches (worktree branches too) with commits on no remote.
// Without this, working in a worktree and going back to main showed ✓ with
// commits that only exist on this machine.
async function unpushedElsewhere($: EngineInterface, current: string): Promise<BranchUnpushed[]> {
  const refs = await git($, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
  const others = (refs ?? '').split('\n').map(l => l.trim()).filter(b => b && b !== current)
  const counted = await Promise.all(others.map(async (b): Promise<BranchUnpushed> => ({ branch: b, n: (await localOnly($, `refs/heads/${b}`)) ?? 0 })))
  return counted.filter(c => c.n)
}

// The repo's other worktrees with uncommitted files. A worktree whose folder is
// gone (prunable) makes `status` fail: it is skipped.
async function dirtyWorktrees($: EngineInterface, top: string | null): Promise<WorktreeDirty[]> {
  const list = await git($, ['worktree', 'list', '--porcelain'])
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase()
  const found = await Promise.all(
    (list ?? '').split(/\n\s*\n/).map(async (block): Promise<WorktreeDirty | null> => {
      const path = /^worktree (.+)$/m.exec(block)?.[1]?.trim()
      if (!path || (top && norm(path) === norm(top)) || /^bare$/m.test(block)) return null
      const status = await git($, ['-C', path, 'status', '--porcelain'])
      const n = status ? status.split('\n').filter(Boolean).length : 0
      if (!n) return null
      const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]?.trim()
      return { name: branch ?? path.split(/[\\/]/).pop() ?? path, n }
    }),
  )
  return found.filter((w): w is WorktreeDirty => w !== null)
}

// The stash is shared by every worktree and never reaches the remote: how many
// entries, and since when the oldest.
async function stashInfo($: EngineInterface): Promise<{ n: number; oldestAt: number | null }> {
  const r = await git($, ['stash', 'list', '--format=%ct'])
  const times = (r ?? '').split('\n').map(Number).filter(t => t > 0)
  return { n: times.length, oldestAt: times.length ? Math.min(...times) * 1000 : null }
}

async function snapshot($: EngineInterface, fetchFailed: boolean): Promise<GitInfo | 'nogit'> {
  if ((await git($, ['rev-parse', '--is-inside-work-tree'])) !== 'true') return 'nogit'

  // In batches: what depends on nothing runs at once (on Windows every git is a
  // new, expensive process).
  const [remotes, symbolic, upstream, onMain, onMaster, porcelain, top, stash, fetchHead, head, upstreamHead] = await Promise.all([
    git($, ['remote']),
    git($, ['symbolic-ref', '--short', 'HEAD']),
    git($, ['rev-parse', '--abbrev-ref', '@{u}']),
    git($, ['rev-parse', '--verify', '--quiet', 'origin/main']),
    git($, ['rev-parse', '--verify', '--quiet', 'origin/master']),
    git($, ['status', '--porcelain']),
    git($, ['rev-parse', '--show-toplevel']),
    stashInfo($),
    git($, ['rev-parse', '--git-path', 'FETCH_HEAD']),
    git($, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    git($, ['rev-parse', '--verify', '--quiet', '@{u}']),
  ])
  const hasRemote = Boolean(remotes)
  const names = (remotes ?? '').split('\n').filter(Boolean)
  const remote = names.includes('origin') ? 'origin' : (names[0] ?? null)
  const branch = symbolic ?? 'HEAD detached'
  const base = onMain !== null ? 'origin/main' : onMaster !== null ? 'origin/master' : null
  const dirty = porcelain ? porcelain.split('\n').filter(Boolean).length : 0

  const [up, orphan, vsBase, fetchedAt, otherUnpushed, otherDirty] = await Promise.all([
    upstream ? counts($, '@{u}') : null,
    // Without an upstream, ↑ is what is on no remote at all.
    !upstream && hasRemote && branch !== 'HEAD detached' ? localOnly($, 'HEAD') : 0,
    base && base !== upstream ? counts($, base) : null,
    fetchHead ? $.fs.stat(fetchHead).then(s => s.mtimeMs, () => null) : null,
    hasRemote ? unpushedElsewhere($, branch) : [],
    dirtyWorktrees($, top),
  ])

  // Ahead/behind that git could not read: shown as `?`, with no buttons.
  const unknown = upstream ? up == null : orphan == null
  return {
    branch,
    upstream,
    head,
    upstreamHead,
    unknown,
    ahead: (upstream ? up?.ahead : orphan) ?? 0,
    behind: up?.behind ?? 0,
    base,
    baseBehind: vsBase?.behind ?? 0,
    dirty,
    fetchedAt,
    fetchFailed,
    hasRemote,
    remote,
    otherUnpushed,
    otherDirty,
    stash: stash.n,
    stashOldestAt: stash.oldestAt,
  }
}

// --- Language -----------------------------------------------------------------
// Every word the band shows, per language. The ⚙ at the right end of the band
// switches it; the choice goes to the store (all sessions). Until someone picks
// one, it follows the system locale (LC_ALL, LC_MESSAGES, LANG): `es…` is Spanish,
// anything else English. To add a language: one entry in LANGS and one in STR.
type Lang = 'en' | 'es'
const LANGS: { id: Lang; name: string }[] = [
  { id: 'en', name: 'English' },
  { id: 'es', name: 'Español' },
]

const EN = {
  now: 'now',
  months: (n: number) => `${n}mo`,
  years: (n: number) => `${n}y`,
  today: 'today',
  yesterday: 'yesterday',
  tomorrow: 'tomorrow',
  days: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  monthNames: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  date: (d: Date, sameYear: boolean, time: string, days: string[], months: string[]) =>
    sameYear ? `${days[d.getDay()]} ${months[d.getMonth()]} ${d.getDate()} ${time}` : `${months[d.getMonth()]} ${d.getDate()} ${d.getFullYear()} ${time}`,
  lastMessage: 'last message',
  changed: 'git: the repo changed since the band was drawn. Check it and press again.',
  pulled: (n: number, b: string) => `git: pulled ${n} commit(s) into ${b}`,
  pullFailed: 'git: could not fast-forward without touching local changes. Ask Claude to sort it out.',
  pushUnsupported: 'git: this branch needs a push the band does not do. Ask Claude.',
  pushed: (n: number, b: string) => `git: pushed ${n} commit(s) of ${b}`,
  pushFailed: 'git: push failed (credentials, or the remote moved?). Ask Claude to look at it.',
  cacheHover: (expired: boolean, time: string) => `prompt cache (estimate) ${expired ? 'expired' : 'expires'} ${time}`,
  contextUsed: 'context used',
  planUsage: 'plan usage',
  resets: (k: string, when: string) => `${k} resets ${when}`,
  asOf: (when: string) => `as of ${when}`,
  asOfMinutes: (m: number) => `as of ${m}m ago`,
  waiting: 'a window reset: waiting for the next response',
  noGit: 'no git',
  noRemote: 'no remote',
  noUpstream: 'no upstream',
  unreadable: 'could not read ahead/behind',
  upToDate: (u: string) => `up to date with ${u}`,
  toPull: (n: number) => `${n} commits to pull`,
  notPushed: (n: number) => `${n} commits not pushed`,
  currentBranch: 'current branch',
  fromBase: (b: string) => `from ${b}`,
  uncommitted: 'uncommitted files',
  stash: 'stash entries',
  stashOld: 'stash entries, one over a day old',
  fetchFailed: 'failed',
  pull: '⬇ Pull',
  push: '⬆ Push',
  pushConfirm: (n: number) => `⬆ push ${n}?`,
  cacheExpiredLine: (time: string, cost: string) => `cache expired ${time} ${cost}`,
  cacheLine: (m: number, time: string) => `cache ${m}m (expires ${time})`,
  drawFailed: 'could not draw (details in claude --debug)',
  language: 'language',
}

const ES: typeof EN = {
  now: 'ahora',
  months: (n: number) => `${n} ${n === 1 ? 'mes' : 'meses'}`,
  years: (n: number) => `${n} ${n === 1 ? 'año' : 'años'}`,
  today: 'hoy',
  yesterday: 'ayer',
  tomorrow: 'mañana',
  days: ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'],
  monthNames: ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'],
  date: (d: Date, sameYear: boolean, time: string, days: string[]) =>
    sameYear ? `${days[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1} ${time}` : `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()} ${time}`,
  lastMessage: 'último mensaje',
  changed: 'git: el repo cambió desde que se dibujó la franja. Revisalo y volvé a tocar.',
  pulled: (n: number, b: string) => `git: bajé ${n} commit(s) en ${b}`,
  pullFailed: 'git: no pude avanzar sin pisar cambios locales. Pedile a Claude que lo resuelva.',
  pushUnsupported: 'git: esta branch necesita un push que la franja no hace. Pedíselo a Claude.',
  pushed: (n: number, b: string) => `git: subí ${n} commit(s) de ${b}`,
  pushFailed: 'git: el push falló (¿credenciales, o el remoto avanzó?). Pedile a Claude que lo mire.',
  cacheHover: (expired: boolean, time: string) => `cache del prompt (estimado) ${expired ? 'venció' : 'vence'} ${time}`,
  contextUsed: 'contexto usado',
  planUsage: 'uso del plan',
  resets: (k: string, when: string) => `${k} vuelve ${when}`,
  asOf: (when: string) => `dato de ${when}`,
  asOfMinutes: (m: number) => `dato de hace ${m}m`,
  waiting: 'una ventana volvió: falta la próxima respuesta',
  noGit: 'sin git',
  noRemote: 'sin remoto',
  noUpstream: 'sin upstream',
  unreadable: 'no pude leer adelante/atrás',
  upToDate: (u: string) => `al día con ${u}`,
  toPull: (n: number) => `${n} commits para bajar`,
  notPushed: (n: number) => `${n} commits sin subir`,
  currentBranch: 'branch actual',
  fromBase: (b: string) => `de ${b}`,
  uncommitted: 'archivos sin commitear',
  stash: 'entradas del stash',
  stashOld: 'entradas del stash, una de más de un día',
  fetchFailed: 'falló',
  pull: '⬇ Bajar',
  push: '⬆ Subir',
  pushConfirm: (n: number) => `⬆ ¿subir ${n}?`,
  cacheExpiredLine: (time: string, cost: string) => `cache vencido ${time} ${cost}`,
  cacheLine: (m: number, time: string) => `cache ${m}m (vence ${time})`,
  drawFailed: 'no se pudo dibujar (detalle en claude --debug)',
  language: 'idioma',
}

const STR: Record<Lang, typeof EN> = { en: EN, es: ES }
const LANG_STORE = 'git-band.lang'
const LANG_RELOAD_MS = 60_000
let lang: Lang = 'en'
let langLoadedAt = -Infinity
const t = () => STR[lang]

const langOf = (v: unknown): Lang | null => (LANGS.some(l => l.id === v) ? (v as Lang) : null)

// The stored choice, else the system locale. Re-read every minute, so a change
// made in another session arrives here too.
async function loadLang($: EngineInterface) {
  const now = await $.clock.now()
  if (now - langLoadedAt < LANG_RELOAD_MS) return
  langLoadedAt = now
  try {
    const stored = langOf(await $.store.get(LANG_STORE))
    if (stored) {
      lang = stored
      return
    }
  } catch {
    // No store: the locale decides.
  }
  const locale = ((await $.env.get('LC_ALL')) || (await $.env.get('LC_MESSAGES')) || (await $.env.get('LANG')) || '').toLowerCase()
  lang = locale.startsWith('es') ? 'es' : 'en'
}

let langPinned = false

function toggleLangPin($: EngineInterface) {
  langPinned = !langPinned
  $.ui.invalidate('ui.render')
}

async function pickLang($: EngineInterface, next: Lang) {
  lang = next
  langPinned = false
  $.ui.invalidate('ui.render')
  try {
    await $.store.set(LANG_STORE, next)
  } catch {
    // Not saved: this session keeps it until it reloads.
  }
}

// `⚙` at the right end; a click opens the languages to its left, the current one
// highlighted. (Click, not hover: in the terminal it would take the whole band.)
function langView($: EngineInterface, e: RenderInput<'AbovePrompt'>) {
  const { Box, Button, Text } = $.ui.resolve(e)
  return (
    <Box key="lang-box" flexShrink={0}>
      <Text dimColor> · </Text>
      {langPinned ? (
        <Box flexShrink={0}>
          <Text dimColor>{t().language}: </Text>
          {LANGS.map(l => (
            <Box key={`lang-${l.id}-box`} flexShrink={0}>
              <Button key={`lang-${l.id}`} label={l.name} variant={l.id === lang ? 'primary' : undefined} dimColor={l.id !== lang} onPress={() => void pickLang($, l.id)} />
              <Text> </Text>
            </Box>
          ))}
        </Box>
      ) : null}
      <Button key="lang" plain dimColor={!langPinned} label="⚙" onPress={() => toggleLangPin($)} />
    </Box>
  )
}

// Short age: «now», «5m», «3h», «2d».
const ago = (ms: number, now: number) => {
  const min = Math.max(0, Math.floor((now - ms) / 60_000))
  if (min < 1) return t().now
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`
}

let fetchFailed = false

// Last error, for the debug log.
let lastError: string | null = null

async function refresh($: EngineInterface) {
  try {
    const next = await snapshot($, fetchFailed)
    await update($, info, () => next)
    lastError = null
  } catch (err) {
    // If something fails, the last good state stays on screen.
    lastError = `refresh: ${String(err).slice(0, 200)}`
    $.ui.log(`git-band ${lastError}`, { to: 'debug' })
  }
  await noteLastActive($)
}

// --- Last message -------------------------------------------------------------
// Opening an old chat, there was no way to tell whether it was from today or from
// a year ago: `💤 3d` on the right says how long since the last message, and the
// date on hover. It comes from the transcript's mtime
// (`<config dir>/projects/<folder>/<session id>.jsonl`). The folder is the cwd the
// session STARTED in, not the current one: the current one is tried first, then all.
const IDLE_SHOW_MS = 60 * 60_000
const IDLE_SCAN_EVERY_MS = 10 * 60_000
let lastActiveAt: number | null = null
let transcriptDir: string | null = null
let scannedAt = -Infinity

async function configDir($: EngineInterface): Promise<string | null> {
  const custom = await $.env.get('CLAUDE_CONFIG_DIR')
  if (custom) return custom.replace(/[\\/]$/, '')
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  return home ? `${home}/.claude` : null
}

async function noteLastActive($: EngineInterface) {
  try {
    const dir = await configDir($)
    if (!dir) return
    const name = `${await $.session.id()}.jsonl`
    const root = `${dir}/projects`
    const mtimeIn = async (folder: string) => {
      try {
        return (await $.fs.list(`${root}/${folder}`)).find(f => f.name === name)?.mtimeMs ?? null
      } catch {
        return null
      }
    }
    const known = transcriptDir ? await mtimeIn(transcriptDir) : null
    if (known != null) {
      lastActiveAt = known
      return
    }
    // A new chat has no transcript until its first message: do not scan every minute.
    const now = await $.clock.now()
    if (now - scannedAt < IDLE_SCAN_EVERY_MS) return
    scannedAt = now
    const guess = (await $.session.cwd().catch(() => '')).replace(/[^A-Za-z0-9]/g, '-')
    const folders = [guess, ...(await $.fs.list(root)).filter(d => d.kind === 'dir' && d.name !== guess).map(d => d.name)]
    for (const folder of folders) {
      const m = await mtimeIn(folder)
      if (m != null) {
        transcriptDir = folder
        lastActiveAt = m
        return
      }
    }
  } catch {
    // No transcript in sight: simply not drawn.
  }
}

// `14h`, `3d`, `2mo`, `1y`: short, so it takes little room.
const idleText = (ms: number) => {
  const h = Math.floor(ms / (60 * 60_000))
  const d = Math.floor(h / 24)
  if (h < 24) return `${h}h`
  if (d < 60) return `${d}d`
  if (d < 365) return t().months(Math.floor(d / 30))
  return t().years(Math.floor(d / 365))
}

const hhmm = (ms: number) => {
  const d = new Date(ms)
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}

// `today 9:12`, `yesterday 18:20`, `Mon Oct 27 21:27`, `Oct 27 2025 21:27` (another year).
const whenText = (ms: number, now: number) => {
  const d = new Date(ms)
  const day = (t: number) => new Date(t).toDateString()
  const s = t()
  if (day(ms) === day(now)) return `${s.today} ${hhmm(ms)}`
  if (day(ms) === day(now - 24 * 60 * 60_000)) return `${s.yesterday} ${hhmm(ms)}`
  if (day(ms) === day(now + 24 * 60 * 60_000)) return `${s.tomorrow} ${hhmm(ms)}`
  return s.date(d, d.getFullYear() === new Date(now).getFullYear(), hhmm(ms), s.days, s.monthNames)
}

// When the last message was, or null if under an hour ago (or unknown).
const idleOf = (now: number) => (lastActiveAt != null && now - lastActiveAt >= IDLE_SHOW_MS ? lastActiveAt : null)

let idlePinned = false

function toggleIdlePin($: EngineInterface) {
  idlePinned = !idlePinned
  $.ui.invalidate('ui.render')
}

// `💤 3d` in view; on hover, or pinned with a click, the date to its left.
function idleView($: EngineInterface, e: RenderInput<'AbovePrompt'>, now: number) {
  const at = idleOf(now)
  if (at == null) return null
  const { Box, Button, Text } = $.ui.resolve(e)
  return (
    <Box>
      <Box key="idle-hover">
        {reveal($, e, idlePinned)(<Text dimColor>{t().lastMessage} {whenText(at, now)} · </Text>)}
        <Button key="idle" plain dimColor label={`💤 ${idleText(now - at)}`} onPress={() => toggleIdlePin($)} />
      </Box>
      <Text dimColor> · </Text>
    </Box>
  )
}

// Timers are lost when the mod reloads, and a reload does not always bring a
// session.start: they are started from the first event that arrives.
let timersOn = false
// The render already asked for the first refresh (see `ui.render`).
let kicked = false

function ensureTimers($: EngineInterface) {
  if (timersOn) return
  timersOn = true
  $.clock.after(20_000, () => refresh($))
  $.clock.every(LOCAL_EVERY_MS, () => tick($))
}

// Every minute: local state, and a fetch if the last one is older than 15 min.
async function tick($: EngineInterface) {
  const g = await read($, info)
  const now = await $.clock.now()
  const isStale = typeof g === 'object' && g !== null && g.hasRemote && (g.fetchedAt == null || now - g.fetchedAt > FETCH_EVERY_MS)
  await (isStale ? fetchAndRefresh($) : refresh($))
  // The cache countdown moves even when git does not: redraw anyway.
  $.ui.invalidate('ui.render')
}

async function fetchAndRefresh($: EngineInterface) {
  if (await git($, ['remote'])) {
    fetchFailed = (await git($, ['fetch', '--quiet'], 15_000)) === null
  }
  await refresh($)
}

const isMainBranch = (g: GitInfo) => g.branch === 'main' || g.branch === 'master'

// Pull: on main/master, behind, nothing of our own, and every count known.
const canPull = (g: GitInfo) => !g.unknown && isMainBranch(g) && g.upstream !== null && g.upstreamHead !== null && g.behind > 0 && g.ahead === 0

// Push: something to push, nothing to pull (diverged is a rebase, a job for a
// session), on a branch, and every count known.
const canPush = (g: GitInfo) =>
  !g.unknown && g.branch !== 'HEAD detached' && g.head !== null && (g.upstream !== null || g.remote != null) && g.ahead > 0 && g.behind === 0

// The state as shown, or null if none.
async function shown($: EngineInterface): Promise<GitInfo | null> {
  const g = await read($, info)
  return typeof g === 'object' && g !== null ? { ...EMPTY, ...g } : null
}

// A button acts only on what the band showed: the state is read again and must
// still be the same branch and commits, or nothing runs.
async function stillAsShown($: EngineInterface, was: GitInfo): Promise<GitInfo | null> {
  const now = await snapshot($, fetchFailed)
  if (now === 'nogit' || now.branch !== was.branch || now.head !== was.head || now.upstream !== was.upstream || now.upstreamHead !== was.upstreamHead) return null
  return now
}


// The «Pull» button: fast-forward only, to the upstream commit the band showed.
// If anything local is in the way, git refuses.
async function pull($: EngineInterface) {
  const was = await shown($)
  const g = was ? await stillAsShown($, was) : null
  if (!g || !canPull(g) || !g.upstreamHead) {
    await refresh($)
    $.ui.toast(t().changed)
    return
  }
  const ok = (await git($, ['merge', '--ff-only', '--quiet', g.upstreamHead], 15_000)) !== null
  await refresh($)
  $.ui.toast(ok ? t().pulled(g.behind, g.branch) : t().pullFailed)
}

// The «Push» button publishes, so it takes two clicks, and the second one pushes
// only what the first one was about: the same branch at the same commit.
const PUSH_CONFIRM_MS = 8_000
// A stash entry older than a day is no longer «just for a second»: red.
const STASH_OLD_MS = 24 * 60 * 60 * 1000
let pushAsked: { at: number; branch: string; head: string | null } | null = null

const pushConfirmingAt = (now: number) => (pushAsked && now - pushAsked.at <= PUSH_CONFIRM_MS ? pushAsked : null)

// Exactly one branch, never forced, no tags, no submodules: the refspec names the
// commit and the destination branch.
async function pushArgs($: EngineInterface, g: GitInfo): Promise<string[] | null> {
  const safe = ['push', '--quiet', '--no-follow-tags', '--recurse-submodules=no']
  if (!g.upstream) return g.remote ? [...safe, '-u', g.remote, `refs/heads/${g.branch}:refs/heads/${g.branch}`] : null
  const [remote, merge] = await Promise.all([git($, ['config', '--get', `branch.${g.branch}.remote`]), git($, ['config', '--get', `branch.${g.branch}.merge`])])
  // A local upstream (`.`) or an odd merge ref is a job for a session, not a button.
  if (!remote || remote === '.' || !merge?.startsWith('refs/heads/') || !g.head) return null
  return [...safe, remote, `${g.head}:${merge}`]
}

async function push($: EngineInterface) {
  const now = await $.clock.now()
  const was = await shown($)
  const asked = pushConfirmingAt(now)
  if (!was) return
  if (!asked || asked.branch !== was.branch || asked.head !== was.head) {
    pushAsked = { at: now, branch: was.branch, head: was.head }
    $.ui.invalidate('ui.render')
    // Goes back to «⬆ Push» on its own if not confirmed.
    $.clock.after(PUSH_CONFIRM_MS + 100, () => $.ui.invalidate('ui.render'))
    return
  }
  pushAsked = null
  const g = await stillAsShown($, was)
  const args = g && canPush(g) ? await pushArgs($, g) : null
  if (!g || !args) {
    await refresh($)
    $.ui.toast(g ? t().pushUnsupported : t().changed)
    return
  }
  const ok = (await git($, args, 30_000)) !== null
  await refresh($)
  $.ui.toast(ok ? t().pushed(g.ahead, g.branch) : t().pushFailed)
}

// --- Prompt cache -------------------------------------------------------------
// Every main-thread request that reads or writes the cache renews its TTL. The TTL
// is inferred: if after a pause of 5 to 60 min the request read from the cache at
// least half of the previous context, it lives 1h; otherwise 5m. Comparing against
// the context (not `read > 0`) matters: the system prompt has its own global cache,
// which is read even when the conversation's has expired.
async function noteCache($: EngineInterface, at: number, model: string, usage: ModelUsage) {
  const tokens = usage.cache_read_input_tokens + usage.cache_creation_input_tokens
  if (!tokens) return
  const prev = await currentCache($)
  let ttlMs = prev?.ttlMs ?? TTL_1H
  if (prev && prev.model === model) {
    const gap = at - prev.at
    if (gap > TTL_5M + 30_000 && gap < TTL_1H) {
      ttlMs = usage.cache_read_input_tokens >= prev.tokens / 2 ? TTL_1H : TTL_5M
    }
  }
  const c = { at, ttlMs, model, tokens: tokens + usage.input_tokens }
  await update($, cache, () => c)
  await saveCache($, c)
}

// The atom lives in memory: when the app relaunches the session (after sleep, or
// resuming a chat) it starts empty, and `cache 0m` vanished exactly when it
// matters. So each renewal also goes to `$.store`, per session. Two days are kept.
const CACHE_STORE = 'cache-by-session'
const CACHE_KEEP_MS = 2 * 24 * 60 * 60_000

async function saveCache($: EngineInterface, c: CacheInfo) {
  try {
    const id = await $.session.id()
    const all = (await $.store.get(CACHE_STORE)) as Record<string, CacheInfo> | undefined
    const kept = Object.fromEntries(Object.entries(all ?? {}).filter(([, v]) => cacheOf(v) && c.at - v.at < CACHE_KEEP_MS))
    await $.store.set(CACHE_STORE, { ...kept, [id]: c })
  } catch {
    // Without a store the cache still shows; it just does not survive a relaunch.
  }
}

// The current cache: the atom, or what was saved if the session was relaunched
// and has made no request yet. Read-only: the render cannot write the atom.
async function currentCache($: EngineInterface): Promise<CacheInfo | null> {
  const c = cacheOf(await read($, cache))
  if (c) return c
  try {
    const all = (await $.store.get(CACHE_STORE)) as Record<string, unknown> | undefined
    return cacheOf(all?.[await $.session.id()])
  } catch {
    return null
  }
}

// A state from another version may not have this shape: then it is not drawn.
const cacheOf = (c: unknown) => (c && typeof c === 'object' && typeof (c as CacheInfo).at === 'number' && typeof (c as CacheInfo).ttlMs === 'number' ? (c as CacheInfo) : null)

// What hover reveals: a hidden Box that shows while the pointer is over the Box
// with a `key` that holds it. ALWAYS to the left of what is hovered: pushing it
// would move it out from under the mouse and hide it again. In the terminal hover
// is unreliable, and with `isOpen` (pinned with a click) it is always shown.
function reveal($: EngineInterface, e: RenderInput<'AbovePrompt'>, isOpen: boolean) {
  const { Box } = $.ui.resolve(e)
  return e.surface === 'terminal' || isOpen
    ? (children: RenderChildren) => <Box>{children}</Box>
    : (children: RenderChildren) => (
        <Box display="none" hover={{ display: 'flex' }}>
          {children}
        </Box>
      )
}

// What each sign means: on hover, a short grey note beside it (`●2 (uncommitted
// files)`). On the side that does not move what is hovered: RIGHT for left-aligned
// git parts, LEFT for what is pinned right. Nothing in the terminal, nor without
// `withHover` (beside a question, where hover is not allowed).
function tip($: EngineInterface, e: RenderInput, key: string, label: string, side: 'left' | 'right', withHover: boolean, children: RenderChildren) {
  if (!withHover || e.surface === 'terminal') return children
  const { Box, Text } = $.ui.resolve(e)
  const hint = (
    <Box display="none" hover={{ display: 'flex' }}>
      <Text dimColor>{side === 'right' ? ` (${label})` : `${label} · `}</Text>
    </Box>
  )
  return (
    <Box key={`tip-${key}`} flexShrink={0}>
      {side === 'left' ? hint : null}
      {children}
      {side === 'right' ? hint : null}
    </Box>
  )
}

// Cache details pinned in view with a click on `cache 42m` (another click unpins).
let cachePinned = false

function toggleCachePin($: EngineInterface) {
  cachePinned = !cachePinned
  $.ui.invalidate('ui.render')
}

// `cache 42m` in view; `cache 0m $$` once expired, with what re-warming costs (red
// from `$$`), `⏳` in the last sixth of the TTL. On hover, or pinned with a click,
// to its left: the time it expires.
function cacheView($: EngineInterface, e: RenderInput<'AbovePrompt'>, c: CacheInfo | null, now: number) {
  if (!c) return null
  const { Box, Button, Text } = $.ui.resolve(e)
  const exp = c.at + c.ttlMs
  const left = exp - now
  const ttl = c.ttlMs < TTL_1H ? ' (5m)' : ''
  const isLow = left > 0 && left <= c.ttlMs / 6
  return (
    <Box>
      <Box key="cache-hover">
        {reveal($, e, cachePinned)(<Text dimColor>{t().cacheHover(left <= 0, hhmm(exp))} · </Text>)}
        {isLow ? <Text color="warning">⏳</Text> : null}
        {left <= 0 ? (
          <Button key="cache" plain onPress={() => toggleCachePin($)}>
            {c.tokens >= COST_HIGH ? <Text color="error">cache 0m {costOf(c.tokens)}{ttl}</Text> : <Text dimColor>cache 0m {costOf(c.tokens)}{ttl}</Text>}
          </Button>
        ) : (
          <Button key="cache" plain dimColor={!isLow} label={`cache ${Math.ceil(left / 60_000)}m${ttl}`} onPress={() => toggleCachePin($)} />
        )}
      </Box>
      <Text dimColor> · </Text>
    </Box>
  )
}

// Context % of the session, from what the status line already has (no tokens).
// Before the first response, or right after a compaction, there is no figure.
async function contextPercent($: EngineInterface): Promise<number | null> {
  try {
    return (await $.session.usage()).context.percent ?? null
  } catch {
    return null
  }
}

const ctxColor = (pct: number) => (pct >= 85 ? 'error' : pct >= 70 ? 'warning' : undefined)

// --- Plan usage -----------------------------------------------------------------
// `5h 12% ↺16:40 · 7d 21%`: the rate-limit windows every API response carries (the
// same as /usage), via `$.session.usage().rateLimits`. No endpoint, no credentials,
// no tokens. The quota is the account's, so the latest reading goes to the store
// and any session sees it, even a freshly opened one (which has no figure until its
// first response); readings are merged so the newest wins. A window whose reset
// has passed shows `—` until a new reading arrives.
type UsageWin = { kind: string; pct: number; resetsAt: number | null }
type UsageSnap = { at: number; wins: UsageWin[] }
const USAGE_STORE = 'git-band.usage'
const USAGE_RELOAD_MS = 60_000
const USAGE_KINDS: Record<string, string> = { five_hour: '5h', seven_day: '7d' }

let usageMem: UsageSnap | null = null
let usageOwnKey = ''
let usageLoadedAt = -Infinity

const usageOf = (v: unknown): UsageSnap | null => {
  const s = v as UsageSnap | null
  return s && typeof s.at === 'number' && Array.isArray(s.wins) && s.wins.every(w => w && typeof w.kind === 'string' && typeof w.pct === 'number') ? s : null
}

// Two readings of the same window: within one window usage only grows, so the
// later window wins, and in the same window the higher percent. This way an old
// reading (a session reloaded, another account's machine state) never overwrites
// a newer one, whoever writes last.
const SAME_WINDOW_MS = 5 * 60_000
function betterWin(a: UsageWin | undefined, b: UsageWin | undefined): UsageWin | undefined {
  if (!a || !b) return a ?? b
  const ra = a.resetsAt ?? 0
  const rb = b.resetsAt ?? 0
  if (Math.abs(ra - rb) > SAME_WINDOW_MS) return ra > rb ? a : b
  return b.pct > a.pct ? b : a
}

function mergeUsage(a: UsageSnap | null, b: UsageSnap | null): UsageSnap | null {
  if (!a || !b) return a ?? b
  const kinds = [...new Set([...a.wins, ...b.wins].map(w => w.kind))]
  const wins = kinds.map(k => betterWin(a.wins.find(w => w.kind === k), b.wins.find(w => w.kind === k))).filter((w): w is UsageWin => w != null)
  return { at: Math.max(a.at, b.at), wins }
}

async function currentUsage($: EngineInterface, now: number): Promise<UsageSnap | null> {
  let own: UsageSnap | null = null
  try {
    const wins = (await $.session.usage()).rateLimits
      .filter(r => USAGE_KINDS[r.kind])
      .map(r => ({ kind: r.kind, pct: r.percentUsed, resetsAt: r.resetsAt ? Date.parse(r.resetsAt) || null : null }))
    const key = JSON.stringify(wins)
    if (wins.length && key !== usageOwnKey) {
      usageOwnKey = key
      own = { at: now, wins }
    }
  } catch {
    // No figure of our own: the stored one stays.
  }
  if (own || now - usageLoadedAt >= USAGE_RELOAD_MS) {
    usageLoadedAt = now
    try {
      const stored = usageOf(await $.store.get(USAGE_STORE))
      const merged = mergeUsage(stored, own)
      if (own && merged && JSON.stringify(merged.wins) !== JSON.stringify(stored?.wins)) $.store.set(USAGE_STORE, merged).catch(() => {})
      usageMem = mergeUsage(usageMem, merged)
    } catch {
      // No store: only this session's.
      usageMem = mergeUsage(usageMem, own)
    }
  }
  return usageMem
}

// The window as it stands now: if its reset has passed, the figure is unknown
// (`5h —`) until a new reading arrives: another session may have used it already.
type ShownWin = { kind: string; pct: number | null; resetsAt: number | null }
const usageWin = (w: UsageWin, now: number): ShownWin => (w.resetsAt != null && w.resetsAt <= now ? { kind: w.kind, pct: null, resetsAt: null } : w)
const usageColor = (pct: number) => (pct >= 90 ? 'error' : pct >= 70 ? 'warning' : undefined)
// `5h 12% ↺16:40 · 7d 21%`: the 5-hour window carries its reset time in view.
const usageText = (s: UsageSnap, now: number) =>
  s.wins
    .map(w => usageWin(w, now))
    .map(w => `${USAGE_KINDS[w.kind]} ${w.pct == null ? '—' : `${Math.round(w.pct)}%`}${w.kind === 'five_hour' && w.resetsAt != null ? ` ↺${hhmm(w.resetsAt)}` : ''}`)
    .join(' · ')
const usageWorst = (s: UsageSnap, now: number) => Math.max(0, ...s.wins.map(w => usageWin(w, now).pct ?? 0))

// In view `5h 12% ↺16:40 · 7d 21%`; on hover, to its left: when each window resets
// and how old the reading is.
function usageView($: EngineInterface, e: RenderInput<'AbovePrompt'>, s: UsageSnap | null, now: number) {
  if (!s || !s.wins.length) return null
  const { Box, Text } = $.ui.resolve(e)
  const worst = usageWorst(s, now)
  const resets = s.wins
    .map(w => usageWin(w, now))
    .filter(w => w.resetsAt != null)
    .map(w => t().resets(USAGE_KINDS[w.kind] ?? w.kind, whenText(w.resetsAt as number, now)))
  const age = now - s.at >= 60 * 60_000 ? t().asOf(whenText(s.at, now)) : now - s.at >= 5 * 60_000 ? t().asOfMinutes(Math.floor((now - s.at) / 60_000)) : null
  const waiting = s.wins.some(w => usageWin(w, now).pct == null) ? [t().waiting] : []
  const detail = [t().planUsage, ...resets, ...waiting, ...(age ? [age] : [])].join(' · ')
  return (
    <Box key="usage-hover" flexShrink={0}>
      <Text> </Text>
      {e.surface === 'terminal' ? null : reveal($, e, false)(<Text dimColor>{detail} · </Text>)}
      <Text color={usageColor(worst)} dimColor={usageColor(worst) === undefined}>
        {usageText(s, now)}
      </Text>
    </Box>
  )
}

// The band's tree, or null to give the place back to the engine.
async function drawBand($: EngineInterface, e: RenderInput<'AbovePrompt'>) {
  const raw = await read($, info)
  if (raw == null) return null

  const { Box, Text } = $.ui.resolve(e)
  const now = await $.clock.now()
  const pct = await contextPercent($)
  const right = (
    <Box flexShrink={0}>
      {e.props.isWorking ? null : idleView($, e, now)}
      {cacheView($, e, await currentCache($), now)}
      {pct == null ? null : tip($, e, 'ctx', t().contextUsed, 'left', true, (
        <Text color={ctxColor(pct)} dimColor={ctxColor(pct) === undefined}>
          ctx {pct}%
        </Text>
      ))}
      {usageView($, e, await currentUsage($, now), now)}
      {langView($, e)}
    </Box>
  )

  if (raw === 'nogit') {
    return (
      <Box flexGrow={1} justifyContent="space-between">
        <Text dimColor>⎇ {t().noGit}</Text>
        {right}
      </Box>
    )
  }

  const g: GitInfo = { ...EMPTY, ...raw }
  return (
    <Box flexGrow={1} justifyContent="space-between">
      {gitParts($, e, g, now, true)}
      {right}
    </Box>
  )
}

// Claude's worktree branches are `claude/<name>-<6 hex>`: the band shows `<name>`.
// The suffix goes only if it has a digit (not `-facade`).
const shortBranch = (name: string) => name.replace(/^claude\//, '').replace(/-(?=[a-f]*\d)[0-9a-f]{6}$/, '')

// How many branches/worktrees the `⚠` detail names; the rest as `+K`.
const ELSEWHERE_MAX = 3

let elsewherePinned = false

function toggleElsewherePin($: EngineInterface) {
  elsewherePinned = !elsewherePinned
  $.ui.invalidate('ui.render')
}

// The git part of the band:
//   ⎇ main ✓ · ↻ 5m   /   ⎇ feature ↑1 · ↓3 from main · ●2 · ↻ 2d
// `↑N` is red: commits that only exist on this machine. Without `withButtons`
// (beside a question) there are no buttons or hover.
function gitParts($: EngineInterface, e: RenderInput, g: GitInfo, now: number, withButtons: boolean) {
  const { Box, Button, Text } = $.ui.resolve(e)
  const isMain = isMainBranch(g)
  const showPull = withButtons && canPull(g)
  const showPush = withButtons && canPush(g)
  const others = g.otherUnpushed ?? []
  const othersN = others.reduce((t, b) => t + b.n, 0)
  const dirtyWt = g.otherDirty ?? []
  const dirtyWtN = dirtyWt.reduce((t, w) => t + w.n, 0)
  const stashOld = g.stashOldestAt != null && now - g.stashOldestAt > STASH_OLD_MS
  const asked = pushConfirmingAt(now)
  const pushConfirming = asked != null && asked.branch === g.branch && asked.head === g.head
  const baseName = g.base?.replace(/^origin\//, '') ?? 'main'

  const sync = !g.hasRemote ? (
    <Text color="warning"> {t().noRemote}</Text>
  ) : g.unknown ? (
    tip($, e, 'sync', t().unreadable, 'right', withButtons, <Text color="warning"> ?</Text>)
  ) : !g.upstream && g.ahead ? (
    <Text color="error"> ↑{g.ahead} {t().noUpstream}</Text>
  ) : !g.upstream ? (
    <Text dimColor> {t().noUpstream}</Text>
  ) : g.ahead === 0 && g.behind === 0 ? (
    tip($, e, 'sync', t().upToDate(g.upstream), 'right', withButtons, <Text color="success"> ✓</Text>)
  ) : (
    <Box>
      {g.behind ? tip($, e, 'behind', t().toPull(g.behind), 'right', withButtons, <Text color="warning"> ↓{g.behind}</Text>) : null}
      {g.ahead ? tip($, e, 'ahead', t().notPushed(g.ahead), 'right', withButtons, <Text color="error"> ↑{g.ahead}</Text>) : null}
    </Box>
  )

  // Other branches and worktrees in a single `⚠ ↑N ●N`; the detail on hover, to its left.
  const elsewhere = othersN || dirtyWtN ? `⚠${othersN ? ` ↑${othersN}` : ''}${dirtyWtN ? ` ●${dirtyWtN}` : ''}` : ''
  const detail = [...others.map(b => `${shortBranch(b.branch)} ↑${b.n}`), ...dirtyWt.map(w => `${shortBranch(w.name)} ●${w.n}`)]
  const detailText = detail.slice(0, ELSEWHERE_MAX).join(' · ') + (detail.length > ELSEWHERE_MAX ? ` · +${detail.length - ELSEWHERE_MAX}` : '')

  // Every part with flexShrink 0: a Text that shrinks wraps its text and the band
  // turns into columns. The only one that gives way, truncated, is `↻`. Beside a
  // question the engine refuses these layout props: there they go without.
  const fit = withButtons ? { flexShrink: 1, minWidth: 0, overflow: 'hidden' as const } : {}
  const keep = withButtons ? { flexShrink: 0 } : {}
  return (
    <Box {...fit}>
      <Box {...keep}>
        {tip($, e, 'branch', t().currentBranch, 'right', withButtons, (
          <Box>
            <Text dimColor>⎇ </Text>
            <Text weight="semibold">{shortBranch(g.branch)}</Text>
          </Box>
        ))}
        {sync}
        {!isMain && g.base && g.baseBehind ? <Text color="warning"> · ↓{g.baseBehind} {t().fromBase(baseName)}</Text> : null}
        {g.dirty ? tip($, e, 'dirty', t().uncommitted, 'right', withButtons, <Text dimColor> · ●{g.dirty}</Text>) : null}
        {elsewhere ? <Text color="error"> · </Text> : null}
        {elsewhere && withButtons ? (
          <Box key="elsewhere-hover">
            {reveal($, e as RenderInput<'AbovePrompt'>, elsewherePinned)(<Text color="error">{detailText} </Text>)}
            <Button key="elsewhere" plain onPress={() => toggleElsewherePin($)}>
              <Text color="error">{elsewhere}</Text>
            </Button>
          </Box>
        ) : elsewhere ? (
          <Text color="error">{elsewhere}</Text>
        ) : null}
        {g.stash ? tip($, e, 'stash', stashOld ? t().stashOld : t().stash, 'right', withButtons, <Text color={stashOld ? 'error' : undefined} dimColor={!stashOld}>{` · 📦${g.stash}`}</Text>) : null}
      </Box>
      {!g.hasRemote ? null : g.fetchFailed ? (
        <Text color="error" wrap="truncate-end"> · ↻ {t().fetchFailed}</Text>
      ) : g.fetchedAt ? (
        <Text dimColor wrap="truncate-end"> · ↻ {ago(g.fetchedAt, now)}</Text>
      ) : null}
      <Box {...keep}>
        {showPull ? <Text> </Text> : null}
        {showPull ? <Button key="pull" label={t().pull} variant="primary" onPress={() => pull($)} /> : null}
        {showPush ? <Text> </Text> : null}
        {showPush ? (
          <Button key="push" label={pushConfirming ? t().pushConfirm(g.ahead) : t().push} variant={pushConfirming ? 'primary' : undefined} onPress={() => push($)} />
        ) : null}
      </Box>
    </Box>
  )
}

// Beside a question (AskUserQuestion) the band below can be covered: the same git
// line, without buttons or hover (not allowed there), plus context, usage and cache.
async function questionLine($: EngineInterface, e: RenderInput) {
  const raw = await read($, info)
  if (raw == null || raw === 'nogit') return null
  const { Box, Text } = $.ui.resolve(e)
  const pct = await contextPercent($)
  const g: GitInfo = { ...EMPTY, ...raw }
  const now = await $.clock.now()
  const c = await currentCache($)
  const usage = await currentUsage($, now)
  const exp = c ? c.at + c.ttlMs : 0
  const left = exp - now
  const idle = idleOf(now)
  return (
    <Box>
      {gitParts($, e, g, now, false)}
      {idle == null ? null : <Text dimColor>{` · 💤 ${idleText(now - idle)} (${whenText(idle, now)})`}</Text>}
      {pct == null ? null : <Text dimColor> · ctx {pct}%</Text>}
      {usage && usage.wins.length ? (
        <Text color={usageColor(usageWorst(usage, now))} dimColor={usageColor(usageWorst(usage, now)) === undefined}>
          {` · ${usageText(usage, now)}`}
        </Text>
      ) : null}
      {!c ? null : left <= 0 ? (
        <Text color={c.tokens >= COST_HIGH ? 'error' : undefined} dimColor={c.tokens < COST_HIGH}>
          {` · ${t().cacheExpiredLine(hhmm(exp), costOf(c.tokens))}`}
        </Text>
      ) : (
        <Text color={left <= c.ttlMs / 6 ? 'warning' : undefined} dimColor={left > c.ttlMs / 6}>
          {` · ${t().cacheLine(Math.ceil(left / 60_000), hhmm(exp))}`}
        </Text>
      )}
    </Box>
  )
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await loadLang($)
    await refresh($)
    ensureTimers($)
    return started
  })

  // Every main-thread request leaves the time and the cache usage.
  on('turn.step', async function* ($, e, next) {
    const at = await $.clock.now()
    const res = yield* next(e)
    if (e.agentId === undefined && res.usage) {
      try {
        await noteCache($, at, res.usage.model || e.model, res.usage)
      } catch {
        // The cache is an extra: it never breaks the turn.
      }
    }
    return res
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    ensureTimers($)
    await refresh($)
    return done
  })

  // Plan usage moved a point (or appeared): redraw without waiting for the minute.
  on('session.measure', async ($, e, next) => {
    const r = await next(e)
    if (e.changed.includes('rateLimits')) $.ui.invalidate('ui.render')
    return r
  })

  // The git line above the question card; the engine's node goes last.
  on('ui.render', { component: 'AskUserQuestion' }, async ($, e, next) => {
    const question = await next(e)
    try {
      await loadLang($)
      const line = await questionLine($, e)
      if (!line) return question
      const { Box } = $.ui.resolve(e)
      return (
        <Box flexDirection="column">
          {line}
          {question}
        </Box>
      )
    } catch {
      return question
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // A resumed session (old chat, machine back from sleep) relaunches the mod
    // without session.start: without this the band would not return until the end
    // of the first turn.
    // Timers are armed from the render too: after a reload the state survives but
    // the timers do not, and no other event may come for a while.
    ensureTimers($)
    await loadLang($)
    if (!kicked && (await read($, info)) == null) {
      kicked = true
      refresh($).then(() => $.ui.invalidate('ui.render'))
    }
    try {
      // With a survey (the app's feedback box) the band does not give way: it goes
      // on top and the engine's survey below, untouched.
      if (e.props.hasSurvey) {
        const survey = await next(e)
        const band = await drawBand($, e)
        if (!band) return survey
        const { Box } = $.ui.resolve(e)
        return (
          <Box flexDirection="column">
            {band}
            {survey}
          </Box>
        )
      }
      return (await drawBand($, e)) ?? next(e)
    } catch (err) {
      // Never vanish silently: if drawing fails, the band says so. The detail goes
      // to the debug log, not on screen, where it could show local paths.
      lastError = `render: ${String(err).slice(0, 200)}`
      $.ui.log(`git-band ${lastError}`, { to: 'debug' })
      const { Box, Text } = $.ui.resolve(e)
      return (
        <Box>
          <Text color="error">⎇ git-band: {t().drawFailed}</Text>
        </Box>
      )
    }
  })
}
