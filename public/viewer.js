const radians = (degrees) => degrees * Math.PI / 180
const iso = [radians(43), radians(33)]
const views = { iso, top: [0, Math.PI / 2], front: [-Math.PI / 2, 0] }

export function mountViewer(canvas, mesh, onView, onActivate) {
  const gl = canvas.getContext('webgl', { antialias: true, alpha: true, stencil: true })
  if (!gl) throw new Error('浏览器无法启用 WebGL。')
  const canFillSection = gl.getParameter(gl.STENCIL_BITS) > 0
  function shader(type, source) {
    const compiled = gl.createShader(type)
    gl.shaderSource(compiled, source)
    gl.compileShader(compiled)
    if (!gl.getShaderParameter(compiled, gl.COMPILE_STATUS)) {
      const message = gl.getShaderInfoLog(compiled)
      gl.deleteShader(compiled)
      throw new Error(message)
    }
    return compiled
  }
  const program = gl.createProgram()
  const vs = shader(gl.VERTEX_SHADER, `
    attribute vec3 position;
    attribute vec3 normal;
    uniform vec3 center, camera, right, up;
    uniform vec2 screen;
    uniform float depth;
    varying mediump vec3 lightNormal, modelPoint;
    void main() {
      vec3 point = position - center;
      gl_Position = vec4(dot(point, right) * screen.x, dot(point, up) * screen.y, -dot(point, camera) * depth, 1.0);
      lightNormal = vec3(dot(normal, right), dot(normal, up), dot(normal, camera));
      modelPoint = point * depth;
    }`)
  const fs = shader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    uniform int drawMode;
    uniform vec4 clipPlane;
    varying mediump vec3 lightNormal, modelPoint;
    void main() {
      if (drawMode != 2 && dot(clipPlane.xyz, modelPoint) > clipPlane.w) discard;
      if (drawMode == 2) {
        float stripe = step(0.14, fract(dot(modelPoint, vec3(0.9, 0.7, 0.5)) * 28.0));
        gl_FragColor = vec4(mix(vec3(0.54, 0.31, 0.10), vec3(0.99, 0.69, 0.33), stripe), 1.0);
      } else if (drawMode == 1) {
        gl_FragColor = vec4(0.11, 0.23, 0.28, 1.0);
      } else {
        vec3 n = normalize(lightNormal);
        if (n.z < 0.0) n = -n;
        float light = 0.49 + 0.46 * max(dot(n, normalize(vec3(-0.38, 0.66, 0.72))), 0.0);
        gl_FragColor = vec4(vec3(0.47, 0.68, 0.75) * light + vec3(0.19, 0.20, 0.20), 1.0);
      }
    }`)
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('预览渲染器初始化失败。')

  gl.useProgram(program)
  const attrs = Object.fromEntries(['position', 'normal'].map((name) => [name, gl.getAttribLocation(program, name)]))
  const uniforms = Object.fromEntries(['center', 'camera', 'right', 'up', 'screen', 'depth', 'drawMode', 'clipPlane']
    .map((name) => [name, gl.getUniformLocation(program, name)]))
  const makeBuffer = (values) => {
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(values), gl.STATIC_DRAW)
    return buffer
  }
  const faces = makeBuffer(mesh.triangles)
  const edges = makeBuffer(mesh.edges)
  const cap = gl.createBuffer()
  const bounds = Array.from({ length: 3 }, () => [Infinity, -Infinity])
  for (let i = 0; i < mesh.triangles.length; i += 6) {
    for (let axis = 0; axis < 3; axis++) {
      const value = mesh.triangles[i + axis]
      bounds[axis][0] = Math.min(bounds[axis][0], value)
      bounds[axis][1] = Math.max(bounds[axis][1], value)
    }
  }
  const faceCount = mesh.triangles.length / 6
  const edgeCount = mesh.edges.length / 3
  let yaw = iso[0]
  let pitch = iso[1]
  let zoom = 1
  let dragging
  let section
  let frame = 0
  gl.enable(gl.DEPTH_TEST)
  gl.depthFunc(gl.LEQUAL)
  gl.clearColor(0, 0, 0, 0)
  gl.uniform3fv(uniforms.center, mesh.center)
  const depth = 0.95 / mesh.radius
  gl.uniform1f(uniforms.depth, depth)

  function fillSection() {
    // A ray through the cut plane has an odd number of crossings on the
    // retained side when its point on the plane lies inside a closed solid.
    gl.enable(gl.STENCIL_TEST)
    gl.stencilFunc(gl.ALWAYS, 0, 1)
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT)
    gl.disable(gl.DEPTH_TEST)
    gl.colorMask(false, false, false, false)
    gl.drawArrays(gl.TRIANGLES, 0, faceCount)
    gl.colorMask(true, true, true, true)
    gl.enable(gl.DEPTH_TEST)

    gl.stencilFunc(gl.NOTEQUAL, 0, 1)
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP)
    gl.uniform1i(uniforms.drawMode, 2)
    gl.bindBuffer(gl.ARRAY_BUFFER, cap)
    gl.disableVertexAttribArray(attrs.normal)
    gl.vertexAttribPointer(attrs.position, 3, gl.FLOAT, false, 0, 0)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
    gl.disable(gl.STENCIL_TEST)
  }

  function draw() {
    frame = 0
    const density = Math.min(devicePixelRatio, 2)
    const width = Math.max(1, Math.round(canvas.clientWidth * density))
    const height = Math.max(1, Math.round(canvas.clientHeight * density))
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    gl.viewport(0, 0, width, height)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT)
    const c = Math.cos(yaw)
    const s = Math.sin(yaw)
    const cp = Math.cos(pitch)
    const sp = Math.sin(pitch)
    gl.uniform3f(uniforms.camera, c * cp, s * cp, sp)
    gl.uniform3f(uniforms.right, -s, c, 0)
    gl.uniform3f(uniforms.up, -c * sp, -s * sp, cp)
    const scale = 0.91 * zoom / mesh.radius
    gl.uniform2f(uniforms.screen, scale * Math.min(1, height / width), scale * Math.min(1, width / height))
    gl.uniform1i(uniforms.drawMode, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, faces)
    gl.enableVertexAttribArray(attrs.position)
    gl.enableVertexAttribArray(attrs.normal)
    gl.vertexAttribPointer(attrs.position, 3, gl.FLOAT, false, 24, 0)
    gl.vertexAttribPointer(attrs.normal, 3, gl.FLOAT, false, 24, 12)
    gl.enable(gl.POLYGON_OFFSET_FILL)
    gl.polygonOffset(1, 1)
    gl.drawArrays(gl.TRIANGLES, 0, faceCount)
    gl.disable(gl.POLYGON_OFFSET_FILL)
    if (section && canFillSection) fillSection()
    gl.uniform1i(uniforms.drawMode, 1)
    gl.bindBuffer(gl.ARRAY_BUFFER, edges)
    gl.disableVertexAttribArray(attrs.normal)
    gl.vertexAttribPointer(attrs.position, 3, gl.FLOAT, false, 0, 0)
    gl.drawArrays(gl.LINES, 0, edgeCount)
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(draw) }
  const observer = new ResizeObserver(schedule)
  observer.observe(canvas)

  function view(name) {
    ;[yaw, pitch] = views[name]
    zoom = 1
    onView(name)
    schedule()
  }
  function rotate(dx, dy) {
    yaw += dx
    pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch + dy))
    onView(null)
    schedule()
  }
  function resize(factor) {
    zoom = Math.max(0.45, Math.min(8, zoom * factor))
    schedule()
  }
  function setSection(axis, fraction = 0.5, reverse = false) {
    section = axis !== null
    const plane = [0, 0, 0, 0]
    if (section) {
      const [min, max] = bounds[axis]
      const position = min + (max - min) * fraction
      const sign = reverse ? -1 : 1
      plane[axis] = sign
      plane[3] = (position - mesh.center[axis]) * depth * sign
      const u = (axis + 1) % 3
      const v = (axis + 2) % 3
      const corners = [[0, 0], [1, 0], [1, 1], [0, 0], [1, 1], [0, 1]]
      const vertices = corners.flatMap(([a, b]) => {
        const p = [...mesh.center]
        p[axis] = position
        p[u] = bounds[u][a]
        p[v] = bounds[v][b]
        return p
      })
      gl.bindBuffer(gl.ARRAY_BUFFER, cap)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.DYNAMIC_DRAW)
      gl.uniform4fv(uniforms.clipPlane, plane)
      schedule()
      return position
    }
    gl.uniform4fv(uniforms.clipPlane, plane)
    schedule()
    return null
  }
  canvas.onpointerdown = (event) => {
    if (event.button !== 0 || !event.isPrimary) return
    canvas.focus()
    dragging = { x: event.clientX, y: event.clientY, distance: 0 }
    canvas.setPointerCapture(event.pointerId)
  }
  canvas.onpointermove = (event) => {
    if (!dragging || !event.isPrimary) return
    const dx = event.clientX - dragging.x
    const dy = event.clientY - dragging.y
    dragging.distance += Math.hypot(dx, dy)
    if (dragging.distance >= 5) rotate(-dx * 0.01, dy * 0.01)
    dragging.x = event.clientX
    dragging.y = event.clientY
  }
  canvas.onpointerup = (event) => {
    if (!dragging || !event.isPrimary) return
    const distance = dragging.distance + Math.hypot(event.clientX - dragging.x, event.clientY - dragging.y)
    dragging = null
    if (distance < 5) onActivate()
  }
  canvas.onlostpointercapture = () => { dragging = null }
  canvas.onwheel = (event) => {
    event.preventDefault()
    resize(event.deltaY < 0 ? 1.12 : 1 / 1.12)
  }
  canvas.onkeydown = (event) => {
    const action = {
      ArrowLeft: () => rotate(.14, 0), ArrowRight: () => rotate(-.14, 0),
      ArrowUp: () => rotate(0, .14), ArrowDown: () => rotate(0, -.14),
      '+': () => resize(1.2), '-': () => resize(1 / 1.2), Home: () => view('iso'),
      Enter: onActivate, ' ': onActivate,
    }[event.key]
    if (action) { event.preventDefault(); action() }
  }
  view('iso')
  return {
    view, resize, setSection, canFillSection,
    dispose() {
      observer.disconnect()
      cancelAnimationFrame(frame)
      gl.deleteBuffer(faces)
      gl.deleteBuffer(edges)
      gl.deleteBuffer(cap)
      gl.deleteProgram(program)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    },
  }
}
