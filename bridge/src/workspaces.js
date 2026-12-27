import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ApiError } from './errors.js'

const run = promisify(execFile)
const FETCH_TIMEOUT_MS = 15_000

/** A stable id in UUID form, so a workspace keeps its id when the bridge restarts. */
export function stableId(kind, value) {
  const hex = crypto.createHash('sha256').update(`${kind}:${value}`).digest('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-')
}

const subfolders = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => path.join(dir, entry.name))
  } catch {
    return []
  }
}

/** Reads the git folder, the repository and the branch of a checkout, without a git process for each one. */
export function readCheckout(dir) {
  const dotGit = path.join(dir, '.git')
  try {
    const isWorktree = fs.statSync(dotGit).isFile()
    const gitDir = isWorktree ? path.resolve(dir, fs.readFileSync(dotGit, 'utf8').replace(/^gitdir:\s*/, '').trim()) : dotGit
    const commonDir = isWorktree ? path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()) : gitDir
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    return { commonDir: fs.realpathSync(commonDir), branch: head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : null }
  } catch {
    return null
  }
}

/** A web address without credentials: the remote of a repository can hold a token. */
export function webUrl(remote) {
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(remote)
  let host, repository
  if (scp) [, host, repository] = scp
  else {
    try {
      const url = new URL(remote)
      if (url.protocol === 'file:') return remote
      host = url.hostname
      repository = url.pathname
    } catch {
      return remote
    }
  }
  return `https://${host}/${repository.replace(/^\/+/, '').replace(/\.git$/, '')}`
}

export class Workspaces {
  constructor({ workspacesRoot, ownWorkspacesRoot }) {
    this.workspacesRoot = workspacesRoot
    this.ownWorkspacesRoot = ownWorkspacesRoot
    this.projects = new Map()
  }

  async list() {
    const dirs = [this.workspacesRoot, this.ownWorkspacesRoot].flatMap(subfolders).flatMap(subfolders)
    const found = await Promise.all(dirs.map((dir) => this.#describe(dir)))
    return found.filter(Boolean)
  }

  async listProjects() {
    const projects = (await this.list()).map((workspace) => workspace.project)
    return [...new Map(projects.map((project) => [project.id, project])).values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  async #describe(dir) {
    const checkout = readCheckout(dir)
    if (!checkout) return null
    const realDir = fs.realpathSync(dir)
    return {
      id: stableId('workspace', realDir),
      dir: realDir,
      // The app finds the pull request through a branch that ends with the workspace name.
      name: checkout.branch?.split('/').pop() ?? path.basename(dir),
      createdAt: fs.statSync(dir).birthtime.toISOString(),
      project: await this.#project(checkout.commonDir, path.basename(path.dirname(dir))),
    }
  }

  async #project(commonDir, folderName) {
    if (!this.projects.has(commonDir)) {
      const remote = await run('git', ['--git-dir', commonDir, 'config', '--get', 'remote.origin.url']).then((result) => result.stdout.trim(), () => '')
      const gitRemote = remote ? webUrl(remote) : `file://${commonDir}`
      this.projects.set(commonDir, { id: stableId('project', commonDir), name: remote ? gitRemote.split('/').pop() : folderName, gitRemote, commonDir })
    }
    return this.projects.get(commonDir)
  }

  async create({ projectId, name, branch }) {
    const project = (await this.listProjects()).find((candidate) => candidate.id === projectId)
    if (!project) throw new ApiError(404, 'NOT_FOUND', 'The Mac does not have this project.')
    const git = (args, options) => run('git', ['--git-dir', project.commonDir, ...args], options)
    await git(['fetch', '--quiet', 'origin'], { timeout: FETCH_TIMEOUT_MS }).catch(() => {})
    const start = await this.#startPoint(git, branch)
    const slug = await this.#freeName(git, project, name)
    const dir = path.join(this.ownWorkspacesRoot, project.name, slug)
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    try {
      await git(['worktree', 'add', '--quiet', '--no-track', '-b', slug, dir, start])
    } catch (error) {
      throw new ApiError(400, 'INVALID_REQUEST', `Git could not create the workspace: ${String(error.stderr || error.message).trim().split('\n').pop()}`)
    }
    return this.#describe(dir)
  }

  async #startPoint(git, branch) {
    const candidates = branch ? [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`] : ['refs/remotes/origin/HEAD', 'HEAD']
    for (const candidate of candidates) {
      const commit = await git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]).then((result) => result.stdout.trim(), () => null)
      if (commit) return commit
    }
    throw new ApiError(400, 'INVALID_REQUEST', branch ? `The branch ${branch} does not exist.` : 'The repository has no commits.')
  }

  async #freeName(git, project, name) {
    const base = (name ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || `phone-${new Date().toISOString().slice(5, 16).replace(/\D/g, '')}`
    for (let suffix = 1; ; suffix++) {
      const candidate = suffix === 1 ? base : `${base}-${suffix}`
      const branchExists = await git(['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`]).then(() => true, () => false)
      if (!branchExists && !fs.existsSync(path.join(this.ownWorkspacesRoot, project.name, candidate))) return candidate
    }
  }
}
