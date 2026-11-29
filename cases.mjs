import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { basename, dirname, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const FILES = {
  pdf: ['application/pdf', ['.pdf']],
  step: ['application/step', ['.step', '.stp']],
  markup2d: ['application/json', ['.json']],
  design3d: ['application/json', ['.json']],
  notes: ['text/plain; charset=utf-8', ['.md']],
  mesh: ['application/json', ['.json']],
  image: ['image/png', ['.png']],
  validation: ['application/json', ['.json']],
  readback: ['application/json', ['.json']],
  sourceDwg: ['application/octet-stream', ['.dwg']],
}
export const REQUIRED = ['pdf', 'step', 'markup2d', 'design3d', 'notes']
const workflowStatuses = new Set(['pending', 'listed', 'archived'])
export const COMMENT_LIMIT = 2000
export const LIMIT = 64 * 1024 * 1024
export const dbPath = process.env.MARKCAD_DB_FILE ||
  fileURLToPath(new URL('./data/cases.sqlite', import.meta.url))

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}
const hash = (buffer) => createHash('sha256').update(buffer).digest('hex')
const sha256 = /^[a-f0-9]{64}$/
const object = (value) => value && typeof value === 'object' && !Array.isArray(value)
const nonempty = (value, limit = 500) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit

export function json(data, label) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)) }
  catch { throw new InputError(`${label} 必须是有效的 UTF-8 JSON。`) }
}

export function parseManifest(data) {
  const entry = json(data, 'case.json')
  if (!object(entry) || entry.format !== 'markcad-review-case' || entry.version !== 1 ||
      typeof entry.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.id)) {
    throw new InputError('请使用版本 1 的实测清单，案例 ID 需为小写字母、数字或连字符。')
  }
  const { id, drawingNumber, title, kind, summary, metadata, review, artifacts } = entry
  const { drawingDate, revision, material, scales, sourceSha256, sourceName,
    trialDate, dateBasis, agent, markcad, gitBase, runtime, autocad, freecad } = metadata ?? {}
  if (![drawingNumber, title, summary].every((v) => nonempty(v)) ||
      !['drawing', 'regression'].includes(kind) ||
      ![sourceName, markcad, runtime].every((v) => nonempty(v)) ||
      !nonempty(sourceSha256, 64) || !sha256.test(sourceSha256) ||
      !Array.isArray(scales) || scales.length > 20 || !scales.every((v) => nonempty(v, 100)) ||
      ![drawingDate, revision, material, agent, gitBase, autocad, freecad].every((v) => v === null || nonempty(v)) ||
      typeof trialDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(trialDate) ||
      !['trial', 'archive'].includes(dateBasis)) {
    throw new InputError('元信息不完整，请检查实测日期、来源 SHA-256 和工具版本等字段。')
  }
  const { status, probes, limitations, reading, verification, improvement } = review ?? {}
  if (!['passed', 'qualified', 'pending', 'failed'].includes(status) ||
      (probes !== null && (!object(probes) || !Number.isSafeInteger(probes.passed) ||
        !Number.isSafeInteger(probes.total) || probes.passed < 0 || probes.passed > probes.total)) ||
      !Array.isArray(limitations) || limitations.length > 20 || !limitations.every((v) => nonempty(v)) ||
      ![reading, verification, improvement].every((v) => nonempty(v, 2000)) ||
      !object(artifacts) || !['source-pdf', 'dwg-plot', 'dwg-crop'].includes(entry.pdfOrigin)) {
    throw new InputError('请填写验收状态、AI 体会和 PDF 来源。')
  }
  const paths = {}
  for (const [key, path] of Object.entries(artifacts)) {
    if (!Object.hasOwn(FILES, key) || !nonempty(path, 350) ||
        path.split('/').some((part) => !part || /^\.{1,2}$/.test(part) ||
          /[<>:"\\|?*\x00-\x1f]/u.test(part) || /[ .]$/.test(part)) ||
        !FILES[key][1].includes(extname(path).toLowerCase())) {
      throw new InputError(`附件路径或类型无效（${key}）。`)
    }
    paths[key] = path
  }
  if (!REQUIRED.every((key) => Object.hasOwn(paths, key))) {
    throw new InputError('案例必须提供 PDF、STEP、二维标记、三维标记和 AI 记录。')
  }
  if (!paths.mesh && !paths.image) {
    throw new InputError('请随 STEP 提供预览网格或三维截图。')
  }
  return {
    id, drawingNumber, title, kind, summary, pdfOrigin: entry.pdfOrigin, paths,
    metadata: { drawingDate, revision, material, scales, sourceSha256, sourceName,
      trialDate, dateBasis, agent, markcad, gitBase, runtime, autocad, freecad },
    review: { status, probes: probes && { passed: probes.passed, total: probes.total },
      limitations, reading, verification, improvement },
  }
}

export function buildCase(manifest, buffers) {
  const { paths, ...record } = manifest
  const attachments = []
  let total = 0
  for (const [key, path] of Object.entries(paths)) {
    const buffer = buffers.get(key)
    if (!buffer?.length) throw new InputError(`缺少附件 ${key}。`)
    total += buffer.length
    if (total > LIMIT) throw new InputError('单个案例附件总大小上限为 64 MiB。', 413)
    const head = buffer.subarray(0, 1024)
    if ((key === 'pdf' && head.indexOf('%PDF-') !== 0) ||
        (key === 'step' && !head.toString('ascii').trimStart().startsWith('ISO-10303-21;')) ||
        (key === 'image' && head.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') ||
        (key === 'sourceDwg' && !/^AC10\d\d/.test(head.toString('ascii', 0, 6)))) {
      throw new InputError(`附件 ${key} 的文件内容与类型不匹配。`)
    }
    if (['markup2d', 'design3d', 'validation', 'readback'].includes(key)) {
      const data = json(buffer, key)
      if (!object(data)) throw new InputError(`附件 ${key} 应包含 JSON 对象。`)
      const expected = { markup2d: 'cad-drawing-markup', design3d: 'cad-part-design' }[key]
      if (expected && data.format !== expected) throw new InputError(`附件 ${key} 的 MarkCAD 格式不匹配。`)
    }
    if (key === 'notes') {
      try { new TextDecoder('utf-8', { fatal: true }).decode(buffer) }
      catch { throw new InputError('AI 记录须为 UTF-8 Markdown。') }
    }
    const digest = hash(buffer)
    if (key === 'sourceDwg' && digest !== record.metadata.sourceSha256) {
      throw new InputError('原始 DWG 的 SHA-256 与清单不一致。')
    }
    attachments.push({ key, name: basename(path), buffer, digest })
  }
  const mesh = buffers.get('mesh')
  if (mesh) {
    const data = json(mesh, 'STEP 网格')
    const step = attachments.find((file) => file.key === 'step')
    const numbers = (items) => Array.isArray(items) && items.every(Number.isFinite)
    if (data?.format !== 'markcad-step-mesh' || data.version !== 1 ||
        data.stepSha256 !== step.digest || !numbers(data.triangles) ||
        !data.triangles.length || data.triangles.length % 18 !== 0 ||
        !numbers(data.edges) || data.edges.length % 6 !== 0 ||
        !numbers(data.center) || data.center.length !== 3 || !(data.radius > 0) ||
        !Number.isFinite(data.radius)) {
      throw new InputError('STEP 网格无效，或网格与原 STEP 的 SHA-256 不一致。')
    }
  }
  return { record, attachments }
}

export function openCases(file = dbPath) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file, { timeout: 5000 })
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY, record TEXT NOT NULL, imported_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS attachments (
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      key TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY (case_id, key)
    );
    CREATE TABLE IF NOT EXISTS case_workflow (
      case_id TEXT PRIMARY KEY REFERENCES cases(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('pending', 'listed', 'archived'))
    );
    CREATE TABLE IF NOT EXISTS case_comments (
      id INTEGER PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS case_comments_by_case ON case_comments(case_id, id);
  `)
  const summary = db.prepare('SELECT record FROM cases WHERE id = ?')
  const insertCase = db.prepare('INSERT INTO cases VALUES (?, ?, ?)')
  const insertFile = db.prepare('INSERT INTO attachments VALUES (?, ?, ?, ?, ?)')
  const list = db.prepare(`
    SELECT record, imported_at, COALESCE(w.status, 'pending') AS workflow_status
    FROM cases LEFT JOIN case_workflow w ON w.case_id = cases.id ORDER BY cases.id
  `)
  const files = db.prepare('SELECT key, name, digest, length(data) bytes FROM attachments WHERE case_id = ?')
  const single = db.prepare('SELECT name, data FROM attachments WHERE case_id = ? AND key = ?')
  const listComments = db.prepare('SELECT id, text, created_at AS createdAt FROM case_comments WHERE case_id = ? ORDER BY id')
  const addComment = db.prepare(`
    INSERT INTO case_comments (case_id, text, created_at) VALUES (?, ?, ?)
    RETURNING id, text, created_at AS createdAt
  `)
  const changeStatus = db.prepare(`
    INSERT INTO case_workflow (case_id, status) VALUES (?, ?)
    ON CONFLICT(case_id) DO UPDATE SET status = excluded.status
  `)
  function requireCase(id) {
    if (!summary.get(id)) throw new InputError('未找到案例。', 404)
  }
  return {
    list: () => list.all().map(({ record, imported_at, workflow_status }) => {
      const entry = JSON.parse(record)
      return { ...entry, importedAt: imported_at, workflowStatus: workflow_status, files: Object.fromEntries(files.all(entry.id)
        .map(({ key, ...file }) => [key, file])) }
    }),
    file: (id, key) => single.get(id, key),
    comments(id) {
      requireCase(id)
      return listComments.all(id)
    },
    addComment(id, value) {
      requireCase(id)
      const text = typeof value === 'string' ? value.trim() : ''
      if (!text || text.length > COMMENT_LIMIT) throw new InputError(`批注须填写 1 至 ${COMMENT_LIMIT} 个字符。`)
      return addComment.get(id, text, new Date().toISOString())
    },
    setWorkflowStatus(id, status) {
      requireCase(id)
      if (!workflowStatuses.has(status)) throw new InputError('项目状态无效。')
      changeStatus.run(id, status)
      return { workflowStatus: status }
    },
    save({ record, attachments }) {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (summary.get(record.id)) throw new InputError('案例 ID 已存在。新一轮可使用新的案例 ID。', 409)
        insertCase.run(record.id, JSON.stringify(record), new Date().toISOString())
        for (const { key, name, digest, buffer } of attachments) {
          insertFile.run(record.id, key, name, digest, buffer)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    close: () => db.close(),
  }
}
