// Production adapters for #125 publish/deploy. None of these are used unless
// all release-deploy.js checks pass (orchestration runs in runReleaseAction).
// Publish uses gh release with an EXPLICIT tag (never the branch name) and reads
// back the tag ref's real commit via git/ref/tags + git/tags peel (never branch
// HEAD or targetCommitish). Deploy has NO default CLI/shell executor because
// Hive must not build a generic deployment system (#184).
import { ReleaseError } from './release.js'

/** host/owner/repo -> { host, slug: owner/repo } for gh api endpoints and --hostname. */
function splitRepoKey(repoKey) {
  const parts = String(repoKey ?? '').split('/')
  if (parts.length === 3 && parts.every(Boolean)) return { host: parts[0], slug: parts[1] + '/' + parts[2] }
  throw new ReleaseError('RELEASE_ADAPTER_INVALID', 'repoKey 必须是完整 host/owner/repo 标识：' + String(repoKey))
}

async function runGh({ exec, env, ghEnvFor, ghPath, timeoutMs }, repoKey, args) {
  const split = splitRepoKey(repoKey)
  let childEnv
  try {
    childEnv = ghEnvFor ? await ghEnvFor(repoKey) : (env ?? process.env)
  } catch (error) {
    const err = new ReleaseError('RELEASE_AUTH_ROUTE_UNAVAILABLE', '无法确定 ' + repoKey + ' 的 GitHub 凭据路由：' + String(error?.message ?? error))
    err.cause = error
    throw err
  }
  try {
    const result = await exec(ghPath, args, { env: childEnv ?? env ?? process.env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 })
    return String(result?.stdout ?? '').trim()
  } catch (error) {
    const stderr = String(error?.stderr ?? error?.message ?? error)
    const err = new ReleaseError('GH_ADAPTER_FAILED', 'gh 命令失败（' + split.slug + '@' + split.host + '）：' + stderr)
    err.stderr = stderr
    err.cause = error
    throw err
  }
}

function isNotFoundError(error) {
  const message = String(error?.stderr ?? error?.cause?.stderr ?? error?.message ?? '')
  if (/401|Bad credentials|403|Forbidden/i.test(message)) return false
  return /HTTP 404|\bNot Found\b|release not found|could not find.*release/i.test(message)
}

function branchRefEndpoint(slug, branch) {
  return 'repos/' + slug + '/git/ref/heads/' + String(branch).split('/').map(encodeURIComponent).join('/')
}

function tagRefEndpoint(slug, tag) {
  return 'repos/' + slug + '/git/ref/tags/' + String(tag).split('/').map(encodeURIComponent).join('/')
}

function parseJson(out, label) {
  try { return JSON.parse(out || '{}') } catch { throw new ReleaseError('GH_ADAPTER_INVALID_JSON', label + ' 返回了非 JSON 输出。') }
}

export function createGhReleasePublishAdapter({ exec, env = process.env, ghPath = 'gh', ghEnvFor = null, timeoutMs = 30_000 }) {
  if (typeof exec !== 'function') throw new ReleaseError('RELEASE_ADAPTER_INVALID', 'gh 发布适配器需要 exec 函数。')
  const ctx = { exec, env, ghEnvFor, ghPath, timeoutMs }

  async function readTagCommit(split, repoKey, tag) {
    let ref
    try {
      ref = parseJson(await runGh(ctx, repoKey, ['api', tagRefEndpoint(split.slug, tag), '--hostname', split.host]), 'tag ref')
    } catch (error) {
      if (isNotFoundError(error)) return { tagExists: false, tagCommit: null }
      throw error
    }
    let object = ref?.object
    if (!object?.sha) throw new ReleaseError('GH_ADAPTER_INVALID_JSON', 'tag ref 缺少 object.sha。')
    // Peel annotated tags via git/tags/<sha> to the real commit; lightweight tags point directly to a commit.
    for (let depth = 0; depth < 4 && object.type === 'tag'; depth += 1) {
      const tagObj = parseJson(await runGh(ctx, repoKey, ['api', 'repos/' + split.slug + '/git/tags/' + object.sha, '--hostname', split.host]), 'tag object')
      object = tagObj?.object
    }
    if (!object?.sha || (object.type && object.type !== 'commit')) {
      throw new ReleaseError('GH_ADAPTER_INVALID_JSON', '标签 ' + tag + ' 未能解析到 commit 对象。')
    }
    return { tagExists: true, tagCommit: object.sha }
  }

  async function viewRelease(repoKey, tag) {
    try {
      const out = await runGh(ctx, repoKey, ['release', 'view', tag, '--repo', repoKey, '--json', 'databaseId,url,targetCommitish,tagName,isDraft'])
      return out ? parseJson(out, 'release view') : null
    } catch (error) {
      if (isNotFoundError(error)) return null
      throw error
    }
  }

  return {
    // Resolve credentials before the caller's final synchronous authority check.
    async prepareWrite(repoKey) {
      if (!ghEnvFor) return this
      const routed = await ghEnvFor(repoKey)
      if (!routed) throw new ReleaseError('RELEASE_AUTH_ROUTE_UNAVAILABLE', '缺少目标仓库凭据路由。')
      return createGhReleasePublishAdapter({ exec, env: routed, ghPath, timeoutMs })
    },
    async readTarget({ repoKey, target, tag }) {
      const split = splitRepoKey(repoKey)
      const branchRef = parseJson(await runGh(ctx, repoKey, ['api', branchRefEndpoint(split.slug, target), '--hostname', split.host]), 'branch ref')
      const branchCommit = branchRef?.object?.sha ?? null
      const tagInfo = tag ? await readTagCommit(split, repoKey, tag) : { tagExists: false, tagCommit: null }
      const release = tag ? await viewRelease(repoKey, tag) : null
      return {
        repoKey,
        target,
        tag: tag ?? null,
        branchCommit,
        tagCommit: tagInfo.tagCommit,
        tagExists: tagInfo.tagExists,
        // Commit of the release tag (null when tag does not exist); never branch HEAD.
        commit: tagInfo.tagCommit,
        exists: Boolean(release),
        releaseId: release?.databaseId ?? release?.url ?? null,
        releaseUrl: release?.url ?? null,
        releaseTag: release?.tagName ?? null,
        isDraft: release?.isDraft ?? false,
      }
    },
    async publish({ repoKey, tag, candidateCommit }) {
      if (typeof tag !== 'string' || tag.trim() === '') {
        throw new ReleaseError('RELEASE_TAG_REQUIRED', '发布必须给出原单明确的标签，禁止把分支名猜作标签。')
      }
      splitRepoKey(repoKey)
      const notes = 'Published by Ghost Hive for candidate ' + candidateCommit
      await runGh(ctx, repoKey, ['release', 'create', tag, '--repo', repoKey, '--target', candidateCommit, '--title', tag, '--notes', notes])
      const rel = await viewRelease(repoKey, tag)
      if (!rel || rel.tagName !== tag) {
        throw new ReleaseError('GH_ADAPTER_FAILED', 'gh release create 后无法读回标签 ' + tag + ' 的 Release。')
      }
      return { id: rel.databaseId ?? null, url: rel.url ?? null, tag: rel.tagName, commit: candidateCommit }
    },
  }
}

/** Deploy is never executed through a built-in shell/template; an explicit deployment target adapter is required. */
export function createUnavailableDeployAdapter() {
  return {
    async readTarget() {
      throw new ReleaseError('DEPLOY_EXECUTOR_UNAVAILABLE', '未配置部署目标适配器；Hive 不内建通用部署系统。')
    },
    async deploy() {
      throw new ReleaseError('DEPLOY_EXECUTOR_UNAVAILABLE', '未配置部署目标适配器；Hive 不内建通用部署系统。')
    },
  }
}

export function createGitHubIssueBodyReader({ exec, env = process.env, ghPath = 'gh', ghEnvFor = null, timeoutMs = 30_000 }) {
  if (typeof exec !== 'function') throw new ReleaseError('RELEASE_ADAPTER_INVALID', '原单读取适配器需要 exec 函数。')
  const ctx = { exec, env, ghEnvFor, ghPath, timeoutMs }
  return {
    async readIssue({ repoKey, number }) {
      const out = await runGh(ctx, repoKey, ['issue', 'view', String(number), '--repo', repoKey, '--json', 'number,title,body,state'])
      const data = JSON.parse(out || '{}')
      return { number: data.number ?? number, repoKey, title: data.title ?? '', body: typeof data.body === 'string' ? data.body : '', state: data.state ?? 'OPEN' }
    },
  }
}
