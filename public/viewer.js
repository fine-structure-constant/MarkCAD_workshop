const radians = (degrees) => degrees * Math.PI / 180
const iso = [radians(43), radians(33)]
const views = { iso, top: [0, Math.PI / 2], front: [-Math.PI / 2, 0] }

export function mountViewer(canvas, mesh, onView) {
  const gl = canvas.getContext('webgl', { antialias: true, alpha: true })
  if (!gl) throw new Error('浏览器无法启用 WebGL。')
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
    varying vec3 lightNormal;
    void main() {
      vec3 point = position - center;
      gl_Position = vec4(dot(point, right) * screen.x, dot(point, up) * screen.y, -dot(point, camera) * depth, 1.0);
      lightNormal = vec3(dot(normal, right), dot(normal, up), dot(normal, camera));
    }`)
  const fs = shader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    uniform bool lines;
    varying vec3 lightNormal;
    void main() {
      if (lines) {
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
  const uniforms = Object.fromEntries(['center', 'camera', 'right', 'up', 'screen', 'depth', 'lines']
    .map((name) => [name, gl.getUniformLocation(program, name)]))
  const makeBuffer = (values) => {
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(values), gl.STATIC_DRAW)
    return buffer
  }
  const faces = makeBuffer(mesh.triangles)
  const edges = makeBuffer(mesh.edges)
  const faceCount = mesh.triangles.length / 6
  const edgeCount = mesh.edges.length / 3
  let yaw = iso[0]
  let pitch = iso[1]
  let zoom = 1
  let dragging
  let frame = 0
  gl.enable(gl.DEPTH_TEST)
  gl.depthFunc(gl.LEQUAL)
  gl.clearColor(0, 0, 0, 0)
  gl.uniform3fv(uniforms.center, mesh.center)
  gl.uniform1f(uniforms.depth, 0.95 / mesh.radius)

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
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    const c = Math.cos(yaw)
    const s = Math.sin(yaw)
    const cp = Math.cos(pitch)
    const sp = Math.sin(pitch)
    gl.uniform3f(uniforms.camera, c * cp, s * cp, sp)
    gl.uniform3f(uniforms.right, -s, c, 0)
    gl.uniform3f(uniforms.up, -c * sp, -s * sp, cp)
    const scale = 0.91 * zoom / mesh.radius
    gl.uniform2f(uniforms.screen, scale * Math.min(1, height / width), scale * Math.min(1, width / height))
    gl.uniform1i(uniforms.lines, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, faces)
    gl.enableVertexAttribArray(attrs.position)
    gl.enableVertexAttribArray(attrs.normal)
    gl.vertexAttribPointer(attrs.position, 3, gl.FLOAT, false, 24, 0)
    gl.vertexAttribPointer(attrs.normal, 3, gl.FLOAT, false, 24, 12)
    gl.enable(gl.POLYGON_OFFSET_FILL)
    gl.polygonOffset(1, 1)
    gl.drawArrays(gl.TRIANGLES, 0, faceCount)
    gl.disable(gl.POLYGON_OFFSET_FILL)
    gl.uniform1i(uniforms.lines, 1)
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
  canvas.onpointerdown = (event) => {
    if (event.button !== 0 || !event.isPrimary) return
    canvas.focus()
    dragging = { x: event.clientX, y: event.clientY }
    canvas.setPointerCapture(event.pointerId)
  }
  canvas.onpointermove = (event) => {
    if (!dragging || !event.isPrimary) return
    rotate((dragging.x - event.clientX) * 0.01, (event.clientY - dragging.y) * 0.01)
    dragging = { x: event.clientX, y: event.clientY }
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
    }[event.key]
    if (action) { event.preventDefault(); action() }
  }
  view('iso')
  return {
    view, resize,
    dispose() {
      observer.disconnect()
      cancelAnimationFrame(frame)
      gl.deleteBuffer(faces)
      gl.deleteBuffer(edges)
      gl.deleteProgram(program)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    },
  }
}
