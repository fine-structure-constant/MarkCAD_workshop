import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { buildCase, InputError, LIMIT, openCases, parseManifest } from './cases.mjs'

const root = process.argv[2]
if (!root) {
  console.error('用法：node import.mjs <实测目录或案例目录> [--check]')
  process.exit(1)
}
const check = process.argv.includes('--check')
const folders = readdirSync(root, { withFileTypes: true })
const cases = folders.some((entry) => entry.isFile() && entry.name === 'case.json')
  ? [root] : folders.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name))
const db = check ? null : openCases()
let count = 0
try {
  for (const folder of cases) {
    const manifestPath = join(folder, 'case.json')
    let contents
    try { contents = readFileSync(manifestPath) }
    catch (error) { if (error.code === 'ENOENT') continue; throw error }
    const base = realpathSync(folder)
    const manifest = parseManifest(contents)
    const buffers = new Map()
    let total = 0
    for (const [key, rel] of Object.entries(manifest.paths)) {
      const absolute = realpathSync(join(base, rel))
      const local = relative(base, absolute)
      const info = statSync(absolute)
      if (!local || local === '..' || local.startsWith(`..${sep}`) ||
          local.includes(':') || !info.isFile()) {
        throw new Error(`附件超出案例目录或类型无效：${rel}`)
      }
      total += info.size
      if (total > LIMIT) throw new InputError('单个案例附件总大小上限为 64 MiB。', 413)
      buffers.set(key, readFileSync(absolute))
    }
    const entry = buildCase(manifest, buffers)
    try {
      db?.save(entry)
      console.log(`${check ? '已核验' : '已入库'} ${manifest.id}（${entry.attachments.length} 份附件）`)
    } catch (error) {
      if (error.status !== 409) throw error
      console.log(`已存在，跳过 ${manifest.id}`)
    }
    count++
  }
  if (!count) throw new Error('目录中没有 case.json。')
} finally { db?.close() }
