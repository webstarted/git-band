// Another local branch with commits that are on no remote.
export type BranchUnpushed = { branch: string; n: number }

// Another worktree of the repo with N uncommitted files (name: its branch or folder).
export type WorktreeDirty = { name: string; n: number }

export type GitInfo = {
  branch: string
  upstream: string | null
  // HEAD and upstream commits as shown, so Pull and Push act on exactly those.
  head: string | null
  upstreamHead: string | null
  // Ahead/behind could not be read: shown as `?`, with no buttons.
  unknown: boolean
  ahead: number
  behind: number
  base: string | null
  baseBehind: number
  dirty: number
  fetchedAt: number | null
  fetchFailed: boolean
  hasRemote: boolean
  // Remote used to create the upstream from the Push button (origin if present).
  remote: string | null
  // Other local branches (worktrees included) with commits only on this machine.
  otherUnpushed: BranchUnpushed[]
  // Other worktrees with uncommitted files.
  otherDirty: WorktreeDirty[]
  // Stash entries (shared by all worktrees) and when the oldest was made.
  stash: number
  stashOldestAt: number | null
}

// Main-thread prompt cache: when the last request that used it went out, with
// which TTL, for which model (the cache is per model) and how many tokens it held.
export type CacheInfo = {
  at: number
  ttlMs: number
  model: string
  tokens: number
}

declare module 'claude-code' {
  interface PluginState {
    'git-band': { info: GitInfo | 'nogit' | null; cache: CacheInfo | null }
  }
}
