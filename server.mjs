import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildCase, FILES, InputError, LIMIT, json, openCases, parseManifest } from './cases.mjs'

const TTL = 8 * 60 * 60 * 1000
const WINDOW = 5 * 60 * 1000
const staticFiles = new Map(Object.entries({
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/viewer.js': ['viewer.js', 'text/javascript; charset=utf-8'],
}))
const fingerprint = (value) => createHash('sha256').update(value).digest()

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type })
  res.end(typeof body === 'string' || ArrayBuffer.isView(body) ? body : JSON.stringify(body))
}

async function body(req, limit) {
  const fail = () => new InputError('请求超过大小上限。', 413)
  if (Number(req.headers['content-length']) > limit) throw fail()
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) throw fail()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

function sendFile(req, res, file, kind, download) {
  const buffer = Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength)
  const attachment = download || !['pdf', 'mesh', 'image', 'notes', 'markup2d', 'design3d', 'validation', 'readback'].includes(kind)
  const filename = encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))
  const fallback = file.name.replace(/[^\w. -]/g, '_')
  const headers = {
    'Content-Type': FILES[kind][0],
    'Content-Disposition': `${attachment ? 'attachment' : 'inline'}; filename="${fallback}"; filename*=UTF-8''${filename}`,
    'Accept-Ranges': 'bytes',
  }
  let status = 200
  let output = buffer
  if (req.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range)
    const start = match?.[1] ? Number(match[1]) : Math.max(0, buffer.length - Number(match?.[2]))
    const end = match?.[1] && match[2] ? Math.min(Number(match[2]), buffer.length - 1) : buffer.length - 1
    if (!match || start > end || start >= buffer.length) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${buffer.length}` })
      res.end()
      return
    }
    status = 206
    headers['Content-Range'] = `bytes ${start}-${end}/${buffer.length}`
    output = buffer.subarray(start, end + 1)
  }
  res.writeHead(status, { ...headers, 'Content-Length': output.length })
  res.end(req.method === 'HEAD' ? undefined : output)
}

export function createApp({ db, viewerPassword, uploadPassword, origin, version }) {
  if (typeof viewerPassword !== 'string' || viewerPassword.length < 12 ||
      (uploadPassword && (uploadPassword.length < 12 || uploadPassword === viewerPassword))) {
    throw new Error('请设置至少 12 字符的查阅口令和独立的上传口令。')
  }
  let publicOrigin
  if (origin) {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.origin !== origin) {
      throw new Error('MARKCAD_PUBLIC_ORIGIN 须为 HTTPS 站点 origin，例如 https://review.example.com。')
    }
    publicOrigin = url.origin
  }
  const secure = publicOrigin ? '; Secure' : ''
  const cookieKey = publicOrigin ? '__Host-markcad' : 'markcad'
  const viewer = fingerprint(viewerPassword)
  const editor = uploadPassword ? fingerprint(uploadPassword) : null
  const sessions = new Map()
  const attempts = new Map()
  let uploading = false
  const timer = setInterval(() => {
    const now = Date.now()
    for (const [token, session] of sessions) if (session.expires <= now) sessions.delete(token)
    for (const [ip, attempt] of attempts) if (attempt.expires <= now) attempts.delete(ip)
  }, WINDOW).unref()

  const cookie = (token, maxAge) =>
    `${cookieKey}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Robots-Tag', 'noindex, nofollow')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'")
    const get = req.method === 'GET' || req.method === 'HEAD'
    try {
      const url = new URL(req.url, 'http://localhost')
      const path = url.pathname
      const host = req.headers.host ?? ''
      if (get && path === '/healthz') {
        if (host !== `127.0.0.1:${req.socket.localPort}` || req.headers['x-forwarded-proto'] !== undefined) {
          throw new InputError('未找到请求的内容。', 404)
        }
        return send(res, 200, req.method === 'HEAD' ? '' : { status: 'ok', ...version })
      }
      const expected = publicOrigin ?? `http://${host}`
      if (!publicOrigin && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) {
        throw new InputError('站点地址无效。', 403)
      }
      if (publicOrigin && req.headers['x-forwarded-proto'] !== 'https') {
        throw new InputError('请通过配置的 HTTPS 入口访问。', 403)
      }
      if (!get && (req.method !== 'POST' || req.headers.origin !== expected)) {
        throw new InputError('请求来源无效。', 403)
      }
      if (get && staticFiles.has(path)) {
        const [name, type] = staticFiles.get(path)
        const file = new URL(`./public/${name}`, import.meta.url)
        return send(res, 200, req.method === 'HEAD' ? '' : readFileSync(file), type)
      }
      const token = (req.headers.cookie ?? '').split(';').map((item) => item.trim())
        .find((item) => item.startsWith(`${cookieKey}=`))?.slice(cookieKey.length + 1)
      const session = sessions.get(token)
      const role = session?.expires > Date.now() ? session.role : null
      if (get && path === '/api/session') return send(res, 200, { role })

      if (path === '/api/login' && req.method === 'POST') {
        const forwardedIP = req.headers['cf-connecting-ip'] ?? req.headers['x-forwarded-for']
        const ip = publicOrigin && isIP(forwardedIP) ? forwardedIP : req.socket.remoteAddress
        const data = new URLSearchParams((await body(req, 4096)).toString('utf8'))
        const now = Date.now()
        const recent = attempts.get(ip)
        const attempt = recent?.expires > now ? recent : { count: 0, expires: now + WINDOW }
        if (attempt.count >= 8) {
          res.setHeader('Retry-After', Math.ceil((attempt.expires - now) / 1000))
          throw new InputError('尝试次数过多，请稍后再试。', 429)
        }
        const provided = fingerprint(data.get('password') ?? '')
        const canUpload = editor && timingSafeEqual(provided, editor)
        const canView = timingSafeEqual(provided, viewer)
        if (!canUpload && !canView) {
          if (attempts.size < 10000 || recent) attempts.set(ip, attempt)
          attempt.count++
          throw new InputError('口令不正确。', 401)
        }
        if (sessions.size >= 10000) throw new InputError('当前会话过多，请稍后再试。', 503)
        attempts.delete(ip)
        sessions.delete(token)
        const next = randomBytes(32).toString('hex')
        const nextRole = canUpload ? 'editor' : 'viewer'
        sessions.set(next, { role: nextRole, expires: now + TTL })
        res.setHeader('Set-Cookie', cookie(next, TTL / 1000))
        return send(res, 200, { role: nextRole })
      }
      if (path === '/api/logout' && req.method === 'POST') {
        sessions.delete(token)
        res.setHeader('Set-Cookie', cookie('', 0))
        return send(res, 200, { role: null })
      }
      if (!role) throw new InputError('请先登录。', 401)
      if (get && path === '/api/cases') return send(res, 200, db.list())
      if (path === '/api/cases' && req.method === 'POST') {
        if (role !== 'editor') throw new InputError('此口令仅允许查阅。', 403)
        if (uploading) throw new InputError('正在处理另一项上传，请稍后重试。', 503)
        const type = req.headers['content-type'] ?? ''
        if (!type.startsWith('multipart/form-data;')) throw new InputError('请使用工程上传表单。', 415)
        uploading = true
        try {
          const bytes = await body(req, LIMIT + 128 * 1024)
          let form
          try { form = await new Response(bytes, { headers: { 'Content-Type': type } }).formData() }
          catch { throw new InputError('上传数据不完整，请重新选择案例目录。') }
          const manifestFile = form.get('manifest')
          if (!(manifestFile instanceof File) || manifestFile.size > 64 * 1024) {
            throw new InputError('请上传有效的 case.json，最大 64 KiB。')
          }
          const manifest = parseManifest(Buffer.from(await manifestFile.arrayBuffer()))
          const keys = ['manifest', ...Object.keys(manifest.paths)]
          if ([...form.keys()].length !== keys.length || !keys.every((key) => form.getAll(key).length === 1)) {
            throw new InputError('提交的附件与 case.json 声明不一致。')
          }
          const buffers = new Map()
          for (const [key, path] of Object.entries(manifest.paths)) {
            const file = form.get(key)
            if (!(file instanceof File)) throw new InputError(`缺少附件 ${key}。`)
            if (file.name.normalize('NFC') !== basename(path).normalize('NFC')) {
              throw new InputError(`附件 ${key} 的文件名与 case.json 不一致。`)
            }
            buffers.set(key, Buffer.from(await file.arrayBuffer()))
          }
          db.save(buildCase(manifest, buffers))
          return send(res, 201, { id: manifest.id })
        } finally { uploading = false }
      }
      const match = /^\/api\/cases\/([a-z0-9][a-z0-9-]{0,63})\/([a-zA-Z0-9]+)$/.exec(path)
      if (match) {
        const [, id, resource] = match
        if (resource === 'comments') {
          if (get) return send(res, 200, db.comments(id))
          const payload = json(await body(req, 16 * 1024), '批注')
          return send(res, 201, db.addComment(id, payload?.text))
        }
        if (!get && resource === 'status') {
          if (role !== 'editor') throw new InputError('请使用上传口令修改项目状态。', 403)
          const payload = json(await body(req, 4096), '项目状态')
          return send(res, 200, db.setWorkflowStatus(id, payload?.workflowStatus))
        }
        if (get && Object.hasOwn(FILES, resource)) {
          const file = db.file(id, resource)
          if (file) return sendFile(req, res, file, resource, url.searchParams.has('download'))
        }
      }
      throw new InputError('未找到请求的内容。', 404)
    } catch (error) {
      const status = error instanceof InputError ? error.status : 500
      if (status === 500) console.error('请求处理失败', error.code ?? error.name)
      if (status === 413) {
        res.setHeader('Connection', 'close')
        req.resume()
      }
      send(res, status, { error: status === 500 ? '服务处理失败。' : error.message })
    }
  })
  server.requestTimeout = 120_000
  server.on('close', () => clearInterval(timer))
  return server
}

const entrypoint = process.argv[1]
if (entrypoint && existsSync(entrypoint) && import.meta.url === pathToFileURL(realpathSync(entrypoint)).href) {
  const port = Number(process.env.MARKCAD_PORT || 4173)
  const origin = process.env.MARKCAD_PUBLIC_ORIGIN
  if (process.env.MARKCAD_REQUIRE_HTTPS === '1' && !origin) {
    throw new Error('请在 app.env 中配置 MARKCAD_PUBLIC_ORIGIN。')
  }
  const versionFile = new URL('./version.json', import.meta.url)
  const version = existsSync(versionFile) ? JSON.parse(readFileSync(versionFile, 'utf8')) : undefined
  const db = openCases()
  const server = createApp({
    db,
    viewerPassword: process.env.MARKCAD_VIEW_PASSWORD,
    uploadPassword: process.env.MARKCAD_UPLOAD_PASSWORD,
    origin,
    version,
  })
  server.listen(port, '127.0.0.1', () => console.log(`MarkCAD 检验台 http://127.0.0.1:${port}`))
}
