import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { ProtocolError } from '../protocol/types.js'
import type {
  BridgeEvent,
  SkillCatalogEntry,
  StatusSnapshot,
  WorktreeActionParams,
  WorktreeActionResult,
  WorktreeEntry,
  WorktreeListParams,
  WorktreeListResult,
} from '../protocol/types.js'
import { mapBridgeError, type BuildStatusOptions } from './bridge-utils.js'
import type { DshAgent, DshContext, DshSession, DshWorktrees } from './dsh-types.js'
import { getOptionalService } from './dsh-types.js'
import type { SessionAdapter } from './session-adapter.js'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const result = await execFileAsync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: 3_000,
      maxBuffer: 1024 * 1024,
    })
    return result.stdout
  } catch {
    return undefined
  }
}

interface ParsedWorktree {
  readonly path: string
  readonly branch?: string
}

function parsePorcelain(output: string): ParsedWorktree[] {
  const items: ParsedWorktree[] = []
  for (const block of output.split(/\n\s*\n/)) {
    let worktreePath: string | undefined
    let branch: string | undefined
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) worktreePath = line.slice('worktree '.length)
      else if (line.startsWith('branch refs/heads/')) branch = line.slice('branch refs/heads/'.length)
    }
    if (worktreePath !== undefined) items.push({ path: worktreePath, ...(branch === undefined ? {} : { branch }) })
  }
  return items
}

function pathContains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function isManagedPoolPath(repositoryRoot: string, candidate: string): boolean {
  const relative = path.relative(repositoryRoot, candidate)
  const normalized = relative.split(path.sep).join('/')
  return normalized === '.agents/worktrees' || normalized.startsWith('.agents/worktrees/')
}

export interface WorktreeAdapterDeps {
  readonly sessions: SessionAdapter
  readonly emit: (event: BridgeEvent) => void
  buildStatus(agent: DshAgent, session: DshSession, options?: BuildStatusOptions): Promise<StatusSnapshot>
  listSkillsFor(agent?: DshAgent, cwd?: string): Promise<SkillCatalogEntry[]>
}

export interface WorktreeAdapter {
  listWorktrees(params: WorktreeListParams): Promise<WorktreeListResult>
  runWorktreeAction(params: WorktreeActionParams): Promise<WorktreeActionResult>
}

export function createWorktreeAdapter(ctx: DshContext, deps: WorktreeAdapterDeps): WorktreeAdapter {
  const worktreeService = (): DshWorktrees | undefined => getOptionalService<DshWorktrees>(ctx, 'worktrees')

  const listWorktrees = async (params: WorktreeListParams): Promise<WorktreeListResult> => {
    const active = deps.sessions.requireActive(params.sessionId)
    const currentPath = ctx.workingDirectory.get(active.session) ?? await ctx.workingDirectory.ensure(active.agent)
    const output = await git(currentPath, ['worktree', 'list', '--porcelain'])
    if (output === undefined) return { isGitRepo: false, currentPath, items: [] }
    const parsed = parsePorcelain(output)
    if (parsed.length === 0) return { isGitRepo: false, currentPath, items: [] }
    const repositoryRoot = parsed[0]?.path
    const items: WorktreeEntry[] = parsed.map((item) => ({
      path: item.path,
      ...(item.branch === undefined ? {} : { branch: item.branch }),
      name: path.basename(item.path),
      active: pathContains(item.path, currentPath),
      managed: repositoryRoot !== undefined && item.path !== repositoryRoot && isManagedPoolPath(repositoryRoot, item.path),
    }))
    return {
      isGitRepo: true,
      ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
      currentPath,
      items,
    }
  }

  const runWorktreeAction = async (params: WorktreeActionParams): Promise<WorktreeActionResult> => {
    try {
      const active = deps.sessions.requireActive(params.sessionId)
      const worktrees = worktreeService()
      if (worktrees === undefined) throw new ProtocolError('WORKTREE_UNAVAILABLE', 'worktrees service is not available')
      let result
      if (params.action === 'create') {
        result = await worktrees.create(active.agent, {
          ...(params.name === undefined ? {} : { name: params.name }),
          ...(params.from === undefined ? {} : { from: params.from }),
        })
      } else if (params.action === 'enter') {
        result = await worktrees.enter(active.agent, { name: params.name })
      } else {
        result = await worktrees.exit(active.agent)
      }
      const currentPath = await ctx.workingDirectory.ensure(active.agent)
      const status = await deps.buildStatus(active.agent, active.session, { fresh: true })
      const scopedSkills = await deps.listSkillsFor(active.agent, currentPath)
      deps.emit({ kind: 'status.updated', status })
      return {
        path: currentPath,
        ...(result.branch === undefined ? {} : { branch: result.branch }),
        ...(result.repositoryRoot === undefined ? {} : { repositoryRoot: result.repositoryRoot }),
        status,
        skills: scopedSkills,
      }
    } catch (error) {
      throw mapBridgeError(error, 'WORKTREE_ACTION_FAILED')
    }
  }

  return { listWorktrees, runWorktreeAction }
}
