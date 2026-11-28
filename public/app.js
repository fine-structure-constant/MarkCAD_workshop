import { mountViewer } from './viewer.js'

const $ = (id) => document.getElementById(id)
const element = (tag, content, className) => {
  const node = document.createElement(tag)
  if (content !== undefined) node.textContent = content
  if (className) node.className = className
  return node
}
const statusLabel = { passed: '几何回读通过', qualified: '有保留项', pending: '待复核', failed: '检验未通过' }
const pdfLabels = { 'source-pdf': '原版 PDF', 'dwg-plot': '源 DWG 打印件', 'dwg-crop': '源 DWG 局部打印件' }
const assetLabels = { markup2d: '二维标记', design3d: '三维标记', validation: '几何验证报告', readback: '独立回读报告', sourceDwg: '原始 DWG' }
let cases = []
let active
let releaseView = () => {}
let bundle
let previewRequest
let uploadBusy = false

async function api(url, options) {
  const response = await fetch(url, options)
  if (!response.ok) {
    let error
    try { error = (await response.json()).error } catch {}
    if (response.status === 401 && url !== '/api/login') showSession(null)
    throw new Error(error || `请求失败（${response.status}）`)
  }
  return response
}

function showSession(role) {
  $('boot-message').hidden = true
  $('login').hidden = !!role
  $('gate').hidden = !!role
  $('toolbar').hidden = !role
  $('workspace').hidden = !role
  $('open-upload').hidden = role !== 'editor'
  if (!role) {
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close()
    releaseView()
    $('detail').replaceChildren()
    $('case-list').replaceChildren()
    $('file-content').textContent = ''
    $('search').value = ''
    $('upload-form').reset()
    bundle = undefined
    cases = []
    active = undefined
  }
}

const fileUrl = (caseId, key, download = false) =>
  `/api/cases/${encodeURIComponent(caseId)}/${key}${download ? '?download=1' : ''}`

function link(text, href, { external, primary } = {}) {
  const node = element('a', text, primary ? 'button primary' : 'button')
  node.href = href
  if (external) {
    node.target = '_blank'
    node.rel = 'noopener'
  }
  return node
}
function button(text, onClick) {
  const node = element('button', text)
  node.type = 'button'
  node.addEventListener('click', onClick)
  return node
}
function card(title, actions) {
  const node = element('section', undefined, 'card')
  const head = element('header', undefined, 'card-header')
  head.append(element('h2', title))
  if (actions) head.append(actions)
  node.append(head)
  return node
}

function renderList() {
  const query = $('search').value.trim().toLowerCase()
  const visible = cases.filter((entry) => [entry.title, entry.drawingNumber, entry.id]
    .some((value) => value.toLowerCase().includes(query)))
  $('count').textContent = query ? `${visible.length} / ${cases.length}` : `${cases.length} 项`
  $('case-list').replaceChildren(...visible.map((entry) => {
    const node = button('', () => {
      if (active === entry.id) return
      renderCase(entry)
      $('detail').focus({ preventScroll: true })
    })
    node.className = 'case-link'
    node.setAttribute('aria-current', active === entry.id ? 'true' : 'false')
    node.append(element('b', entry.drawingNumber), element('span', entry.title, 'case-title'))
    return node
  }))
  if (!visible.length && query) $('case-list').append(element('p', '没有匹配的案例。', 'muted'))
}

function drawingPanel(entry) {
  const actions = element('div', undefined, 'actions')
  actions.append(
    link('打开 PDF', fileUrl(entry.id, 'pdf'), { external: true }),
    link('下载 PDF', fileUrl(entry.id, 'pdf', true)),
  )
  const panel = card('原始图纸', actions)
  const surface = element('div', undefined, 'work-surface drawing')
  const frame = element('iframe')
  frame.title = `${entry.drawingNumber} 原始工程图 PDF`
  frame.src = fileUrl(entry.id, 'pdf') + '#toolbar=0&view=Fit'
  surface.append(frame)
  const foot = element('div', undefined, 'foot')
  foot.append(element('span', pdfLabels[entry.pdfOrigin]), element('span', 'PDF'))
  panel.append(surface, foot)
  return panel
}

function modelPanel(entry) {
  const panel = card('STEP 预览', link('下载 STEP', fileUrl(entry.id, 'step', true), { primary: true }))
  const surface = element('div', undefined, 'work-surface model')
  const canvas = element('canvas')
  canvas.tabIndex = 0
  canvas.setAttribute('aria-label', '三维模型，方向键旋转，加号或减号缩放，Home 恢复等轴视图')
  canvas.hidden = true
  const status = element('p', '正在加载 STEP 网格…', 'overlay')
  status.setAttribute('role', 'status')
  surface.append(canvas, status)
  const foot = element('div', undefined, 'foot')
  const tools = element('div', undefined, 'view-tools')
  const legend = element('span', '拖动旋转 · 滚轮缩放')
  foot.append(tools, legend)
  panel.append(surface, foot)
  const request = new AbortController()
  let viewer
  const viewButtons = new Map(Object.entries({ iso: '等轴', top: '俯视', front: '正视' })
    .map(([key, text]) => [key, button(text, () => viewer.view(key))]))
  const plus = button('+', () => viewer.resize(1.2))
  plus.setAttribute('aria-label', '放大')
  const minus = button('−', () => viewer.resize(1 / 1.2))
  minus.setAttribute('aria-label', '缩小')
  tools.append(...viewButtons.values(), minus, plus)
  tools.hidden = true
  releaseView = () => {
    request.abort()
    viewer?.dispose()
  }
  function fallback(message) {
    if (entry.files.image) {
      const image = element('img')
      image.src = fileUrl(entry.id, 'image')
      image.alt = `${entry.drawingNumber} 三维预览截图`
      image.addEventListener('error', () => { status.hidden = false; status.textContent = '预览截图读取失败。' })
      status.hidden = true
      surface.append(image)
    } else {
      status.textContent = message
    }
    legend.textContent = entry.files.image ? '静态截图 · 可下载原 STEP' : '可下载原 STEP'
  }
  if (entry.files.mesh) {
    api(fileUrl(entry.id, 'mesh'), { signal: request.signal }).then((res) => res.json()).then((mesh) => {
      if (request.signal.aborted) return
      viewer = mountViewer(canvas, mesh, (name) => {
        for (const [key, node] of viewButtons) node.setAttribute('aria-pressed', String(name === key))
      })
      status.hidden = true
      canvas.hidden = false
      tools.hidden = false
      canvas.addEventListener('webglcontextlost', () => {
        if (request.signal.aborted) return
        viewer.dispose()
        canvas.hidden = true
        tools.hidden = true
        fallback('三维预览暂时不可用。')
      }, { once: true })
    }).catch(() => {
      if (!request.signal.aborted) fallback('三维预览暂时不可用。')
    })
  } else {
    fallback('该案例未附浏览器预览网格。')
  }
  return panel
}

async function preview(entry, key, title) {
  previewRequest?.abort()
  previewRequest = new AbortController()
  const { signal } = previewRequest
  $('file-title').textContent = title
  $('file-content').textContent = '正在读取…'
  if (!$('file-dialog').open) $('file-dialog').showModal()
  try {
    const response = await api(fileUrl(entry.id, key), { signal })
    const text = await response.text()
    if (!signal.aborted) $('file-content').textContent = key === 'notes'
      ? text : JSON.stringify(JSON.parse(text), null, 2)
  } catch (error) {
    if (!signal.aborted) $('file-content').textContent = error.message
  }
}

function assetPanel(entry) {
  const panel = card('标记与验证文件')
  const body = element('div', undefined, 'card-body')
  for (const [key, title] of Object.entries(assetLabels)) {
    const file = entry.files[key]
    if (!file) continue
    const row = element('div', undefined, 'asset')
    const description = element('div')
    description.append(element('b', title), element('small', file.name))
    const actions = element('div', undefined, 'actions')
    if (key !== 'sourceDwg') actions.append(button('查看', () => preview(entry, key, title)))
    actions.append(link('下载', fileUrl(entry.id, key, true)))
    row.append(description, actions)
    body.append(row)
  }
  panel.append(body)
  return panel
}

function metadataPanel(entry) {
  const { metadata: meta, review } = entry
  const panel = card('元信息')
  const list = element('dl', undefined, 'card-body')
  const rows = [
    ['样本类型', entry.kind === 'regression' ? '合成回归样本' : '实际工程图'],
    ['图纸版本', meta.revision], ['图纸日期', meta.drawingDate], ['材料', meta.material],
    ['图面比例', meta.scales.join(' / ')],
    ['实测记录日期', meta.trialDate + (meta.dateBasis === 'archive' ? '（归档日期）' : '')],
    ['执行 Agent', meta.agent], ['MarkCAD', meta.markcad], ['Git 基线', meta.gitBase],
    ['运行状态', meta.runtime], ['AutoCAD', meta.autocad], ['FreeCAD', meta.freecad],
    ['STEP 回读探针', review.probes && `${review.probes.passed} / ${review.probes.total} 通过`],
    ['源文件', meta.sourceName], ['源 DWG SHA-256', meta.sourceSha256],
    ['入库时间', new Date(entry.importedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) + '（北京时间）'],
  ]
  for (const [name, value] of rows) {
    list.append(element('dt', name), element('dd', value || '未核实',
      name.endsWith('SHA-256') ? 'mono' : undefined))
  }
  panel.append(list)
  return panel
}

function notesPanel(entry) {
  const panel = card('AI 工作体会')
  const body = element('div', undefined, 'card-body notes')
  const { reading, verification, improvement, limitations } = entry.review
  for (const [title, text] of [['读图卡点', reading], ['检验依据', verification], ['可复用改进', improvement]]) {
    body.append(element('b', title), element('p', text))
  }
  if (limitations.length) {
    const list = element('ul')
    list.append(...limitations.map((item) => element('li', item)))
    body.append(element('b', '复核事项'), list)
  }
  const actions = element('div', undefined, 'actions')
  actions.append(button('查看完整记录', () => preview(entry, 'notes', 'AI 原始记录')),
    link('下载 Markdown', fileUrl(entry.id, 'notes', true)))
  body.append(actions)
  panel.append(body)
  return panel
}

function renderCase(entry) {
  active = entry.id
  releaseView()
  history.replaceState(null, '', '#' + entry.id)
  renderList()
  const hero = element('header', undefined, 'hero')
  const heading = element('div', undefined, 'title-row')
  heading.append(element('h1', entry.title), element('span', statusLabel[entry.review.status], 'badge ' + entry.review.status))
  hero.append(element('p', entry.drawingNumber, 'case-id'), heading, element('p', entry.summary))
  const panels = element('div', undefined, 'panels')
  panels.append(drawingPanel(entry), modelPanel(entry))
  const below = element('div', undefined, 'panels below')
  const left = element('div', undefined, 'stack')
  left.append(assetPanel(entry), notesPanel(entry))
  below.append(left, metadataPanel(entry))
  $('detail').replaceChildren(hero, panels, below)
}

async function refreshCases(id) {
  cases = await (await api('/api/cases')).json()
  const entry = cases.find((item) => item.id === id) || cases[0]
  if (entry) renderCase(entry)
  else {
    renderList()
    $('detail').replaceChildren(element('h1', '暂无实测案例'), element('p', '已入库的工程会显示在这里。', 'muted'))
  }
}

$('search').addEventListener('input', renderList)
$('login').addEventListener('submit', async (event) => {
  event.preventDefault()
  $('login-message').textContent = ''
  const submit = $('login').querySelector('[type="submit"]')
  submit.disabled = true
  try {
    const auth = new URLSearchParams({ password: $('password').value })
    const { role } = await (await api('/api/login', { method: 'POST', body: auth })).json()
    $('login').reset()
    showSession(role)
    await refreshCases(location.hash.slice(1))
  } catch (error) {
    if ($('login').hidden) $('detail').textContent = error.message
    else $('login-message').textContent = error.message
  } finally { submit.disabled = false }
})
$('logout').addEventListener('click', async () => {
  try {
    await api('/api/logout', { method: 'POST' })
    history.replaceState(null, '', location.pathname)
    showSession(null)
    $('password').focus()
  } catch (error) {
    window.alert(error.message)
  }
})

$('open-upload').addEventListener('click', () => $('upload-dialog').showModal())
for (const node of document.querySelectorAll('[data-close]')) {
  node.addEventListener('click', () => $(node.dataset.close).close())
}
$('file-dialog').addEventListener('close', () => {
  previewRequest?.abort()
  $('file-content').textContent = ''
})
$('upload-dialog').addEventListener('cancel', (event) => {
  if (uploadBusy) event.preventDefault()
})
$('project-dir').addEventListener('change', async (event) => {
  const files = [...event.target.files]
  bundle = undefined
  $('submit-upload').disabled = true
  $('upload-message').textContent = ''
  $('upload-selection').textContent = ''
  const byPath = new Map(files.map((f) => [f.webkitRelativePath.split('/').slice(1).join('/'), f]))
  const manifest = byPath.get('case.json')
  if (!files.length) return
  try {
    if (!manifest || manifest.size > 64 * 1024) throw new Error('所选目录根部需要有效的 case.json。')
    const entry = JSON.parse(await manifest.text())
    if ($('project-dir').files[0] !== files[0]) return
    if (entry.format !== 'markcad-review-case' || !entry.artifacts || typeof entry.id !== 'string') {
      throw new Error('无法识别案例清单。')
    }
    const filesByKind = Object.entries(entry.artifacts).map(([key, path]) => {
      const file = byPath.get(path)
      if (!file) throw new Error(`目录中缺少 ${path}。`)
      return [key, file, path.split('/').at(-1)]
    })
    bundle = new FormData()
    bundle.append('manifest', manifest, 'case.json')
    for (const [key, file, name] of filesByKind) bundle.append(key, file, name)
    $('upload-selection').textContent = `${entry.drawingNumber || entry.id} · ${filesByKind.length} 份附件`
    $('submit-upload').disabled = false
  } catch (error) { $('upload-message').textContent = error.message }
})
$('upload-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!bundle || uploadBusy) return
  const submit = $('submit-upload')
  const cancel = $('upload-form').querySelector('[data-close]')
  uploadBusy = true
  submit.disabled = cancel.disabled = $('project-dir').disabled = true
  $('upload-message').textContent = ''
  submit.textContent = '正在入库…'
  try {
    const { id } = await (await api('/api/cases', { method: 'POST', body: bundle })).json()
    bundle = undefined
    $('upload-form').reset()
    $('upload-selection').textContent = ''
    $('upload-dialog').close()
    $('search').value = ''
    await refreshCases(id)
  } catch (error) {
    if ($('upload-dialog').open) $('upload-message').textContent = error.message
    else $('detail').textContent = error.message
  } finally {
    uploadBusy = false
    submit.disabled = !bundle
    cancel.disabled = $('project-dir').disabled = false
    submit.textContent = '录入数据库'
  }
})

try {
  const { role } = await (await api('/api/session')).json()
  showSession(role)
  if (role) await refreshCases(location.hash.slice(1))
} catch (error) {
  if ($('workspace').hidden) $('boot-message').textContent = error.message
  else $('detail').textContent = error.message
}
