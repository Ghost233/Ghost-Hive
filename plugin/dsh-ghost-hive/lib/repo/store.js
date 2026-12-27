import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export function pendingKey(spaceId, repositoryKey) {
  return `${spaceId}::${repositoryKey}`
}

/** Local, memory-independent persistence for generated repository descriptions and in-flight requests. */
export function openRepoDescriptionStore(filePath, { now = () => new Date() } = {}) {
  const file = path.resolve(filePath)
  let document
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      document = {
        version: 1,
        records: parsed && typeof parsed.records === 'object' && parsed.records !== null ? parsed.records : {},
        pending: parsed && typeof parsed.pending === 'object' && parsed.pending !== null ? parsed.pending : {},
      }
    } catch {
      document = { version: 1, records: {}, pending: {} }
    }
  } else {
    document = { version: 1, records: {}, pending: {} }
  }

  function persist() {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
    fs.writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, file)
  }

  function recordKey(spaceId, repositoryKey) {
    return pendingKey(spaceId, repositoryKey)
  }

  return {
    listRecords(spaceId) {
      return Object.values(document.records).filter(record => record.spaceId === spaceId).map(record => structuredClone(record))
    },
    getRecord(spaceId, repositoryKey) {
      const record = document.records[recordKey(spaceId, repositoryKey)]
      return record ? structuredClone(record) : null
    },
    saveRecord(input) {
      const key = recordKey(input.spaceId, input.repositoryKey)
      const previous = document.records[key]
      const timestamp = now().toISOString()
      const record = {
        id: previous?.id ?? `repo-description-${randomUUID()}`,
        spaceId: input.spaceId,
        repositoryKey: input.repositoryKey,
        workspaceId: input.workspaceId,
        repoName: input.repoName,
        workspacePath: input.workspacePath,
        devBranch: input.devBranch ?? null,
        revision: (previous?.revision ?? 0) + 1,
        description: structuredClone(input.description),
        source: structuredClone(input.source),
        updatedAt: timestamp,
        createdAt: previous?.createdAt ?? timestamp,
        version: input.version !== undefined ? input.version : (previous?.version ?? null),
        checkedAt: input.checkedAt !== undefined ? input.checkedAt : (previous?.checkedAt ?? null),
        check: input.check !== undefined ? structuredClone(input.check) : (previous?.check ?? null),
        failure: null,
      }
      document.records[key] = record
      persist()
      return structuredClone(record)
    },
    markFailed(input) {
      const key = recordKey(input.spaceId, input.repositoryKey)
      const previous = document.records[key]
      const timestamp = now().toISOString()
      const failure = {
        reason: String(input.reason ?? '生成失败'),
        kind: input.kind ?? 'manual',
        requestId: input.requestId ?? null,
        refresh: input.refresh === true,
        preservedRevision: previous?.description ? (previous.revision ?? 0) : null,
        ownerId: input.ownerId ?? previous?.source?.ownerId ?? null,
        ownerSessionId: input.ownerSessionId ?? null,
        failedAt: timestamp,
      }
      if (previous?.description) {
        // A failed refresh must not rewrite the still-valid version: keep its
        // revision, source and updatedAt intact and record only the failure.
        previous.failure = failure
        persist()
        return structuredClone(previous)
      }
      const record = {
        id: previous?.id ?? `repo-description-${randomUUID()}`,
        spaceId: input.spaceId,
        repositoryKey: input.repositoryKey,
        workspaceId: input.workspaceId ?? previous?.workspaceId ?? null,
        repoName: input.repoName ?? previous?.repoName ?? null,
        workspacePath: input.workspacePath ?? previous?.workspacePath ?? null,
        devBranch: input.devBranch ?? previous?.devBranch ?? null,
        revision: previous?.revision ?? 0,
        description: null,
        source: previous?.source ?? null,
        updatedAt: timestamp,
        createdAt: previous?.createdAt ?? timestamp,
        version: previous?.version ?? null,
        checkedAt: previous?.checkedAt ?? null,
        check: previous?.check ?? null,
        failure,
      }
      document.records[key] = record
      persist()
      return structuredClone(record)
    },
    // Version-check bookkeeping never rewrites a valid description or its
    // revision/updatedAt: only the observed version, check outcome and
    // check-specific failure are advanced on the existing authoritative record.
    recordCheck(input) {
      const key = recordKey(input.spaceId, input.repositoryKey)
      const previous = document.records[key]
      if (!previous) return null
      const has = name => Object.prototype.hasOwnProperty.call(input, name)
      if (has('version')) previous.version = input.version ?? null
      if (has('checkedAt')) previous.checkedAt = input.checkedAt ?? null
      if (has('check')) previous.check = input.check ? structuredClone(input.check) : null
      if (input.clearFailure === true) previous.failure = null
      if (has('failure')) previous.failure = input.failure ? structuredClone(input.failure) : null
      persist()
      return structuredClone(previous)
    },
    listPending(spaceId = null) {
      return Object.values(document.pending)
        .filter(item => spaceId === null || item.spaceId === spaceId)
        .map(item => structuredClone(item))
    },
    getPending(spaceId, repositoryKey) {
      const item = document.pending[pendingKey(spaceId, repositoryKey)]
      return item ? structuredClone(item) : null
    },
    setPending(item) {
      document.pending[pendingKey(item.spaceId, item.repositoryKey)] = structuredClone(item)
      persist()
      return structuredClone(item)
    },
    clearPending(spaceId, repositoryKey) {
      const key = pendingKey(spaceId, repositoryKey)
      if (document.pending[key] === undefined) return false
      delete document.pending[key]
      persist()
      return true
    },
    clearAll() {
      document = { version: 1, records: {}, pending: {} }
      persist()
    },
  }
}
