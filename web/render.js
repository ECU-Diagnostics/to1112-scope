/*
 * render.js — trace renderers.  Both take vertices in device pixels (y down).
 *   GLRenderer (WebGL2): 1px GL lines/points, graticule, intensity-graded phosphor
 *     persistence (float accumulation texture with exponential decay).
 *   Canvas2DRenderer: same interface for browsers without WebGL2.
 * scene = {traces:[{v:Float32Array, count, prim:'lines'|'strip'|'points', color:[r,g,b], ch:0|1}],
 *          persist:{on, decay (0..1 per frame, 1 = infinite), accumulate:bool}, thick:bool, psize}
 */
(function (root) {
  'use strict';

  const BG = [0.02, 0.024, 0.03];
  const GRID = [0.42, 0.45, 0.5, 0.22];
  const AXIS = [0.55, 0.58, 0.63, 0.55];

  // ------------------------------------------------------------ graticule
  /** returns {grid:Float32Array, axis:Float32Array} as GL_LINES vertex pairs (device px) */
  function graticule(W, H, dpr) {
    const g = [], a = [];
    const px = (v, max) => Math.min(max - 0.5, Math.max(0.5, Math.round(v) + 0.5));
    for (let i = 0; i <= 10; i++) {
      const x = px(i * W / 10, W);
      (i === 0 || i === 10 ? a : g).push(x, 0, x, H);
    }
    for (let j = 0; j <= 8; j++) {
      const y = px(j * H / 8, H);
      (j === 0 || j === 8 ? a : g).push(0, y, W, y);
    }
    const cx = px(W / 2, W), cy = px(H / 2, H);
    a.push(cx, 0, cx, H, 0, cy, W, cy);
    const tl = Math.max(3, Math.round(3 * dpr)), te = Math.max(4, Math.round(5 * dpr));
    for (let i = 0; i <= 50; i++) {                 // 5 subdivisions per division
      if (i % 5 === 0) continue;
      const x = px(i * W / 50, W);
      a.push(x, cy - tl, x, cy + tl + 1);
      a.push(x, 0, x, te, x, H - te, x, H);
    }
    for (let j = 0; j <= 40; j++) {
      if (j % 5 === 0) continue;
      const y = px(j * H / 40, H);
      a.push(cx - tl, y, cx + tl + 1, y);
      a.push(0, y, te, y, W - te, y, W, y);
    }
    return { grid: new Float32Array(g), axis: new Float32Array(a) };
  }

  // --------------------------------------------------------------- WebGL2
  const VS_LINE = `#version 300 es
  in vec2 p; uniform vec2 res; uniform vec2 shift; uniform float psize;
  void main(){ vec2 q=(p+shift)/res*2.0-1.0; gl_Position=vec4(q.x,-q.y,0.0,1.0); gl_PointSize=psize; }`;
  const FS_COL = `#version 300 es
  precision mediump float; uniform vec4 col; out vec4 o; void main(){ o=col; }`;
  const VS_QUAD = `#version 300 es
  out vec2 uv; void main(){ vec2 p=vec2(float((gl_VertexID<<1)&2), float(gl_VertexID&2));
    uv=p; gl_Position=vec4(p*2.0-1.0,0.0,1.0); }`;
  const FS_COMP = `#version 300 es
  precision highp float; in vec2 uv; uniform sampler2D tex; uniform vec3 c1; uniform vec3 c2; uniform float gain;
  out vec4 o;
  void main(){ vec4 t=texture(tex,uv);
    float a=1.0-exp(-t.r*gain), b=1.0-exp(-t.g*gain);
    // intensity grading: dim -> channel colour, hot -> towards white
    vec3 col=c1*a*0.85 + c2*b*0.85 + vec3(1.0)*0.25*(a*a+b*b);
    o=vec4(col,1.0); }`;

  function compile(gl, vs, fs) {
    const mk = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(p, 0, 'p');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name] = gl.getUniformLocation(p, a.name); }
    return { p, u };
  }

  class GLRenderer {
    constructor(canvas) {
      const gl = canvas.getContext('webgl2', {
        antialias: false, alpha: false, depth: false, stencil: false,
        premultipliedAlpha: false, preserveDrawingBuffer: false,
        desynchronized: true, powerPreference: 'high-performance',
      });
      if (!gl) throw new Error('no webgl2');
      this.kind = 'webgl2';
      this.canvas = canvas; this.gl = gl;
      this.line = compile(gl, VS_LINE, FS_COL);
      this.quadFade = compile(gl, VS_QUAD, FS_COL);
      this.comp = compile(gl, VS_QUAD, FS_COMP);
      this.floatOK = !!gl.getExtension('EXT_color_buffer_float');
      this.vao = gl.createVertexArray();
      this.emptyVao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);
      this.vbo = [gl.createBuffer(), gl.createBuffer(), gl.createBuffer(), gl.createBuffer()];
      this.vcap = [0, 0, 0, 0];
      this.gridBuf = gl.createBuffer(); this.axisBuf = gl.createBuffer();
      gl.enableVertexAttribArray(0);
      this.W = this.H = 0; this.tex = null; this.fbo = null;
      gl.disable(gl.DEPTH_TEST);
    }
    resize(W, H, dpr) {
      const gl = this.gl;
      this.canvas.width = W; this.canvas.height = H;
      this.W = W; this.H = H; this.dpr = dpr;
      const g = graticule(W, H, dpr);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.gridBuf); gl.bufferData(gl.ARRAY_BUFFER, g.grid, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.axisBuf); gl.bufferData(gl.ARRAY_BUFFER, g.axis, gl.STATIC_DRAW);
      this.nGrid = g.grid.length / 2; this.nAxis = g.axis.length / 2;
      if (this.tex) { gl.deleteTexture(this.tex); gl.deleteFramebuffer(this.fbo); this.tex = null; }
    }
    ensurePersist() {
      if (this.tex) return;
      const gl = this.gl;
      this.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      if (this.floatOK) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, this.W, this.H, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.W, this.H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE && this.floatOK) {
        this.floatOK = false; gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteTexture(this.tex); gl.deleteFramebuffer(this.fbo); this.tex = null;
        return this.ensurePersist();
      }
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    clearPersist() {
      if (!this.tex) return;
      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    dropPersist() {
      if (!this.tex) return;
      this.gl.deleteTexture(this.tex); this.gl.deleteFramebuffer(this.fbo); this.tex = null;
    }
    upload(i, v, count) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo[i]);
      const n = count * 2;
      if (this.vcap[i] < n) { this.vcap[i] = Math.max(n, 8192); gl.bufferData(gl.ARRAY_BUFFER, this.vcap[i] * 4, gl.DYNAMIC_DRAW); }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, v, 0, n);
    }
    drawBuf(buf, prim, count) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(prim === 'lines' ? gl.LINES : prim === 'points' ? gl.POINTS : gl.LINE_STRIP, 0, count);
    }
    draw(scene) {
      const gl = this.gl, W = this.W, H = this.H, L = this.line;
      const tr = scene.traces;
      for (let i = 0; i < tr.length && i < 4; i++) if (tr[i].count) this.upload(i, tr[i].v, tr[i].count);
      gl.bindVertexArray(this.vao);
      const ps = scene.psize || Math.max(1, Math.round(this.dpr || 1));
      const P = scene.persist;

      if (P && P.on) {
        this.ensurePersist();
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
        gl.viewport(0, 0, W, H);
        gl.enable(gl.BLEND);
        if (P.accumulate) {
          if (P.decay < 1) {
            gl.useProgram(this.quadFade.p);
            gl.uniform4f(this.quadFade.u.col, 0, 0, 0, 0);
            gl.blendEquation(gl.FUNC_ADD);
            gl.blendColor(P.decay, P.decay, P.decay, P.decay);
            gl.blendFunc(gl.ZERO, gl.CONSTANT_COLOR);
            gl.bindVertexArray(this.emptyVao);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            if (!this.floatOK) {           // 8-bit target: also subtract 1 LSB so it reaches 0
              gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT);
              gl.blendFunc(gl.ONE, gl.ONE);
              gl.uniform4f(this.quadFade.u.col, 1.5 / 255, 1.5 / 255, 0, 0);
              gl.drawArrays(gl.TRIANGLES, 0, 3);
              gl.blendEquation(gl.FUNC_ADD);
            }
            gl.bindVertexArray(this.vao);
          }
          gl.useProgram(L.p);
          gl.uniform2f(L.u.res, W, H); gl.uniform2f(L.u.shift, 0, 0); gl.uniform1f(L.u.psize, ps);
          gl.blendFunc(gl.ONE, gl.ONE);
          const inc = this.floatOK ? 1.0 : 0.25;
          for (let i = 0; i < tr.length && i < 4; i++) {
            if (!tr[i].count || tr[i].ch == null) continue;
            gl.uniform4f(L.u.col, tr[i].ch === 0 ? inc : 0, tr[i].ch === 1 ? inc : 0, 0, 0);
            this.drawBuf(this.vbo[i], tr[i].prim, tr[i].count);
          }
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      } else if (this.tex) this.dropPersist();

      gl.viewport(0, 0, W, H);
      gl.disable(gl.BLEND);
      gl.clearColor(BG[0], BG[1], BG[2], 1); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(L.p);
      gl.uniform2f(L.u.res, W, H); gl.uniform2f(L.u.shift, 0, 0); gl.uniform1f(L.u.psize, ps);
      gl.uniform4f(L.u.col, GRID[0], GRID[1], GRID[2], GRID[3]); this.drawBuf(this.gridBuf, 'lines', this.nGrid);
      gl.uniform4f(L.u.col, AXIS[0], AXIS[1], AXIS[2], AXIS[3]); this.drawBuf(this.axisBuf, 'lines', this.nAxis);

      if (P && P.on && this.tex) {
        gl.useProgram(this.comp.p);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.tex);
        gl.uniform1i(this.comp.u.tex, 0);
        const c1 = P.colors[0], c2 = P.colors[1];
        gl.uniform3f(this.comp.u.c1, c1[0], c1[1], c1[2]);
        gl.uniform3f(this.comp.u.c2, c2[0], c2[1], c2[2]);
        gl.uniform1f(this.comp.u.gain, this.floatOK ? 0.35 : 1.4);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.bindVertexArray(this.emptyVao);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(this.vao);
        gl.useProgram(L.p);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      }
      // newest frame on top, full brightness
      for (let i = 0; i < tr.length && i < 4; i++) {
        const t = tr[i];
        if (!t.count) continue;
        const a = t.alpha == null ? 1 : t.alpha;
        gl.uniform4f(L.u.col, t.color[0], t.color[1], t.color[2], a);
        gl.uniform2f(L.u.shift, 0, 0);
        this.drawBuf(this.vbo[i], t.prim, t.count);
        if (scene.thick && t.prim !== 'points') {
          gl.uniform2f(L.u.shift, 0, 1); this.drawBuf(this.vbo[i], t.prim, t.count);
          if (t.prim === 'strip') { gl.uniform2f(L.u.shift, 1, 0); this.drawBuf(this.vbo[i], t.prim, t.count); }
        }
      }
    }
  }

  // ------------------------------------------------------------ Canvas 2D
  function css(c, a) { return 'rgba(' + (c[0] * 255 | 0) + ',' + (c[1] * 255 | 0) + ',' + (c[2] * 255 | 0) + ',' + (a == null ? 1 : a) + ')'; }

  class Canvas2DRenderer {
    constructor(canvas) {
      this.kind = '2d';
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
      this.pc = null;
    }
    resize(W, H, dpr) {
      this.canvas.width = W; this.canvas.height = H; this.W = W; this.H = H; this.dpr = dpr;
      this.g = graticule(W, H, dpr); this.pc = null;
    }
    clearPersist() { if (this.pc) this.pc.getContext('2d').clearRect(0, 0, this.W, this.H); }
    lines(ctx, v, n) {
      ctx.beginPath();
      for (let i = 0; i < n * 2; i += 4) { ctx.moveTo(v[i], v[i + 1]); ctx.lineTo(v[i + 2], v[i + 3]); }
      ctx.stroke();
    }
    trace(ctx, t, thick) {
      const v = t.v, n = t.count;
      if (t.prim === 'lines') {
        for (let i = 0; i < n * 2; i += 4) {   // crisp 1px columns
          const x = v[i] - 0.5, y = v[i + 1], h = v[i + 3] - y;
          ctx.fillRect(x, y, thick ? 2 : 1, Math.max(1, h) + (thick ? 1 : 0));
        }
      } else if (t.prim === 'points') {
        const s = Math.max(1, Math.round(this.dpr));
        for (let i = 0; i < n * 2; i += 2) ctx.fillRect(v[i] - 0.5, v[i + 1] - s / 2, s, s);
      } else {
        ctx.lineWidth = thick ? 2 : 1;
        ctx.beginPath();
        ctx.moveTo(v[0], v[1]);
        for (let i = 2; i < n * 2; i += 2) ctx.lineTo(v[i], v[i + 1]);
        ctx.stroke();
      }
    }
    draw(scene) {
      const ctx = this.ctx, W = this.W, H = this.H;
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = css(BG); ctx.fillRect(0, 0, W, H);
      ctx.lineWidth = 1;
      ctx.strokeStyle = css(GRID, GRID[3]); this.lines(ctx, this.g.grid, this.g.grid.length / 2);
      ctx.strokeStyle = css(AXIS, AXIS[3]); this.lines(ctx, this.g.axis, this.g.axis.length / 2);
      const P = scene.persist;
      if (P && P.on) {
        if (!this.pc) { this.pc = document.createElement('canvas'); this.pc.width = W; this.pc.height = H; }
        const pc = this.pc.getContext('2d');
        if (P.accumulate) {
          if (P.decay < 1) {
            pc.globalCompositeOperation = 'destination-out';
            pc.fillStyle = 'rgba(0,0,0,' + Math.max(0.02, 1 - P.decay) + ')';
            pc.fillRect(0, 0, W, H);
          }
          pc.globalCompositeOperation = 'lighter';
          for (const t of scene.traces) {
            if (!t.count || t.ch == null) continue;
            pc.fillStyle = pc.strokeStyle = css(t.color, 0.25);
            this.trace(pc, t, false);
          }
        }
        ctx.drawImage(this.pc, 0, 0);
      } else this.pc = null;
      for (const t of scene.traces) {
        if (!t.count) continue;
        ctx.fillStyle = ctx.strokeStyle = css(t.color, t.alpha);
        this.trace(ctx, t, scene.thick);
      }
    }
  }

  function createRenderer(canvas, force2d) {
    if (!force2d) {
      try { return new GLRenderer(canvas); } catch (e) { console.warn('WebGL2 недоступен:', e.message); }
    }
    let r = new Canvas2DRenderer(canvas);
    if (!r.ctx && canvas.parentNode) {       // canvas already owns a (broken) webgl context
      const c2 = canvas.cloneNode(false);
      canvas.parentNode.replaceChild(c2, canvas);
      r = new Canvas2DRenderer(c2);
    }
    return r;
  }

  const api = { createRenderer, GLRenderer, Canvas2DRenderer, graticule };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OscRender = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
