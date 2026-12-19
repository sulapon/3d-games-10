/* =====================================================================
   3D 遊戲共用引擎骨架（three.js r1xx 全域版）
   所有遊戲都靠這支檔案：載入 GLB、正規化尺寸、動作播放、觸控搖桿、
   鏡頭拖曳、音效合成、存檔、FPS 與診斷 hook。
   遊戲端只需要 new 引擎() 之後自己寫玩法。
   ===================================================================== */
(function (global) {
  'use strict';

  /* ---------- 診斷 hook（驗收用，不可刪） ---------- */
  const __G = global.__G = {
    ready: false,
    error: null,
    assets: {},
    notes: {},
    hooks: {},
    fps: 0,
    frames: 0
  };
  global.addEventListener('error', (e) => {
    __G.error = String((e && e.message) || e);
    console.error('[GAME ERROR]', e && e.message, e && e.filename, e && e.lineno);
  });
  global.addEventListener('unhandledrejection', (e) => {
    __G.error = 'Promise: ' + String((e && e.reason) || e);
    console.error('[GAME PROMISE ERROR]', e && e.reason);
  });

  /* ---------- base64 -> ArrayBuffer ---------- */
  function b64buf(b64) {
    const s = global.atob(b64);
    const n = s.length;
    const u = new Uint8Array(n);
    for (let i = 0; i < n; i++) u[i] = s.charCodeAt(i);
    return u.buffer;
  }

  /* ---------- 資源載入 ---------- */
  // GLB_B64 由建置腳本注入：{ key: "base64..." }
  const loader = new THREE.GLTFLoader();
  const cache = {};

  function loadGLB(key) {
    if (cache[key]) return Promise.resolve(cache[key]);
    const raw = (global.GLB_B64 || {})[key];
    if (!raw) return Promise.reject(new Error('缺少資源 ' + key));
    return new Promise((res, rej) => {
      loader.parse(b64buf(raw), '', (g) => {
        cache[key] = g;
        __G.assets[key] = {
          clips: g.animations.map((a) => a.name),
          meshes: (function () {
            let c = 0;
            g.scene.traverse((o) => { if (o.isMesh) c++; });
            return c;
          })()
        };
        res(g);
      }, rej);
    });
  }

  async function loadAll(keys) {
    const out = {};
    for (const k of keys) out[k] = await loadGLB(k);
    return out;
  }

  /* ---------- 模型正規化：縮到指定高度、腳底貼 y=0、xz 置中 ---------- */
  function normalize(obj, targetH, opt) {
    opt = opt || {};
    obj.updateMatrixWorld(true);
    const bb = new THREE.Box3().setFromObject(obj);
    const size = new THREE.Vector3(); bb.getSize(size);
    const s = targetH / Math.max(size.y, 1e-6);
    obj.scale.setScalar(s);
    obj.updateMatrixWorld(true);
    const bb2 = new THREE.Box3().setFromObject(obj);
    const c2 = new THREE.Vector3(); bb2.getCenter(c2);
    obj.position.x -= c2.x;
    obj.position.z -= c2.z;
    if (opt.centerY) obj.position.y -= c2.y;
    else obj.position.y -= bb2.min.y;
    obj.updateMatrixWorld(true);
    return { scale: s, size: size.clone().multiplyScalar(s) };
  }

  // 只量 Mesh（排除 Sprite／Points），避免光暈撐大 bbox
  function measure(obj) {
    obj.updateMatrixWorld(true);
    const bb = new THREE.Box3();
    obj.traverse((c) => {
      if (c.isMesh && c.geometry) {
        if (!c.geometry.boundingBox) c.geometry.computeBoundingBox();
        const b = c.geometry.boundingBox.clone().applyMatrix4(c.matrixWorld);
        bb.union(b);
      }
    });
    const size = new THREE.Vector3(); bb.getSize(size);
    return { box: bb, size: size };
  }

  /* ---------- 複製模型（含骨骼） ---------- */
  function cloneModel(gltf) {
    return THREE.SkeletonUtils ? THREE.SkeletonUtils.clone(gltf.scene) : gltf.scene.clone(true);
  }

  // 幫模型建立 mixer 並播放指定動作，回傳 {mixer, action}
  function playClip(root, gltf, name, opt) {
    opt = opt || {};
    const clips = gltf.animations || [];
    if (!clips.length) return null;
    let clip = clips.find((c) => c.name === name);
    if (!clip) clip = clips.find((c) => c.name.toLowerCase().indexOf(String(name).toLowerCase()) >= 0);
    if (!clip) clip = clips[0];
    const mixer = new THREE.AnimationMixer(root);
    const action = mixer.clipAction(clip);
    action.setLoop(opt.once ? THREE.LoopOnce : THREE.LoopRepeat, Infinity);
    action.clampWhenFinished = !!opt.once;
    action.timeScale = opt.speed || 1;
    action.play();
    return { mixer: mixer, action: action, clip: clip };
  }

  /* ---------- 音效：全部 WebAudio 即時合成 ---------- */
  const AudioKit = {
    ctx: null,
    master: null,
    enabled: true,
    vol: 0.5,
    init() {
      if (this.ctx) return this.ctx;
      const AC = global.AudioContext || global.webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.vol;
      this.master.connect(this.ctx.destination);
      return this.ctx;
    },
    resume() { if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume(); },
    beep(freq, dur, type, gain, slideTo) {
      if (!this.enabled) return;
      const c = this.init(); if (!c) return;
      const o = c.createOscillator(), g = c.createGain();
      o.type = type || 'square';
      o.frequency.value = freq;
      if (slideTo) o.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), c.currentTime + dur);
      g.gain.value = gain == null ? 0.18 : gain;
      g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + dur);
      o.connect(g); g.connect(this.master);
      o.start(); o.stop(c.currentTime + dur + 0.02);
    },
    noise(dur, gain, filterFreq) {
      if (!this.enabled) return;
      const c = this.init(); if (!c) return;
      const len = Math.max(1, Math.floor(c.sampleRate * dur));
      const buf = c.createBuffer(1, len, c.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const src = c.createBufferSource(); src.buffer = buf;
      const bp = c.createBiquadFilter(); bp.type = 'lowpass'; bp.frequency.value = filterFreq || 1200;
      const g = c.createGain(); g.gain.value = gain == null ? 0.25 : gain;
      src.connect(bp); bp.connect(g); g.connect(this.master);
      src.start();
    },
    hit() { this.noise(0.12, 0.28, 900); this.beep(150, 0.09, 'sawtooth', 0.12, 60); },
    coin() { this.beep(880, 0.06, 'square', 0.12); setTimeout(() => this.beep(1320, 0.08, 'square', 0.1), 55); },
    hurt() { this.beep(220, 0.18, 'sawtooth', 0.2, 80); this.noise(0.1, 0.2, 500); },
    jump() { this.beep(420, 0.12, 'sine', 0.15, 900); },
    levelup() { [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => this.beep(f, 0.14, 'triangle', 0.16), i * 80)); },
    win() { [523, 659, 784, 1046, 1318].forEach((f, i) => setTimeout(() => this.beep(f, 0.18, 'triangle', 0.18), i * 110)); },
    lose() { [440, 349, 262].forEach((f, i) => setTimeout(() => this.beep(f, 0.28, 'sawtooth', 0.16), i * 160)); },
    click() { this.beep(660, 0.05, 'square', 0.09); }
  };

  /* ---------- 存檔 ---------- */
  const Save = {
    key(prefix) { return 'g10_' + prefix; },
    read(prefix, def) {
      try {
        const raw = localStorage.getItem(this.key(prefix));
        return raw ? JSON.parse(raw) : def;
      } catch (e) { return def; }
    },
    write(prefix, val) {
      try { localStorage.setItem(this.key(prefix), JSON.stringify(val)); return true; }
      catch (e) { return false; }
    },
    clear(prefix) { try { localStorage.removeItem(this.key(prefix)); } catch (e) {} }
  };

  /* ---------- 觸控搖桿（左半螢幕浮動） ---------- */
  class Joystick {
    constructor(rendererDom, opt) {
      opt = opt || {};
      this.el = rendererDom;
      this.x = 0; this.y = 0;
      this.active = false;
      this.pid = null;
      this.radius = opt.radius || 70;
      this.zone = opt.zone == null ? 0.5 : opt.zone; // 左半
      const pad = document.createElement('div');
      pad.style.cssText = 'position:fixed;width:' + this.radius * 2 + 'px;height:' + this.radius * 2 +
        'px;border-radius:50%;border:2px solid rgba(255,255,255,.45);background:rgba(255,255,255,.10);' +
        'pointer-events:none;display:none;z-index:30;transform:translate(-50%,-50%)';
      const knob = document.createElement('div');
      knob.style.cssText = 'position:absolute;left:50%;top:50%;width:52px;height:52px;margin:-26px 0 0 -26px;' +
        'border-radius:50%;background:rgba(255,255,255,.55);box-shadow:0 0 12px rgba(0,0,0,.4)';
      pad.appendChild(knob);
      document.body.appendChild(pad);
      this.pad = pad; this.knob = knob; this.cx = 0; this.cy = 0;

      const down = (e) => {
        if (e.clientX > global.innerWidth * this.zone) return;
        if (this.pid !== null) return;
        this.pid = e.pointerId; this.active = true;
        this.cx = e.clientX; this.cy = e.clientY;
        pad.style.display = 'block';
        pad.style.left = this.cx + 'px'; pad.style.top = this.cy + 'px';
        knob.style.transform = 'translate(0,0)';
        e.preventDefault();
      };
      const move = (e) => {
        if (e.pointerId !== this.pid) return;
        let dx = e.clientX - this.cx, dy = e.clientY - this.cy;
        const d = Math.hypot(dx, dy) || 1;
        const cl = Math.min(d, this.radius);
        dx = dx / d * cl; dy = dy / d * cl;
        this.x = dx / this.radius; this.y = dy / this.radius;
        knob.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
        e.preventDefault();
      };
      const up = (e) => {
        if (e.pointerId !== this.pid) return;
        this.pid = null; this.active = false; this.x = 0; this.y = 0;
        pad.style.display = 'none';
        knob.style.transform = 'translate(0,0)';
      };
      this.el.addEventListener('pointerdown', down, { passive: false });
      global.addEventListener('pointermove', move, { passive: false });
      global.addEventListener('pointerup', up);
      global.addEventListener('pointercancel', up);
      // 鍵盤
      this.keys = {};
      global.addEventListener('keydown', (e) => { this.keys[e.code] = true; });
      global.addEventListener('keyup', (e) => { this.keys[e.code] = false; });
    }
    // 回傳 {x:-1..1, y:-1..1}（y 正 = 往下）
    value() {
      let x = this.x, y = this.y;
      const k = this.keys;
      if (k.ArrowLeft || k.KeyA) x = -1;
      if (k.ArrowRight || k.KeyD) x = 1;
      if (k.ArrowUp || k.KeyW) y = -1;
      if (k.ArrowDown || k.KeyS) y = 1;
      const d = Math.hypot(x, y);
      if (d > 1) { x /= d; y /= d; }
      return { x: x, y: y, active: Math.hypot(x, y) > 0.12 };
    }
  }

  /* ---------- 鏡頭拖曳（右半螢幕） ---------- */
  class CameraDrag {
    constructor(el, opt) {
      opt = opt || {};
      this.el = el;
      this.dx = 0; this.dy = 0;
      this.pid = null; this.lx = 0; this.ly = 0;
      this.zone = opt.zone == null ? 0.42 : opt.zone;
      this.sens = opt.sens || 0.005;
      el.addEventListener('pointerdown', (e) => {
        if (e.clientX < global.innerWidth * this.zone) return;
        if (this.pid !== null) return;
        this.pid = e.pointerId; this.lx = e.clientX; this.ly = e.clientY;
      });
      global.addEventListener('pointermove', (e) => {
        if (e.pointerId !== this.pid) return;
        this.dx += (e.clientX - this.lx) * this.sens;
        this.dy += (e.clientY - this.ly) * this.sens;
        this.lx = e.clientX; this.ly = e.clientY;
      });
      const up = (e) => { if (e.pointerId === this.pid) this.pid = null; };
      global.addEventListener('pointerup', up);
      global.addEventListener('pointercancel', up);
    }
    consume() { const r = { dx: this.dx, dy: this.dy }; this.dx = 0; this.dy = 0; return r; }
  }

  /* ---------- 場景／渲染器快速建立 ---------- */
  function createScene(opt) {
    opt = opt || {};
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(opt.bg == null ? 0x0b1220 : opt.bg);
    if (opt.fog) scene.fog = new THREE.Fog(opt.fog.color, opt.fog.near, opt.fog.far);
    const camera = new THREE.PerspectiveCamera(opt.fov || 55, 1, 0.1, 2000);
    camera.position.set(opt.camX || 0, opt.camY || 6, opt.camZ || 12);
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    // 手機：解析度上限 1.5（效能），桌機 1.75
    const 上限 = (global.innerWidth < 820 ? 1.5 : 1.75);
    renderer.setPixelRatio(Math.min(global.devicePixelRatio || 1, 上限));
    renderer.shadowMap.enabled = opt.shadow !== false;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    if (renderer.outputEncoding !== undefined) renderer.outputEncoding = THREE.sRGBEncoding;
    const cv = renderer.domElement;
    // 關鍵：canvas 一定要用 CSS 填滿視窗。
    // setSize(w,h,false) 只改 drawing buffer、不改 CSS 尺寸，
    // 手機 DPR 1.75 時 canvas 會排版成 1.75 倍大，玩家看到的只有左上角，
    // 畫面正中央的角色就會跑到右下角。這裡同時鎖死 CSS 尺寸與觸控行為。
    cv.style.cssText = 'display:block;width:100%;height:100%;touch-action:none;' +
      '-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent';
    document.getElementById('app').appendChild(cv);
    function resize() {
      const w = Math.max(1, global.innerWidth), h = Math.max(1, global.innerHeight);
      renderer.setSize(w, h, false);          // 只改 buffer
      cv.style.width = '100%'; cv.style.height = '100%';  // CSS 永遠填滿
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    resize();
    global.addEventListener('resize', resize);
    global.addEventListener('orientationchange', () => setTimeout(resize, 250));
    // 手機網址列收合 / 旋轉時 visualViewport 變動
    if (global.visualViewport) {
      global.visualViewport.addEventListener('resize', resize);
      global.visualViewport.addEventListener('scroll', resize);
    }
    // 禁止雙指縮放頁面與雙擊放大（遊戲內縮放自己處理）
    document.addEventListener('gesturestart', (e) => e.preventDefault());
    let 上次觸碰 = 0;
    document.addEventListener('touchend', (e) => {
      const now = Date.now();
      if (now - 上次觸碰 < 300) e.preventDefault();
      上次觸碰 = now;
    }, { passive: false });
    return { scene: scene, camera: camera, renderer: renderer, resize: resize, canvas: cv };
  }

  function hemiLight(scene, sky, ground, intensity) {
    const h = new THREE.HemisphereLight(sky == null ? 0xbfd8ff : sky, ground == null ? 0x2a2118 : ground, intensity == null ? 0.85 : intensity);
    scene.add(h); return h;
  }
  function sunLight(scene, opt) {
    opt = opt || {};
    const d = new THREE.DirectionalLight(0xfff2d5, opt.intensity == null ? 1.15 : opt.intensity);
    d.position.set(opt.x || 14, opt.y || 22, opt.z || 10);
    d.castShadow = true;
    d.shadow.mapSize.set(opt.map || 1024, opt.map || 1024);
    const s = opt.extent || 30;
    d.shadow.camera.left = -s; d.shadow.camera.right = s;
    d.shadow.camera.top = s; d.shadow.camera.bottom = -s;
    d.shadow.camera.near = 1; d.shadow.camera.far = 120;
    d.shadow.bias = -0.0008;
    scene.add(d);
    return d;
  }

  /* ---------- 每幀工具 ---------- */
  function makeLoop(update) {
    let last = performance.now(), acc = 0, cnt = 0;
    function frame(now) {
      requestAnimationFrame(frame);
      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;
      acc += dt; cnt++;
      if (acc >= 0.5) { __G.fps = Math.round(cnt / acc); acc = 0; cnt = 0; }
      __G.frames++;
      try { update(dt); } catch (err) {
        __G.error = 'update: ' + (err && err.message);
        console.error(err);
        throw err;
      }
    }
    requestAnimationFrame(frame);
  }

  /* ---------- 小型物件池（投射物／特效） ---------- */
  class Pool {
    constructor(factory, reset) { this.f = factory; this.r = reset; this.free = []; this.used = []; }
    get() {
      const o = this.free.pop() || this.f();
      this.used.push(o);
      if (this.r) this.r(o);
      return o;
    }
    put(o) {
      const i = this.used.indexOf(o);
      if (i >= 0) this.used.splice(i, 1);
      this.free.push(o);
    }
  }

  /* ---------- 浮動文字（傷害／金幣） ---------- */
  function makeFloatTextLayer() {
    const layer = document.createElement('div');
    layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:20;overflow:hidden';
    document.body.appendChild(layer);
    const live = [];
    return {
      spawn(text, worldPos, camera, color, size) {
        const el = document.createElement('div');
        el.textContent = text;
        el.style.cssText = 'position:absolute;font:700 ' + (size || 20) + 'px/1 system-ui,sans-serif;' +
          'color:' + (color || '#fff') + ';text-shadow:0 2px 6px #000,0 0 2px #000;white-space:nowrap;' +
          'transform:translate(-50%,-50%);will-change:transform,opacity';
        layer.appendChild(el);
        live.push({ el: el, pos: worldPos.clone(), t: 0, life: 0.9, vy: 1.6 });
      },
      update(dt, camera) {
        for (let i = live.length - 1; i >= 0; i--) {
          const f = live[i];
          f.t += dt; f.pos.y += f.vy * dt; f.vy -= 2.2 * dt;
          if (f.t > f.life) { f.el.remove(); live.splice(i, 1); continue; }
          const p = f.pos.clone().project(camera);
          const x = (p.x * 0.5 + 0.5) * global.innerWidth;
          const y = (-p.y * 0.5 + 0.5) * global.innerHeight;
          f.el.style.left = x + 'px';
          f.el.style.top = y + 'px';
          f.el.style.opacity = String(Math.max(0, 1 - f.t / f.life));
          f.el.style.transform = 'translate(-50%,-50%) scale(' + (1 + f.t * 0.5) + ')';
        }
      }
    };
  }

  /* ---------- 簡單粒子爆散 ---------- */
  function burst(scene, pos, color, count, opt) {
    opt = opt || {};
    const geo = new THREE.BufferGeometry();
    const n = count || 18;
    const arr = new Float32Array(n * 3);
    const vel = [];
    for (let i = 0; i < n; i++) {
      arr[i * 3] = pos.x; arr[i * 3 + 1] = pos.y; arr[i * 3 + 2] = pos.z;
      const a = Math.random() * Math.PI * 2, e = Math.random() * Math.PI - Math.PI / 2;
      const sp = (opt.speed || 4) * (0.4 + Math.random());
      vel.push(new THREE.Vector3(Math.cos(a) * Math.cos(e) * sp, Math.abs(Math.sin(e)) * sp + 1.5, Math.sin(a) * Math.cos(e) * sp));
    }
    geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    const mat = new THREE.PointsMaterial({ color: color == null ? 0xffcc44 : color, size: opt.size || 0.18, transparent: true, opacity: 1, depthWrite: false });
    const pts = new THREE.Points(geo, mat);
    scene.add(pts);
    const t0 = performance.now();
    const life = (opt.life || 0.6) * 1000;
    (function tick() {
      const t = (performance.now() - t0) / life;
      if (t >= 1) { scene.remove(pts); geo.dispose(); mat.dispose(); return; }
      const p = geo.attributes.position.array;
      for (let i = 0; i < n; i++) {
        vel[i].y -= 9 * 0.016;
        p[i * 3] += vel[i].x * 0.016; p[i * 3 + 1] += vel[i].y * 0.016; p[i * 3 + 2] += vel[i].z * 0.016;
      }
      geo.attributes.position.needsUpdate = true;
      mat.opacity = 1 - t;
      requestAnimationFrame(tick);
    })();
  }

  /* ---------- 貼地陰影（省幾何） ---------- */
  let shadowGeo = null, shadowMat = null;
  function blobShadow(size) {
    if (!shadowGeo) {
      shadowGeo = new THREE.CircleGeometry(0.5, 16);
      shadowGeo.rotateX(-Math.PI / 2);
      shadowMat = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.32, depthWrite: false });
    }
    const m = new THREE.Mesh(shadowGeo, shadowMat);
    m.scale.setScalar(size || 1);
    return m;
  }

  global.ENGINE = {
    __G: __G,
    b64buf: b64buf,
    loadGLB: loadGLB,
    loadAll: loadAll,
    normalize: normalize,
    measure: measure,
    cloneModel: cloneModel,
    playClip: playClip,
    Audio: AudioKit,
    Save: Save,
    Joystick: Joystick,
    CameraDrag: CameraDrag,
    createScene: createScene,
    hemiLight: hemiLight,
    sunLight: sunLight,
    makeLoop: makeLoop,
    Pool: Pool,
    FloatText: makeFloatTextLayer,
    burst: burst,
    blobShadow: blobShadow
  };
})(window);
