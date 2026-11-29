import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCases } from '../cases.mjs'
import { createApp } from '../server.mjs'

const manifest = {
  format: 'markcad-review-case', version: 1, id: 'fixture',
  drawingNumber: 'TEST-01', title: 'Test sample', kind: 'regression',
  summary: 'Synthetic sample', pdfOrigin: 'dwg-plot',
  metadata: {
    drawingDate: null, revision: null, material: null, scales: ['2:1'],
    sourceSha256: '0'.repeat(64), sourceName: 'test.dwg', trialDate: '2026-11-28',
    dateBasis: 'trial', agent: null, markcad: '0.2.0', gitBase: null,
    runtime: 'Fixture', autocad: null, freecad: null,
  },
  review: {
    status: 'pending', probes: null, limitations: [], reading: 'Read the section',
    verification: 'Check the opening', improvement: 'Save the evidence',
  },
  artifacts: {
    pdf: 'test.pdf', step: 'model.step', markup2d: '2d.json',
    design3d: '3d.json', notes: 'notes.md', mesh: 'output/mesh.json',
  },
}
const step = 'ISO-10303-21;\nEND-ISO-10303-21;'
const mesh = {
  format: 'markcad-step-mesh', version: 1,
  stepSha256: createHash('sha256').update(step).digest('hex'),
  center: [0, 0, 0], radius: 1, triangles: Array(18).fill(0), edges: [],
}
const attachments = {
  pdf: '%PDF-fixture', step, markup2d: '{"format":"cad-drawing-markup"}',
  design3d: '{"format":"cad-part-design"}', notes: '# AI report', mesh: JSON.stringify(mesh),
}

function upload(entry = manifest, files = attachments) {
  const form = new FormData()
  form.append('manifest', new Blob([JSON.stringify(entry)]), 'case.json')
  for (const [key, contents] of Object.entries(files)) {
    form.append(key, new Blob([contents]), entry.artifacts[key].split('/').at(-1))
  }
  return form
}

test('role boundaries, atomic upload, direct file access and persistent SQLite', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'markcad-test-'))
  const file = join(dir, 'test.sqlite')
  const db = openCases(file)
  const view = 'test-view-password'
  const edit = 'test-upload-password'
  const app = createApp({ db, viewerPassword: view, uploadPassword: edit })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(async () => {
    await new Promise((resolve) => app.close(resolve))
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${app.address().port}`
  const req = (path, options) => fetch(base + path, options)
  const post = (path, body, cookie, origin = base) =>
    req(path, { method: 'POST', body, headers: { Origin: origin, Cookie: cookie ?? '' } })
  const login = (pass) => post('/api/login', new URLSearchParams({ password: pass }))
  const cases = (cookie) => req('/api/cases', { headers: { Cookie: cookie } })
  const cookie = (response) => response.headers.get('set-cookie').split(';')[0]
  const caseComments = '/api/cases/fixture/comments'
  const caseStatus = '/api/cases/fixture/status'

  assert.equal((await req('/')).status, 200)
  assert.equal((await req('/case.json')).status, 401)
  assert.equal((await req('/api/cases/fixture/pdf')).status, 401)
  assert.equal((await req('/api/cases/fixture/step?download=1')).status, 401)
  assert.equal((await req(caseComments)).status, 401)
  assert.equal((await post(caseComments, '{"text":"anonymous"}')).status, 401)
  assert.equal((await post('/api/login', new URLSearchParams({ password: view }), '', 'https://example.test')).status, 403)
  assert.equal((await login('wrong')).status, 401)
  const viewer = await login(view)
  const viewerCookie = cookie(viewer)
  assert.match(viewer.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/)
  assert.deepEqual(await (await cases(viewerCookie)).json(), [])
  assert.equal((await post('/api/cases', upload(), viewerCookie)).status, 403)
  const editorCookie = cookie(await login(edit))
  assert.equal((await post('/api/cases', upload(manifest, { ...attachments, step: step + 'changed' }), editorCookie)).status, 400)
  assert.deepEqual(await (await cases(editorCookie)).json(), [])
  assert.equal((await post('/api/cases', upload(manifest, { ...attachments, pdf: '<html>wrong</html>' }), editorCookie)).status, 400)
  assert.equal((await post('/api/cases', upload(), editorCookie)).status, 201)
  assert.equal((await post('/api/cases', upload(), editorCookie)).status, 409)
  const [saved] = await (await cases(viewerCookie)).json()
  assert.equal(saved.id, manifest.id)
  assert.equal(saved.workflowStatus, 'pending')
  assert.equal(saved.files.mesh.name, 'mesh.json')
  assert.equal(saved.artifacts, undefined)
  const readComments = () => req(caseComments, { headers: { Cookie: viewerCookie } })
  assert.deepEqual(await (await readComments()).json(), [])
  assert.equal((await post(caseComments, '{"text":"wrong origin"}', viewerCookie, 'https://example.test')).status, 403)
  assert.equal((await post(caseComments, '{"text":" "}', viewerCookie)).status, 400)
  assert.equal((await post('/api/cases/unknown/comments', '{"text":"test"}', viewerCookie)).status, 404)
  const added = await post(caseComments, JSON.stringify({ text: '复查孔径\n用剖面核对' }), viewerCookie)
  assert.equal(added.status, 201)
  const comment = await added.json()
  assert.equal(comment.text, '复查孔径\n用剖面核对')
  assert.deepEqual(await (await readComments()).json(), [comment])
  assert.equal((await post(caseStatus, '{"workflowStatus":"archived"}', viewerCookie)).status, 403)
  assert.equal((await post(caseStatus, '{"workflowStatus":"bad"}', editorCookie)).status, 400)
  for (const workflowStatus of ['listed', 'archived']) {
    const result = await post(caseStatus, JSON.stringify({ workflowStatus }), editorCookie)
    assert.equal(result.status, 200)
    assert.equal((await result.json()).workflowStatus, workflowStatus)
  }
  const [archive] = await (await cases(viewerCookie)).json()
  assert.equal(archive.workflowStatus, 'archived')
  assert.equal(archive.review.status, 'pending')
  assert.equal((await req('/api/cases/fixture/mesh')).status, 401)
  assert.equal((await req('/api/cases/fixture/notes')).status, 401)
  const pdf = await req('/api/cases/fixture/pdf', { headers: { Cookie: viewerCookie, Range: 'bytes=0-4' } })
  assert.equal(pdf.status, 206)
  assert.match(pdf.headers.get('content-range'), /^bytes 0-4\//)
  assert.equal(await pdf.text(), '%PDF-')
  const downloaded = await req('/api/cases/fixture/step?download=1', { headers: { Cookie: viewerCookie } })
  assert.match(downloaded.headers.get('content-disposition'), /^attachment/)
  assert.equal(downloaded.headers.get('cache-control'), 'no-store')
  assert.equal(await downloaded.text(), step)
  assert.equal((await post('/api/logout', undefined, viewerCookie)).status, 200)
  assert.equal((await cases(viewerCookie)).status, 401)
  const reopened = openCases(file)
  try {
    assert.equal(reopened.list()[0].id, manifest.id)
    assert.equal(reopened.list()[0].workflowStatus, 'archived')
    assert.deepEqual(reopened.comments(manifest.id).map((row) => ({ ...row })), [comment])
    assert.equal(Buffer.from(reopened.file(manifest.id, 'step').data).toString(), step)
  } finally { reopened.close() }
})

test('HTTPS reverse proxy requires its forwarded protocol and issues Secure cookies', async (t) => {
  const db = openCases(':memory:')
  const origin = 'https://review.example.test'
  const password = 'test-view-password'
  const version = { tag: 'deploy-1-1-abcdef123456', commit: 'a'.repeat(40) }
  const app = createApp({ db, viewerPassword: password, origin, version })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(async () => {
    await new Promise((resolve) => app.close(resolve))
    db.close()
  })
  const base = `http://127.0.0.1:${app.address().port}`
  assert.equal((await fetch(base)).status, 403)
  assert.deepEqual(await (await fetch(base + '/healthz')).json(), { status: 'ok', ...version })
  assert.equal((await fetch(base + '/healthz', { headers: { 'X-Forwarded-Proto': 'https' } })).status, 404)
  const auth = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { Origin: origin, 'X-Forwarded-Proto': 'https' },
    body: new URLSearchParams({ password }),
  })
  assert.equal(auth.status, 200)
  assert.match(auth.headers.get('set-cookie'), /^__Host-markcad=.*; Secure$/)
})
