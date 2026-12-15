import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { On } from 'claude-code'

const BAND = {
  plugin: 'git-band',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

// git answers by arguments; anything missing exits 1.
type Repo = Record<string, string>

const MAIN_CLEAN: Repo = {
  'rev-parse --is-inside-work-tree': 'true',
  remote: 'origin',
  'symbolic-ref --short HEAD': 'main',
  'rev-parse --abbrev-ref @{u}': 'origin/main',
  'rev-list --left-right --count HEAD...@{u}': '0\t0',
  'rev-parse --verify --quiet origin/main': 'abc',
  'status --porcelain': '',
  'rev-parse --show-toplevel': '/repo',
  'rev-parse --verify --quiet HEAD': 'h1',
  'rev-parse --verify --quiet @{u}': 'u1',
  'config --get branch.main.remote': 'origin',
  'config --get branch.main.merge': 'refs/heads/main',
}

const MAIN_BEHIND: Repo = {
  ...MAIN_CLEAN,
  'rev-list --left-right --count HEAD...@{u}': '0\t2',
  'merge --ff-only --quiet u1': '',
}

const BRANCH_BEHIND: Repo = {
  'rev-parse --is-inside-work-tree': 'true',
  remote: 'origin',
  'symbolic-ref --short HEAD': 'feature',
  'rev-parse --verify --quiet origin/main': 'abc',
  'rev-list --left-right --count HEAD...origin/main': '1\t3',
  'status --porcelain': ' M a.txt\n?? b.txt\n',
  'rev-parse --verify --quiet HEAD': 'f1',
  'rev-list --count HEAD --not --remotes': '0',
}

// Folders by path: names ending in / are directories.
type Tree = Record<string, string[]>

function world(on: On, repo: Repo, tree: Tree = {}, runs: string[] = [], now = 0, env: Record<string, string> = {}) {
  const clock = mock.clock(on, { now })
  mock.env(on, { HOME: '/home/user', ...env })
  on('fs.list', async (_$, e) => {
    const path = (e.path ?? '').replace(/^[A-Za-z]:/, '').replace(/\\/g, '/')
    const names = tree[path]
    if (!names) return { deny: 'ENOENT' }
    return {
      value: names.map(n => ({
        name: n.replace(/\/$/, ''),
        kind: n.endsWith('/') ? ('dir' as const) : ('file' as const),
        size: 1,
        mtimeMs: 0,
        isLink: false,
      })),
    }
  })
  on('process.run', async (_$, e) => {
    const args = (e.argv[1] === '-c' && e.argv[2] === 'core.fsmonitor=false' ? e.argv.slice(3) : e.argv.slice(1)).join(' ')
    runs.push(args)
    const out = repo[args]
    return { value: { exitCode: out === undefined ? 1 : 0, stdout: out ?? '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('ui.render', async ($, e) => {
    if (e.component === 'AskUserQuestion') return { type: 'engine' as const, ref: 0 }
    const { Box } = $.ui.resolve(e)
    return <Box key="engine" />
  })
  return clock
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`main up to date (${surface})`, async ($, on) => {
    world(on, MAIN_CLEAN)
    await $.session.start({ cwd: '/repo', surface, isInteractive: true })
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Text', text: /✓/ })).toBeDefined()
    await ui.unmount()
  })

  test(`branch behind with changes (${surface})`, async ($, on) => {
    world(on, BRANCH_BEHIND)
    await $.session.start({ cwd: '/repo', surface, isInteractive: true })
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Text', text: /feature/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /↓3 from main/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /●2/ })).toBeDefined()
    await ui.unmount()
  })
}

test('main behind: Pull runs the fast-forward', async ($, on) => {
  const runs: string[] = []
  world(on, MAIN_BEHIND, {}, runs)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /↓2/ })).toBeDefined()
  await ui.press({ key: 'pull' })
  expect(runs).toContain('merge --ff-only --quiet u1')
  await ui.unmount()
})

test('unpushed commits: Push asks to confirm and the second click pushes', async ($, on) => {
  const runs: string[] = []
  const PUSH = 'push --quiet --no-follow-tags --recurse-submodules=no origin h1:refs/heads/main'
  world(on, { ...MAIN_CLEAN, 'rev-list --left-right --count HEAD...@{u}': '2\t0', [PUSH]: '' }, {}, runs)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.press({ key: 'push' })
  expect(runs.some(r => r.startsWith('push'))).toBe(false)
  expect((await ui.find({ key: 'push' }))?.text).toBe('⬆ push 2?')
  await ui.press({ key: 'push' })
  expect(runs).toContain(PUSH)
  await ui.unmount()
})

test('branch without upstream with commits: red ↑N, and Push creates the upstream', async ($, on) => {
  const runs: string[] = []
  const PUSH = 'push --quiet --no-follow-tags --recurse-submodules=no -u origin refs/heads/feature:refs/heads/feature'
  const repo: Repo = { ...BRANCH_BEHIND, 'rev-list --count HEAD --not --remotes': '2', [PUSH]: '' }
  world(on, repo, {}, runs)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /↑2 no upstream/ }))?.props.color).toBe('error')
  await ui.press({ key: 'push' })
  await ui.press({ key: 'push' })
  expect(runs).toContain(PUSH)
  await ui.unmount()
})

test('other branches and worktrees: one ⚠ with short names', async ($, on) => {
  const repo: Repo = {
    ...MAIN_CLEAN,
    'for-each-ref --format=%(refname:short) refs/heads': 'main\nclaude/fix-login-a1b2c3',
    'rev-list --count refs/heads/claude/fix-login-a1b2c3 --not --remotes': '1',
    'worktree list --porcelain': 'worktree /repo\nbranch refs/heads/main\n\nworktree /wt\nbranch refs/heads/claude/fix-login-a1b2c3\n',
    '-C /wt status --porcelain': ' M x\n M y\n',
  }
  world(on, repo)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /⚠ ↑1 ●2/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /fix-login ↑1 · fix-login ●2/ })).toBeDefined()
  await ui.unmount()
})

test('stash older than a day: red 📦N', async ($, on) => {
  world(on, { ...MAIN_CLEAN, 'stash list --format=%ct': '1' }, {}, [], 2 * 24 * 60 * 60_000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /📦1/ }))?.props.color).toBe('error')
  await ui.unmount()
})

test('outside a repo: «no git»', async ($, on) => {
  world(on, {})
  await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /no git/ })).toBeDefined()
  await ui.unmount()
})

test('question (AskUserQuestion): the git line on top, without buttons', async ($, on) => {
  world(on, MAIN_BEHIND)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'git-band', component: 'AskUserQuestion', surface: 'desktop', props: { tool: 'AskUserQuestion', questions: [] } })
  expect(await ui.find({ type: 'Text', text: /↓2/ })).toBeDefined()
  expect(await ui.find({ key: 'pull' })).toBeUndefined()
  await ui.unmount()
})

test('resumed session without session.start: the render asks for state and the band shows', async ($, on) => {
  const clock = world(on, MAIN_CLEAN)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await clock.advance(1)
  expect(await ui.find({ type: 'Text', text: /✓/ })).toBeDefined()
  await ui.unmount()
})

test('context % on the right, and nothing before there is a figure', async ($, on) => {
  world(on, MAIN_CLEAN)
  let percent: number | undefined = 42
  on('session.usage', async () => ({ value: { startedAt: 0, context: { window: 200_000, tokens: 84_000, percent }, rateLimits: [], cost: 0 } as never }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  let ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /ctx 42%/ })).toBeDefined()
  await ui.unmount()
  percent = undefined
  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /ctx/ })).toBeUndefined()
  await ui.unmount()
})

const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 2_000, model: 'opus' }

function engineStep(on: On, usage = USAGE) {
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn' as const, usage }
  })
}

async function step($: Parameters<TestBody>[0]) {
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'opus', messageCount: 3 })) {
    // just drain the stream
  }
}

test('cache: minutes until it expires, then «0m $» (small context)', async ($, on) => {
  const clock = world(on, MAIN_CLEAN)
  engineStep(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await step($)
  let ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ key: 'cache' }))?.text).toBe('cache 60m')
  expect(await ui.find({ type: 'Text', text: /expires \d+:\d\d/ })).toBeDefined()
  await ui.unmount()
  await clock.advance(61 * 60_000)
  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ key: 'cache' }))?.text).toBe('cache 0m $')
  await ui.unmount()
})

test('cache: survives a relaunch via the store and shows a red «0m $$»', async ($, on) => {
  const clock = world(on, MAIN_CLEAN, {}, [], 2 * 60 * 60_000)
  mock.store(on, { 'cache-by-session': { s1: { at: 0, ttlMs: 60 * 60_000, model: 'opus', tokens: 200_000 } } })
  on('session.id', async () => ({ value: 's1' }))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await clock.advance(1)
  expect((await ui.find({ key: 'cache' }))?.text).toBe('cache 0m $$')
  expect((await ui.find({ type: 'Text', text: /cache 0m/ }))?.props.color).toBe('error')
  await ui.unmount()
})

const TRANSCRIPT: Tree = {
  '/home/user/.claude/projects': ['-other-project/'],
  '/home/user/.claude/projects/-other-project': ['s1.jsonl'],
}

test('last message: a chat resumed 3 days later shows «💤 3d» and the date on hover', async ($, on) => {
  const clock = world(on, MAIN_CLEAN, TRANSCRIPT, [], 3 * 24 * 60 * 60_000 + 5 * 60_000)
  on('session.id', async () => ({ value: 's1' }))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await clock.advance(1)
  expect((await ui.find({ key: 'idle' }))?.text).toBe('💤 3d')
  expect(await ui.find({ type: 'Text', text: /last message .+ \d+:\d\d · / })).toBeDefined()
  await ui.unmount()
})

test('last message: honours CLAUDE_CONFIG_DIR', async ($, on) => {
  const tree: Tree = { '/cfg/projects': ['-p/'], '/cfg/projects/-p': ['s1.jsonl'] }
  const clock = world(on, MAIN_CLEAN, tree, [], 3 * 24 * 60 * 60_000 + 5 * 60_000, { CLAUDE_CONFIG_DIR: '/cfg' })
  on('session.id', async () => ({ value: 's1' }))
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await clock.advance(1)
  expect((await ui.find({ key: 'idle' }))?.text).toBe('💤 3d')
  await ui.unmount()
})

test('last message: hidden under an hour, and while a turn runs', async ($, on) => {
  world(on, MAIN_CLEAN, TRANSCRIPT, [], 30 * 60_000)
  on('session.id', async () => ({ value: 's1' }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ key: 'idle' })).toBeUndefined()
  await ui.unmount()
})

test('hover: each sign says what it is on desktop, nothing in the terminal', async ($, on) => {
  world(on, BRANCH_BEHIND)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /uncommitted files/ })).toBeDefined()
  await ui.unmount()
  const term = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await term.find({ type: 'Text', text: /uncommitted files/ })).toBeUndefined()
  await term.unmount()
})

test('plan usage: 5h with its reset time and 7d, 0% once the window has reset', async ($, on) => {
  const HOUR = 60 * 60_000
  const t0 = Date.parse('2026-12-14T12:00:00Z')
  const clock = world(on, MAIN_CLEAN, {}, [], t0)
  const rateLimits = [
    { kind: 'five_hour', percentUsed: 73.4, resetsAt: new Date(t0 + HOUR).toISOString() },
    { kind: 'seven_day', percentUsed: 21, resetsAt: new Date(t0 + 72 * HOUR).toISOString() },
  ]
  on('session.usage', async () => ({ value: { startedAt: 0, context: { window: 200_000, tokens: 84_000, percent: 42 }, rateLimits, cost: 0 } as never }))
  const store: Record<string, unknown> = {}
  on('store.get', async (_$, e) => ({ value: store[e.key] }))
  on('store.set', async (_$, e) => {
    store[e.key] = e.value
    return { value: undefined }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /5h 73% ↺\d+:\d\d · 7d 21%/ }))?.props.color).toBe('warning')
  expect((store['git-band.usage'] as { wins: unknown[] }).wins.length).toBe(2)
  await clock.advance(2 * HOUR)
  await ui.unmount()
  const again = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await again.find({ type: 'Text', text: /5h — · 7d 21%/ })).toBeDefined()
  await again.unmount()
})

test('ahead/behind unreadable: «?» and no buttons, never a ✓', async ($, on) => {
  const repo: Repo = { ...MAIN_CLEAN }
  delete repo['rev-list --left-right --count HEAD...@{u}']
  world(on, repo)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: / \?$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /✓/ })).toBeUndefined()
  expect(await ui.find({ key: 'pull' })).toBeUndefined()
  expect(await ui.find({ key: 'push' })).toBeUndefined()
  await ui.unmount()
})

test('Pull does nothing if the upstream moved since the band was drawn', async ($, on) => {
  const runs: string[] = []
  const repo: Repo = { ...MAIN_BEHIND }
  world(on, repo, {}, runs)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  repo['rev-parse --verify --quiet @{u}'] = 'u2'
  await ui.press({ key: 'pull' })
  expect(runs.some(r => r.startsWith('merge'))).toBe(false)
  await ui.unmount()
})

test('Push confirmed for one commit does not push another', async ($, on) => {
  const runs: string[] = []
  const repo: Repo = { ...MAIN_CLEAN, 'rev-list --left-right --count HEAD...@{u}': '1\t0' }
  world(on, repo, {}, runs)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.press({ key: 'push' })
  repo['rev-parse --verify --quiet HEAD'] = 'h2'
  await ui.press({ key: 'push' })
  expect(runs.some(r => r.startsWith('push'))).toBe(false)
  await ui.unmount()
})

test('plan usage: an older reading never overwrites a newer one in the store', async ($, on) => {
  const HOUR = 60 * 60_000
  const t0 = Date.parse('2026-12-14T12:00:00Z')
  world(on, MAIN_CLEAN, {}, [], t0)
  const reset = new Date(t0 + HOUR).toISOString()
  on('session.usage', async () => ({ value: { startedAt: 0, context: { window: 200_000, tokens: 1, percent: 1 }, rateLimits: [{ kind: 'five_hour', percentUsed: 10, resetsAt: reset }], cost: 0 } as never }))
  const store: Record<string, unknown> = { 'git-band.usage': { at: t0 - 60_000, wins: [{ kind: 'five_hour', pct: 40, resetsAt: Date.parse(reset) }] } }
  on('store.get', async (_$, e) => ({ value: store[e.key] }))
  on('store.set', async (_$, e) => {
    store[e.key] = e.value
    return { value: undefined }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /5h 40%/ })).toBeDefined()
  expect((store['git-band.usage'] as { wins: { pct: number }[] }).wins[0]?.pct).toBe(40)
  await ui.unmount()
})

test('language: follows the system locale until one is picked', async ($, on) => {
  world(on, MAIN_BEHIND, {}, [], 0, { LANG: 'es_AR.UTF-8' })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ key: 'pull' }))?.text).toBe('⬇ Bajar')
  expect(await ui.find({ type: 'Text', text: /commits para bajar/ })).toBeDefined()
  await ui.unmount()
})

test('language: ⚙ opens the languages, a pick switches the band and is stored', async ($, on) => {
  world(on, MAIN_BEHIND)
  const store: Record<string, unknown> = {}
  on('store.get', async (_$, e) => ({ value: store[e.key] }))
  on('store.set', async (_$, e) => {
    store[e.key] = e.value
    return { value: undefined }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ key: 'pull' }))?.text).toBe('⬇ Pull')
  expect(await ui.find({ key: 'lang-es' })).toBeUndefined()
  await ui.press({ key: 'lang' })
  await ui.press({ key: 'lang-es' })
  expect(store['git-band.lang']).toBe('es')
  expect((await ui.find({ key: 'pull' }))?.text).toBe('⬇ Bajar')
  expect(await ui.find({ key: 'lang-es' })).toBeUndefined()
  await ui.unmount()
})

test('language: a stored pick wins over the locale', async ($, on) => {
  world(on, MAIN_BEHIND, {}, [], 0, { LANG: 'es_ES.UTF-8' })
  mock.store(on, { 'git-band.lang': 'en' })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ key: 'pull' }))?.text).toBe('⬇ Pull')
  await ui.unmount()
})
