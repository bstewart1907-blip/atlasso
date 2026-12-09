// Atlasso (rope the world): name or find countries on the satellite globe.
(() => {
  // Don't run inside someone else's page (stops other sites framing the game with their own ads)
  if (window.top !== window.self) {
    try { window.top.location.href = window.self.location.href; } catch { /* blocked: show a link instead */ }
    document.body.innerHTML = '';
    const a = document.createElement('a');
    a.href = window.self.location.href; a.target = '_top'; a.textContent = 'Play Atlasso on its own page';
    a.style.cssText = 'color:#22e6ff;font:16px sans-serif;display:block;margin:40px;text-align:center';
    document.body.appendChild(a);
    return;
  }
  const AUTO_DELAY = 2500;          // ms before auto-move goes to the next country
  const ROUND_LENGTH = 10;
  const START_LIVES = 3;
  const CYAN = '#22e6ff';

  const $ = (id) => document.getElementById(id);
  const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const store = {
    get(k, d) { try { const v = localStorage.getItem('gg.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('gg.' + k, JSON.stringify(v)); } catch {} },
  };

  // ---------- Play counter ----------
  // Sends an anonymous "+1" to Boone's own Google Sheet (see tools/stats-counter.gs):
  // visits, new players, games started and finished. No names, cookies or IDs.
  // Off on this computer, so testing doesn't count.
  const STATS_URL = 'https://script.google.com/macros/s/AKfycbxU9RgRSvok0-aYCdbM1hL2ZdxFM8zZdfb7nJmGcmundIhra6A4JKasc-ndBQPVw9ZF/exec';
  function count(event) {
    if (!STATS_URL || LOCAL) return;
    try {
      fetch(STATS_URL, { method: 'POST', mode: 'no-cors', keepalive: true, body: JSON.stringify({ event }) }).catch(() => {});
    } catch { /* never let counting break the game */ }
  }
  count('visit');
  if (STATS_URL && !LOCAL && !store.get('counted', false)) { store.set('counted', true); count('new_player'); }

  // ---------- State ----------
  let META = {};            // code -> {lat,lng,span,area,region,subregion,neighbors,parts,iso2}
  let FEATURES = [];        // all map shapes
  let partToCode = {};      // map shape code -> playable country code
  let codes = [];           // playable country codes

  const game = {
    mode: null, difficulty: store.get('difficulty', 'medium'),
    style: store.get('style', 'name'),   // 'name': pick the name, 'find': click it on the globe
    target: null, choices: [], answered: false, picked: null,
    score: 0, asked: 0, lives: START_LIVES, streak: 0,
  };
  let peekAt = -1;   // results: which answered country is on the globe (-1 = none)
  let autoTimer = null, autoStart = 0, autoPaused = false, flying = false;
  let tileEngine = null;      // the globe's photo-tile engine, once it exists
  let lightTiles = false;     // true during the fast part of a flight

  // ---------- Photo streaming budget (like a game engine) ----------
  // New map photos are decoded in the background, then handed to the globe a
  // few milliseconds' worth per frame, so a burst of new photos can't freeze a frame.
  // Newest first: those are for where the camera is now, not where it passed.
  const photoQueue = [];
  (function streamPhotos() {
    const end = performance.now() + (flying ? 3 : 8);
    let n = 0;
    while (photoQueue.length && (n++ < 1 || performance.now() < end)) photoQueue.pop()();
    // Tiles left over from the per-frame build budget: keep building while the camera is still
    if (tileEngine && tileEngine.tileBuildPending) tileEngine.updatePov(globe.camera());
    requestAnimationFrame(streamPhotos);
  })();
  const wrappedLoad = new WeakMap(), wrappedError = new WeakMap();
  const imgAdd = HTMLImageElement.prototype.addEventListener;
  const imgRemove = HTMLImageElement.prototype.removeEventListener;
  HTMLImageElement.prototype.addEventListener = function (type, fn, opts) {
    const img = this;
    // The photo server now and then drops a photo. Without this, that patch of map
    // stays blurry for good. Try again a few times (a fresh address each time, so
    // the browser doesn't reuse the failed answer); give up only after that.
    if (type === 'error' && typeof fn === 'function') {
      const wrappedErr = function (ev) {
        const src = String(img.src);
        if (!src.includes('arcgisonline')) return fn.call(img, ev);
        const tries = (img.ggRetries = (img.ggRetries || 0) + 1);
        if (tries > 4) return fn.call(img, ev);
        setTimeout(() => { img.src = src.split('?')[0] + '?r=' + tries; }, 400 * 2 ** tries);
      };
      wrappedError.set(fn, wrappedErr);
      return imgAdd.call(this, type, wrappedErr, opts);
    }
    if (type !== 'load' || typeof fn !== 'function') return imgAdd.call(this, type, fn, opts);
    const wrapped = function (ev) {
      if (!String(img.src).includes('arcgisonline')) return fn.call(img, ev);
      const go = () => photoQueue.push(() => fn.call(img, ev));
      img.decode ? img.decode().then(go, go) : go();
    };
    wrappedLoad.set(fn, wrapped);
    return imgAdd.call(this, type, wrapped, opts);
  };
  HTMLImageElement.prototype.removeEventListener = function (type, fn, opts) {
    return imgRemove.call(this, type, (type === 'load' ? wrappedLoad.get(fn) : type === 'error' ? wrappedError.get(fn) : null) || fn, opts);
  };

  // ---------- Globe ----------
  // Sharp satellite photos that load more detail as you zoom (needs internet).
  // Falls back to the built-in NASA image when offline.
  const TILE_URL = (x, y, l) =>
    `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${l}/${y}/${x}`;
  const MAX_TILE_LEVEL = 16;
  // Draw at the screen's real resolution (capped at 2x so weaker laptops stay smooth)
  const pixelRatio = () => Math.min(2, window.devicePixelRatio || 1);
  // How much photo detail to load: enough that every screen pixel gets at least one
  // photo pixel (like Google Maps), measured for this window's size and sharpness.
  // globe.gl's own default is a fixed 8, which stretches the photos on big screens.
  const tileSharpness = () => 0.0259 * window.innerHeight * pixelRatio();
  // Photo detail while flying, compared with when still. 1 = just as sharp.
  // (Smooth because tiles are built a few per frame, nearest first; see TILE_BUILD_BUDGET.)
  const FLIGHT_DETAIL = 1;
  // Most new photo tiles the globe may build in one frame (the rest follow next frames)
  const TILE_BUILD_BUDGET = 12;
  const SHARPEN = 0.4;   // gentle sharpening of the photos, like map apps do
  let tilesOnline = false;
  // Borders are lifted just ~130 m. Exactly 0 would make them flicker as they
  // fight the photo for which is drawn on top.
  const BORDER_ALT = 0.00002;

  const globe = new Globe($('globe'), {
    animateIn: false,
    // Fixes lines flickering / fighting with the ground
    rendererConfig: { antialias: true, logarithmicDepthBuffer: true },
  })
    .globeImageUrl('assets/img/earth-blue-marble.jpg')
    .bumpImageUrl('assets/img/earth-topology.png')
    .backgroundImageUrl('assets/img/night-sky.png')
    .showAtmosphere(true)
    .atmosphereColor('#5fb8ff')
    .atmosphereAltitude(0.16)
    // Only the quiz country (and a wrong pick) are drawn as filled shapes
    .polygonsTransitionDuration(0)
    .polygonSideColor(() => 'rgba(0,0,0,0)')
    .polygonAltitude(BORDER_ALT * 4)
    .polygonCapCurvatureResolution(1)
    // Smoother ground (finer panels) so borders can sit right on it
    .globeCurvatureResolution(1);

  // Open the page with ?debug to inspect the globe from the browser console
  if (LOCAL && location.search.includes('debug')) window.__gg = { globe };

  const controls = globe.controls();
  controls.enableDamping = true;
  controls.dampingFactor = 0.1;
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.35;
  controls.minDistance = 100.4;
  globe.pointOfView({ lat: 20, lng: 10, altitude: 2.6 });

  // Use the sharp online tiles if we can reach them.
  // firstTiles finishes once the whole-globe photos are ready (or we give up / are offline).
  let firstTilesDone;
  const firstTiles = new Promise((r) => { firstTilesDone = r; setTimeout(r, 6000); });
  const loadImg = (src) => new Promise((r) => {
    const img = new Image(); img.crossOrigin = 'anonymous';
    img.onload = img.onerror = () => r(img); img.src = src;
  });
  (async () => {
    try {
      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), 5000);
      const r = await fetch(TILE_URL(0, 0, 1), { signal: ctl.signal, mode: 'cors' });
      if (!r.ok) throw new Error('tile ' + r.status);
      globe.globeTileEngineUrl(TILE_URL).globeTileEngineMaxLevel(MAX_TILE_LEVEL);
      tilesOnline = true;
      warmUpTileGrids();
      $('credit').classList.remove('hidden');
      // Whole globe at the menu's zoom level: 4 + 16 tiles
      const first = [];
      for (const z of [1, 2]) for (let x = 0; x < 2 ** z; x++) for (let y = 0; y < 2 ** z; y++) first.push(loadImg(TILE_URL(x, y, z)));
      Promise.all(first).then(firstTilesDone);
      if (codes.length) preloadFor(peekTarget());
    } catch (e) {
      console.warn('Offline: using built-in satellite image', e);
      firstTilesDone();
    }
  })();

  // The globe library builds a big list of every photo tile the first time it
  // reaches each zoom level (16,384 tiles at level 7), which caused a stutter
  // mid-flight. Do that work now, behind the loading screen, like a game warming
  // up its levels. Photo downloads are switched off while doing it.
  function warmUpTileGrids(tries = 0) {
    let engine = null;
    globe.scene().traverse((o) => { if (!engine && Array.isArray(o.thresholds) && 'tileUrl' in o) engine = o; });
    // The globe creates its photo engine a moment after it's switched on: wait for it
    if (!engine) { if (tries < 300) requestAnimationFrame(() => warmUpTileGrids(tries + 1)); return; }
    tileEngine = engine;
    engine.tileBuildBudget = TILE_BUILD_BUDGET;   // needs the patched globe.gl.min.js
    setTileDetail();
    // Build each photo tile from about 6x6 panels, whatever its size. The globe's
    // "1 panel per degree" made big tiles 10x heavier than needed and froze
    // frames when hundreds were built at once mid-flight.
    const levelProp = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(engine), 'level');
    if (levelProp && levelProp.set) {
      Object.defineProperty(engine, 'level', {
        configurable: true,
        get() { return levelProp.get.call(this); },
        set(l) {
          this.curvatureResolution = Math.max(0.35, Math.min(5, 360 / 2 ** l / 6));
          levelProp.set.call(this, l);
        },
      });
    }
    // Every photo tile: crisp at an angle (anisotropic filtering) and gently sharpened
    const maxAniso = globe.renderer().capabilities.getMaxAnisotropy();
    const add = engine.add;
    engine.add = function (obj) {
      const m = obj && obj.material;
      if (m && m.map) {
        m.map.anisotropy = maxAniso;
        sharpenPhoto(m);
        // Send the photo to the graphics card now (tiles arrive a couple per frame).
        // Otherwise hundreds get sent at once when a swing brings them into view.
        globe.renderer().initTexture(m.map);
        // Zooming out throws away hundreds of sharp tiles at once. Free their
        // memory a few per frame instead of all in one frame.
        for (const res of [m.map, m, obj.geometry]) {
          const free = res.dispose.bind(res);
          res.dispose = () => disposeQueue.push(free);
        }
      }
      return add.apply(this, arguments);
    };
    const url = engine.tileUrl, start = engine.level;
    try {
      engine.tileUrl = null;
      for (let l = 1; l <= 7; l++) engine.level = l;
      engine.level = start || 1;
    } finally {
      engine.tileUrl = url;
    }
  }

  const disposeQueue = [];
  (function freeSome() {
    for (let i = 0; i < 30 && disposeQueue.length; i++) disposeQueue.shift()();
    requestAnimationFrame(freeSome);
  })();

  function setTileDetail() {
    if (!tileEngine) return;
    const k = tileSharpness() * (lightTiles ? FLIGHT_DETAIL : 1);
    tileEngine.thresholds = tileEngine.thresholds.map((t, i) => k / 2 ** i);
  }
  // Unsharp mask on the photo, one screen pixel wide: the photo minus a blurred
  // copy of itself, added back. Same trick as photo editors' "Sharpen".
  function sharpenPhoto(m) {
    if (m.userData.sharpened) return;
    m.userData.sharpened = true;
    m.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>', `#ifdef USE_MAP
  vec2 px = fwidth(vMapUv);
  vec4 c0 = texture2D(map, vMapUv);
  vec4 nb = texture2D(map, vMapUv + vec2(px.x, 0.0)) + texture2D(map, vMapUv - vec2(px.x, 0.0))
          + texture2D(map, vMapUv + vec2(0.0, px.y)) + texture2D(map, vMapUv - vec2(0.0, px.y));
  diffuseColor *= clamp(c0 + ${SHARPEN.toFixed(2)} * (4.0 * c0 - nb), 0.0, 1.0);
#endif`);
    };
    m.customProgramCacheKey = () => 'sharp-photo';
    m.needsUpdate = true;
  }

  function fitSize() {
    globe.renderer().setPixelRatio(pixelRatio());
    globe.width(window.innerWidth).height(window.innerHeight);
    setTileDetail();
    setTimeout(updateNudges);   // after the page's code has fully loaded
  }
  window.addEventListener('resize', fitSize);
  fitSize();

  // ---------- Country highlights, built ahead of time ----------
  // Building a highlight shape is slow for big detailed countries (Russia took
  // ~240 ms, a visible freeze). So shapes are built early, while hidden, and
  // later only their color changes, which is instant. Like a game preloading
  // the next level's assets.
  const polyObjs = new Map();          // country code -> its shape objects (kept, reused)
  let builtCodes = [];                 // countries whose shapes are on the globe (mostly hidden)
  function shapesFor(code) {
    if (!polyObjs.has(code)) {
      const list = [];
      for (const part of META[code].parts) {
        const f = FEATURES.find((x) => x.properties.ADM0_A3 === part);
        if (f) list.push({ type: 'Feature', geometry: f.geometry, properties: { code } });
      }
      polyObjs.set(code, list);
    }
    return polyObjs.get(code);
  }
  // (In Find it, the country stays hidden until you've clicked, of course)
  const kindOf = (code) => code === game.target ? (game.style === 'find' && !game.answered && game.mode ? 'hidden' : 'target')
    : (game.answered && code === game.picked) ? 'picked' : 'hidden';
  const CAP = { target: 'rgba(34,230,255,0.2)', picked: 'rgba(248,113,113,0.2)', hidden: 'rgba(0,0,0,0)' };
  const STROKE = { target: CYAN, picked: '#f87171', hidden: 'rgba(0,0,0,0)' };
  // Make sure these countries' shapes exist (building any missing ones)
  function buildShapes(codes) {
    const keep = [...new Set(codes.filter(Boolean))];
    if (keep.length === builtCodes.length && keep.every((c, i) => c === builtCodes[i])) return;
    builtCodes = keep;
    globe.polygonsData(keep.flatMap(shapesFor));
  }
  // Recolor only (cheap): show the quiz country cyan and a wrong pick red
  function paintPolygons() {
    const want = [game.target, game.answered && game.picked !== game.target ? game.picked : null];
    const missing = want.filter((c) => c && !builtCodes.includes(c));
    if (missing.length) buildShapes([...builtCodes, ...missing]);
    globe
      .polygonCapColor((f) => CAP[kindOf(f.properties.code)])
      .polygonStrokeColor((f) => STROKE[kindOf(f.properties.code)]);
  }
  // Hidden shapes still block what's behind them (invisible but "solid"), which
  // would hide white borders. So switch hidden ones fully off each frame; they
  // stay built, ready to switch back on instantly.
  let polyLayer = null;
  (function syncShapes() {
    requestAnimationFrame(syncShapes);
    if (!builtCodes.length) return;
    if (!polyLayer || !polyLayer.parent) {
      polyLayer = null;
      globe.scene().traverse((o) => { if (!polyLayer && o.__globeObjType === 'polygon') polyLayer = o.parent; });
      if (!polyLayer) return;
    }
    for (const o of polyLayer.children) {
      const d = o.__data && o.__data.data;
      if (d && d.properties) o.visible = kindOf(d.properties.code) !== 'hidden';
      o.traverse((k) => {
        if (!k.material || k.userData.ggCopy) return;
        // (the globe resets "see-through" whenever it recolors a shape, so set it every frame)
        [].concat(k.material).forEach((m) => { overGround(m); m.transparent = true; });
        k.renderOrder = 3;   // on top of the white borders, so the cyan outline shows
        if (k.type === 'LineSegments') thickenOutline(k);
      });
    }
  })();
  // The highlight is a flat sheet just above the ground. Its big flat triangles dip
  // under the curved ground in the middle, which hid patches of it (e.g. Austria).
  // So draw it on top of the ground, but skip any part that's around the back of
  // the globe (past the horizon), so it never shows through the Earth.
  // Web lines are 1 pixel wide. Up close the borders are bolder than that, so the
  // outline gets copies nudged a pixel over (like the borders) to match them.
  // The copies follow the outline's color, which changes when it's repainted.
  function thickenOutline(line) {
    let copies = line.userData.ggCopies;
    if (!copies) {
      copies = line.userData.ggCopies = [[1, 0], [0, 1], [1, 1]].map((px) => {
        const m = line.material.clone();
        m.userData = {};
        overGround(m, px);
        const c = new line.constructor(line.geometry, m);
        c.userData.ggCopy = true;
        c.renderOrder = 3;
        c.frustumCulled = false;
        line.add(c);
        return c;
      });
      updateNudges();
    }
    for (const c of copies) {
      c.material.color.copy(line.material.color);
      c.material.opacity = line.material.opacity * borderZoomOr1();
    }
  }
  const borderZoomOr1 = () => (borderZoom < 0 ? 1 : borderZoom);
  const R2 = (() => { const p = globe.getCoords(0, 0, 0); return p.x * p.x + p.y * p.y + p.z * p.z; })();
  function overGround(m, nudge) {
    if (m.userData.overGround) return;
    m.userData.overGround = true;
    // nudge: shift by this many screen pixels (for thicker lines, see thickenOutline)
    const off = nudge && { value: { x: 0, y: 0 } };
    if (off) nudged.push({ off, px: nudge[0], py: nudge[1] });
    m.depthTest = false;
    // Solid things are drawn before see-through ones no matter what, so mark the
    // outline see-through too; otherwise the white borders get drawn over it.
    m.transparent = true;
    m.onBeforeCompile = (sh) => {
      if (off) sh.uniforms.uNudge = off;
      sh.vertexShader = 'uniform vec2 uNudge;\nvarying vec3 vGgWorld;\n' + sh.vertexShader.replace('#include <project_vertex>',
        '#include <project_vertex>\n  vGgWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;' +
        (off ? '\n  gl_Position.xy += uNudge * gl_Position.w;' : ''));
      sh.fragmentShader = 'varying vec3 vGgWorld;\n' + sh.fragmentShader.replace('void main() {',
        `void main() {\n  if (dot(vGgWorld, cameraPosition) < ${R2.toFixed(1)}) discard;`);
    };
    m.customProgramCacheKey = () => (off ? 'gg-over-ground-nudge' : 'gg-over-ground');
    m.needsUpdate = true;
  }
  // While you think: quietly build the wrong answers' outlines and the next
  // country's highlight, one at a time so no single frame gets heavy.
  let prebuildTimer = null;
  let lastTouch = 0;   // last time the player dragged or zoomed the globe
  for (const ev of ['pointerdown', 'pointermove', 'wheel']) {
    document.getElementById('globe').addEventListener(ev, (e) => {
      if (ev !== 'pointermove' || e.buttons) lastTouch = performance.now();
    }, { passive: true });
  }
  function prebuildAhead(codes) {
    clearTimeout(prebuildTimer);
    const queue = codes.filter((c) => c && !builtCodes.includes(c));
    const stepBuild = () => {
      if (!queue.length) return;
      // Building one shape can take a big country ~150 ms. On a still screen
      // nobody sees that, so wait until the globe isn't moving or being dragged.
      if (flying || performance.now() - lastTouch < 1200) { prebuildTimer = setTimeout(stepBuild, 300); return; }
      buildShapes([...builtCodes, queue.shift()]);
      prebuildTimer = setTimeout(stepBuild, 350);
    };
    prebuildTimer = setTimeout(stepBuild, 350);
  }

  // Which country is at this spot? (simple point-in-polygon test)
  function inRing(lng, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function countryAt(lat, lng) {
    for (const f of FEATURES) {
      const b = f.bbox;
      if (lng < b[0] || lng > b[2] || lat < b[1] || lat > b[3]) continue;
      const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
      for (const poly of polys) {
        if (inRing(lng, lat, poly[0]) && !poly.slice(1).some((h) => inRing(lng, lat, h))) return f;
      }
    }
    return null;
  }

  // Where on the globe is this screen point? Plain sphere math (much cheaper
  // than testing the detailed globe mesh triangle by triangle).
  function screenToLatLng(x, y) {
    const cam = globe.camera();
    const V3 = cam.position.constructor;
    const rect = globe.renderer().domElement.getBoundingClientRect();
    const p = new V3(((x - rect.left) / rect.width) * 2 - 1, -((y - rect.top) / rect.height) * 2 + 1, 0.5).unproject(cam);
    const o = cam.position, d = p.sub(o).normalize();
    const R = globe.getGlobeRadius();
    const b = o.dot(d), c = o.dot(o) - R * R, disc = b * b - c;
    if (disc < 0) return null;
    const t = -b - Math.sqrt(disc);
    const hit = o.clone().add(d.multiplyScalar(t));
    return globe.toGeoCoords({ x: hit.x, y: hit.y, z: hit.z });
  }

  // ---------- Borders, batched ----------
  // Like a game engine, draw all ~1,500 border lines as ONE object (one draw call)
  // instead of one object per line.
  // Shift a line by a few screen pixels (in the graphics card, so it's free)
  const nudged = [];
  function nudgeLine(mat, [px, py]) {
    const off = { value: { x: 0, y: 0 } };
    nudged.push({ off, px, py });
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uNudge = off;
      sh.vertexShader = 'uniform vec2 uNudge;\n' + sh.vertexShader.replace('#include <project_vertex>',
        '#include <project_vertex>\n  gl_Position.xy += uNudge * gl_Position.w;');
    };
    mat.customProgramCacheKey = () => 'gg-nudge';
    updateNudges();
  }
  function updateNudges() {
    const c = globe.renderer().domElement;
    for (const n of nudged) n.off.value = { x: (2 * n.px) / c.width, y: (2 * n.py) / c.height };
  }

  // Look up how bright the land is under each border point, using the built-in
  // world photo, and set the line shades from it (see buildBorders).
  function shadeBordersByLand(lls, coreColor, edgeColor) {
    const img = new Image();
    img.onload = () => {
      const W = 1024, H = 512;
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(img, 0, 0, W, H);
      const px = cx.getImageData(0, 0, W, H).data;
      const core = coreColor.array, edge = edgeColor.array;
      for (let i = 0; i < lls.length / 2; i++) {
        const x0 = Math.floor(((lls[2 * i] + 180) / 360) * W);
        const y0 = Math.floor(((90 - lls[2 * i + 1]) / 180) * H);
        // Average a small patch, so one bright speck can't flip a border dark
        let lum = 0, cnt = 0;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const x = Math.min(W - 1, Math.max(0, x0 + dx));
            const y = Math.min(H - 1, Math.max(0, y0 + dy));
            const k = (y * W + x) * 4;
            lum += (0.299 * px[k] + 0.587 * px[k + 1] + 0.114 * px[k + 2]) / 255;
            cnt++;
          }
        }
        lum /= cnt;
        // Dark lines only over really bright ground (desert, snow, ice: 0.5+).
        // Green and brown grassland (Russia, Kazakhstan steppe: 0.25-0.4) stays white.
        const t = Math.min(1, Math.max(0, (lum - 0.45) / 0.1));
        const s = t * t * (3 - 2 * t);
        const c = 1 - s * 0.95;          // core: white -> near-black
        const e = s;                     // edge: black -> white
        core[3 * i] = core[3 * i + 1] = core[3 * i + 2] = c;
        edge[3 * i] = edge[3 * i + 1] = edge[3 * i + 2] = e;
      }
      coreColor.needsUpdate = true;
      edgeColor.needsUpdate = true;
    };
    img.src = 'assets/img/earth-blue-marble.jpg';
  }

  function buildBorders(rings) {
    // Borrow the three.js classes globe.gl already uses (its built-in, hidden grid lines)
    const tryBuild = (triesLeft) => {
      let sample = null;
      globe.scene().traverse((o) => {
        if (!sample && o.type === 'LineSegments' && o.material.type === 'LineBasicMaterial') sample = o;
      });
      if (!sample) { if (triesLeft) requestAnimationFrame(() => tryBuild(triesLeft - 1)); return; }
      const Line = sample.constructor;
      // Walk up to the plain base geometry class (the one that defines setAttribute)
      let Geometry = sample.geometry.constructor;
      while (!Object.prototype.hasOwnProperty.call(Geometry.prototype, 'setAttribute')) {
        Geometry = Object.getPrototypeOf(Geometry.prototype).constructor;
      }
      const Attr = sample.geometry.attributes.position.constructor;
      const Material = sample.material.constructor;
      const pts = [], lls = [];
      const push = (lng, lat) => { const c = globe.getCoords(lat, lng, BORDER_ALT); pts.push(c.x, c.y, c.z); lls.push(lng, lat); };
      for (const ring of rings) {
        for (let i = 0; i < ring.length - 1; i++) {
          const [x1, y1] = ring[i], [x2, y2] = ring[i + 1];
          if (Math.abs(x2 - x1) > 180) continue;            // date-line wrap, skip
          // Split long straight edges so they follow the globe's curve
          const n = Math.max(1, Math.ceil(Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1)) / 0.5));
          for (let k = 0; k < n; k++) {
            push(x1 + ((x2 - x1) * k) / n, y1 + ((y2 - y1) * k) / n);
            push(x1 + ((x2 - x1) * (k + 1)) / n, y1 + ((y2 - y1) * (k + 1)) / n);
          }
        }
      }
      // Map-style "cased" lines: a core line with a soft edge of the opposite shade.
      // Each bit of border picks its shade from how bright the land under it is:
      // white over dark forest and sea, dark over bright desert and snow (and the
      // edge the other way round), so it always stands out.
      // Web lines are only 1 pixel wide, so each is drawn a few times, nudged by a
      // pixel or so in different directions, to make them thicker.
      const position = new Attr(new Float32Array(pts), 3);
      const n = pts.length / 3;
      const coreColor = new Attr(new Float32Array(n * 3).fill(1), 3);
      const edgeColor = new Attr(new Float32Array(n * 3), 3);
      const coreGeom = new Geometry(), edgeGeom = new Geometry();
      coreGeom.setAttribute('position', position); coreGeom.setAttribute('color', coreColor);
      edgeGeom.setAttribute('position', position); edgeGeom.setAttribute('color', edgeColor);
      shadeBordersByLand(lls, coreColor, edgeColor);
      const layers = [
        // far: opacity when zoomed out (just a thin line), near: when zoomed in (bold)
        ...[[-1.4, 0], [1.4, 0], [0, -1.4], [0, 1.4]].map((o) => ({ geom: edgeGeom, far: 0, near: 0.4, o, order: 1 })),
        { geom: coreGeom, far: 0.6, near: 0.95, o: [0, 0], order: 2 },
        ...[[0.8, 0], [0, 0.8], [0.8, 0.8]].map((o) => ({ geom: coreGeom, far: 0, near: 0.95, o, order: 2 })),
      ];
      for (const l of layers) {
        const mat = new Material({ color: 0xffffff, vertexColors: true, transparent: true, opacity: l.far, depthWrite: false });
        borderLayers.push({ mat, far: l.far, near: l.near });
        nudgeLine(mat, l.o);
        const line = new Line(l.geom, mat);   // a LineSegments: each pair of points is one short line
        line.renderOrder = l.order;
        line.frustumCulled = false;
        globe.scene().add(line);
        borderLayers[borderLayers.length - 1].line = line;
      }
    };
    tryBuild(120);
  }

  // ---------- Pole caps ----------
  // The satellite photos (like all web maps) stop at about 85° north and south.
  // Past that the globe stretched the last row of pixels into a pinwheel smear.
  // So each pole gets a cap painted with the NASA world photo (which does cover
  // the poles), fading out at its edge so it blends into the satellite photos.
  const CAP_FROM = 82, FADE_TO = 84.6;   // cap starts at 82°, fully solid from 84.6°
  function buildPoleCaps(tries = 0) {
    const gmat = globe.globeMaterial();
    let gmesh = null;
    globe.scene().traverse((o) => { if (!gmesh && o.material === gmat) gmesh = o; });
    if (!gmesh || !gmat.map || !gmat.map.image) {
      if (tries < 600) requestAnimationFrame(() => buildPoleCaps(tries + 1));
      return;
    }
    let Geometry = gmesh.geometry.constructor;
    while (!Object.prototype.hasOwnProperty.call(Geometry.prototype, 'setAttribute')) {
      Geometry = Object.getPrototypeOf(Geometry.prototype).constructor;
    }
    const Attr = gmesh.geometry.attributes.position.constructor;
    for (const sign of [1, -1]) {
      const pos = [], uv = [], nrm = [], fade = [], pole = [], idx = [];
      const rows = 24, cols = 180;
      for (let i = 0; i <= rows; i++) {
        const lat = sign * (CAP_FROM + ((90 - CAP_FROM) * i) / rows);
        for (let j = 0; j <= cols; j++) {
          const lng = -180 + (360 * j) / cols;
          const c = globe.getCoords(lat, lng, BORDER_ALT * 1.5);
          const len = Math.hypot(c.x, c.y, c.z);
          pos.push(c.x, c.y, c.z);
          nrm.push(c.x / len, c.y / len, c.z / len);
          uv.push((lng + 180) / 360, (lat + 90) / 180);
          const t = Math.min(1, Math.max(0, (Math.abs(lat) - CAP_FROM) / (FADE_TO - CAP_FROM)));
          fade.push(t * t * (3 - 2 * t));
          // Right at the pole one screen pixel covers every longitude, so the
          // graphics card falls back to a blurry whole-Earth average (a bright
          // dot). Ease the last few degrees into one flat, matched color instead.
          const p = Math.min(1, Math.max(0, (Math.abs(lat) - 86.5) / 2.5));
          pole.push(p * p * (3 - 2 * p));
        }
      }
      for (let i = 0; i < rows; i++) {
        for (let j = 0; j < cols; j++) {
          const a = i * (cols + 1) + j, b = a + cols + 1;
          // wind the triangles to face outward at both poles
          if (sign > 0) idx.push(a, a + 1, b, b, a + 1, b + 1);
          else idx.push(a, b, a + 1, b, b + 1, a + 1);
        }
      }
      const geom = new Geometry();
      geom.setAttribute('position', new Attr(new Float32Array(pos), 3));
      geom.setAttribute('normal', new Attr(new Float32Array(nrm), 3));
      geom.setAttribute('uv', new Attr(new Float32Array(uv), 2));
      geom.setAttribute('ggFade', new Attr(new Float32Array(fade), 1));
      geom.setAttribute('ggPole', new Attr(new Float32Array(pole), 1));
      geom.setIndex(idx);
      // A fresh material with the same photo (copying the globe's own one crashes)
      const mat = new gmat.constructor({
        map: gmat.map, bumpMap: gmat.bumpMap, bumpScale: gmat.bumpScale,
        shininess: gmat.shininess, transparent: true, depthWrite: false,
      });
      mat.userData.poleColor = { value: new mat.color.constructor(0, 0, 0) };
      mat.onBeforeCompile = (sh) => {
        sh.uniforms.ggPoleColor = mat.userData.poleColor;
        sh.vertexShader = 'attribute float ggFade;\nattribute float ggPole;\nvarying float vGgFade;\nvarying float vGgPole;\n' +
          sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n  vGgFade = ggFade;\n  vGgPole = ggPole;');
        sh.fragmentShader = 'uniform vec3 ggPoleColor;\nvarying float vGgFade;\nvarying float vGgPole;\n' +
          sh.fragmentShader.replace('#include <map_fragment>',
            '#include <map_fragment>\n  diffuseColor.rgb = mix(diffuseColor.rgb, ggPoleColor, vGgPole);\n  diffuseColor.a *= vGgFade;');
      };
      mat.customProgramCacheKey = () => 'gg-pole-cap';
      matchCapColor(sign, mat);
      const cap = new gmesh.constructor(geom, mat);
      cap.renderOrder = 0.5;   // over the photos, under the borders and highlights
      globe.scene().add(cap);
    }
  }
  buildPoleCaps();
  // NASA's photo paints the polar sea much darker than the satellite photos.
  // Measure both photos' average color in a ring just outside the gap (83°-84.5°)
  // and tint the cap so the two match.
  async function matchCapColor(sign, mat) {
    try {
      const avg = (img, sx, sy, sw, sh) => {
        const cv = document.createElement('canvas'); cv.width = 256; cv.height = 8;
        const cx = cv.getContext('2d', { willReadFrequently: true });
        cx.drawImage(img, sx, sy, sw, sh, 0, 0, 256, 8);
        // Average only the brighter half of the pixels, so dark rocks and
        // mountains in one photo's ring don't throw the match off
        const d = cx.getImageData(0, 0, 256, 8).data, px = [];
        for (let i = 0; i < d.length; i += 4) px.push([d[i], d[i + 1], d[i + 2]]);
        px.sort((p, q) => (p[0] + p[1] + p[2]) - (q[0] + q[1] + q[2]));
        const top = px.slice(px.length >> 1), sum = [0, 0, 0];
        for (const p of top) for (let k = 0; k < 3; k++) sum[k] += p[k];
        return sum.map((v) => v / top.length / 255);
      };
      const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      // The flat color right on the pole: NASA's average just around it (86°-88°)
      const img = mat.map.image, H = img.height;
      const q0 = ((90 - 88 * sign) / 180) * H, q1 = ((90 - 86 * sign) / 180) * H;
      const poleAvg = avg(img, 0, Math.min(q0, q1), img.width, Math.max(1, Math.abs(q1 - q0))).map(lin);
      const setPole = () => mat.userData.poleColor.value.setRGB(
        poleAvg[0] * mat.color.r, poleAvg[1] * mat.color.g, poleAvg[2] * mat.color.b);
      setPole();
      // Satellite photos: the 4 top (or bottom) tiles at zoom 2 cover the whole ring
      const mercY = (lat) => (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2 * 1024;
      const y0 = mercY(84.5 * sign), y1 = mercY(83 * sign);
      const ty = Math.floor(Math.min(y0, y1) / 256);
      const tiles = await Promise.all([0, 1, 2, 3].map((x) => loadImg(TILE_URL(x, ty, 2))));
      const sat = [0, 0, 0];
      for (const t of tiles) {
        const a = avg(t, 0, Math.min(y0, y1) - ty * 256, 256, Math.abs(y1 - y0));
        for (let k = 0; k < 3; k++) sat[k] += a[k] / 4;
      }
      // NASA photo: plain lat/long rows
      const r0 = ((90 - 84.5 * sign) / 180) * H, r1 = ((90 - 83 * sign) / 180) * H;
      const nasa = avg(img, 0, Math.min(r0, r1), img.width, Math.abs(r1 - r0));
      const gain = sat.map((v, k) => Math.min(8, Math.max(0.3, lin(v) / Math.max(0.002, lin(nasa[k])))));
      // Antarctica's ice in the satellite photos is a touch greyer and bluer than
      // the ring measurement suggests (tuned by eye)
      const tweak = sign < 0 ? [0.9, 0.93, 0.98] : [1, 1, 1];
      mat.color.setRGB(gain[0] * tweak[0], gain[1] * tweak[1], gain[2] * tweak[2]);
      setPole();
    } catch (e) { /* offline or blocked: keep the plain photo */ }
  }

  // Borders are thin from far away and get bolder as you zoom in
  const borderLayers = [];
  let borderZoom = -1;
  (function fadeBorders() {
    if (borderLayers.length) {
      const alt = globe.pointOfView().altitude;
      const z = Math.min(1, Math.max(0, (1.0 - alt) / 0.6));   // 0 at altitude 1+, 1 at 0.4 and closer
      if (Math.abs(z - borderZoom) > 0.01) {
        borderZoom = z;
        for (const b of borderLayers) {
          b.mat.opacity = b.far + (b.near - b.far) * z;
          if (b.line) b.line.visible = b.mat.opacity > 0.01;
        }
      }
    }
    requestAnimationFrame(fadeBorders);
  })();

  // Country names on hover, only after you've answered (so no cheating)
  const hoverEl = $('hover-name');
  let hoverPending = false;
  window.addEventListener('pointermove', (e) => {
    hoverEl.style.left = e.clientX + 'px';
    hoverEl.style.top = e.clientY + 'px';
    if (hoverPending) return;
    hoverPending = true;
    requestAnimationFrame(() => {
      hoverPending = false;
      const canShow = FEATURES.length && (game.answered || !game.mode) &&
        e.target.tagName === 'CANVAS' && e.buttons === 0;   // not while dragging
      const at = canShow && screenToLatLng(e.clientX, e.clientY);
      const f = at && countryAt(at.lat, at.lng);
      if (!f) { hoverEl.classList.add('hidden'); return; }
      const code = partToCode[f.properties.ADM0_A3];
      hoverEl.textContent = code ? window.FACTS[code][0] : f.properties.ADMIN;
      hoverEl.classList.remove('hidden');
    });
  });

  // ---------- Data ----------
  Promise.all([
    fetch('assets/data/ne_50m.geojson').then((r) => r.json()),
    fetch('assets/data/meta.json').then((r) => r.json()),
  ]).then(([geo, meta]) => {
    META = meta;
    codes = Object.keys(meta);
    for (const c of codes) for (const p of meta[c].parts) partToCode[p] = c;
    FEATURES = geo.features.filter((f) => f.properties.ADM0_A3 !== 'ATA');
    const rings = [];
    for (const f of FEATURES) {
      const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
      let b = [180, 90, -180, -90];
      for (const poly of polys) for (const ring of poly) {
        rings.push(ring);
        for (const [x, y] of ring) b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
      }
      f.bbox = b;
    }
    buildBorders(rings);
    paintPolygons();
    buildShapes([peekTarget()]);   // build the first country's highlight behind the loading screen
    return firstTiles;
  }).then(() => {
    $('loading').style.opacity = 0;
    setTimeout(() => $('loading').remove(), 700);
    showMenu();
  }).catch((err) => {
    $('loading').textContent = 'Could not load the map. Start the game with "Play Atlasso.bat".';
    console.error(err);
  });

  // ---------- Helpers ----------
  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  function distDeg(a, b) {
    const r = Math.PI / 180, A = META[a], B = META[b];
    const c = Math.sin(A.lat * r) * Math.sin(B.lat * r) +
      Math.cos(A.lat * r) * Math.cos(B.lat * r) * Math.cos((B.lng - A.lng) * r);
    return Math.acos(Math.max(-1, Math.min(1, c))) / r;
  }
  const name = (c) => window.FACTS[c][0];

  // No repeats until every country has come up once (remembered between visits)
  function getQueue() {
    let queue = store.get('queue', []).filter((c) => META[c]);
    if (!queue.length) { queue = shuffle(codes.slice()); store.set('queue', queue); }
    return queue;
  }
  function nextTarget() {
    const queue = getQueue();
    const t = queue.shift();
    store.set('queue', queue);
    return t;
  }
  // The country after this one (already decided, so its photos can load early)
  const peekTarget = () => getQueue()[0];

  // ---------- Preloading (like a game streaming in the next area) ----------
  // Works out which photo tiles the globe will ask for while flying to a
  // country, and downloads them ahead of time so the zoom-in is instant.
  let preloaded = [];          // keep images alive so the browser keeps them ready
  let preloadedFor = null;
  const levelFor = (alt, k = tileSharpness()) => Math.max(1, Math.min(MAX_TILE_LEVEL, Math.ceil(Math.log2(k / alt))));
  function tileXY(lat, lng, z) {
    const n = 2 ** z;
    lat = Math.max(-85, Math.min(85, lat));
    const r = (lat * Math.PI) / 180;
    const x = Math.floor(((((lng + 180) % 360) + 360) % 360) / 360 * n);
    const y = Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n);
    return [Math.min(n - 1, x), Math.max(0, Math.min(n - 1, y))];
  }
  function tilesForView(lat, lng, alt, out, k) {
    const z = levelFor(alt, k);
    const n = 2 ** z;
    const aspect = window.innerWidth / window.innerHeight;
    const horizon = (Math.acos(1 / (1 + alt)) * 180) / Math.PI;
    // Measured: the globe asks for tiles over roughly this much of the view
    const rLat = Math.min(55 * alt, horizon);
    const rLng = Math.min((rLat * Math.max(1, aspect) * 1.2) / Math.max(0.2, Math.cos((lat * Math.PI) / 180)), 180);
    const [x0, y0] = tileXY(lat + rLat, lng - rLng, z);
    const [x1, y1] = tileXY(lat - rLat, lng + rLng, z);
    const xs = [];
    for (let x = x0; ; x = (x + 1) % n) { xs.push(x); if (x === x1 || xs.length >= n) break; }
    for (const x of xs) for (let y = y0; y <= y1; y++) out.add(`${z}/${x}/${y}`);
  }
  function preloadFor(c) {
    if (!c || !tilesOnline || preloadedFor === c) return;
    preloadedFor = c;
    const m = META[c];
    const finalAlt = altitudeFor(c);
    const wanted = new Set();
    // The view where the camera lands, at full sharpness (most important, first)
    const c0 = centerOf(c);
    tilesForView(c0.lat - finalAlt * 7, c0.lng, finalAlt, wanted);
    // Every lighter zoom level the camera passes through on the way down
    const kf = tileSharpness() * FLIGHT_DETAIL;
    for (let z = levelFor(finalAlt, kf); z >= levelFor(2.3, kf); z--) {
      const alt = Math.max(finalAlt, kf / 2 ** z);
      tilesForView(c0.lat - finalAlt * 7, c0.lng, alt, wanted, kf);
    }
    preloaded = [...wanted].slice(0, 400).map((key) => {
      const [z, x, y] = key.split('/').map(Number);
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = TILE_URL(x, y, z);
      return img;
    });
  }

  // Pick 3 wrong answers that are believable for this country
  function pickDecoys(t, difficulty) {
    const others = codes.filter((c) => c !== t);
    const nb = new Set(META[t].neighbors);
    const byNear = others.slice().sort((a, b) =>
      (distDeg(t, a) - (nb.has(a) ? 1000 : 0)) - (distDeg(t, b) - (nb.has(b) ? 1000 : 0)));
    const sizeGap = (c) => Math.abs(Math.log((META[c].area + 50) / (META[t].area + 50)));
    const sameRegion = others.filter((c) => META[c].region === META[t].region);
    const out = new Set();
    const take = (list, n) => { for (const c of shuffle(list.slice())) { if (out.size >= n) break; out.add(c); } };

    if (difficulty === 'hard') {
      take(byNear.slice(0, 5), 3);
    } else if (difficulty === 'medium') {
      take(byNear.slice(0, 7), 2);
      const lookAlikes = sameRegion.filter((c) => !out.has(c))
        .sort((a, b) => (sizeGap(a) + distDeg(t, a) / 40) - (sizeGap(b) + distDeg(t, b) / 40));
      take(lookAlikes.slice(0, 6), 3);
    } else {
      const close = new Set(byNear.slice(0, 5));
      take(sameRegion.filter((c) => !close.has(c)), 3);
    }
    take(byNear.slice(0, 12), 3);        // fallback if a list was short
    return [...out].slice(0, 3);
  }

  // ---------- Camera ----------
  // Small island nations made of many islands (Micronesia, Kiribati, Tuvalu...):
  // the box around ALL their islands, so the camera and the circle include every one.
  const isTinyIsland = (c) => META[c].area < 3000 && META[c].neighbors.length === 0;
  const groupCache = new Map();
  function groupOf(c) {
    if (!isTinyIsland(c)) return null;
    if (groupCache.has(c)) return groupCache.get(c);
    const m = META[c];
    const unwrap = (x) => x + 360 * Math.round((m.lng - x) / 360);  // keep islands across the date line together
    const boxes = [];
    for (const part of m.parts) {
      const f = FEATURES.find((x) => x.properties.ADM0_A3 === part);
      if (!f) continue;
      const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
      for (const poly of polys) {
        let b = [Infinity, Infinity, -Infinity, -Infinity];
        for (const [x0, y] of poly[0]) { const x = unwrap(x0); b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)]; }
        boxes.push(b);
      }
    }
    let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const b of boxes) { w = Math.min(w, b[0]); s = Math.min(s, b[1]); e = Math.max(e, b[2]); n = Math.max(n, b[3]); }
    const lat = (s + n) / 2;
    const g = { lat, lng: ((w + e) / 2 + 540) % 360 - 180, span: Math.max(n - s, (e - w) * Math.cos(lat * Math.PI / 180)), boxes };
    groupCache.set(c, g);
    return g;
  }
  const centerOf = (c) => groupOf(c) || META[c];

  function altitudeFor(c) {
    const m = META[c];
    const portrait = window.innerWidth < window.innerHeight ? 1.4 : 1;
    // Tiny island nations: far enough out to see every one of their islands, plus some context
    if (isTinyIsland(c)) return Math.max(0.35, Math.min(groupOf(c).span * 0.032 + 0.3, 2)) * portrait;
    // Tiny countries on land (Vatican, Monaco, Andorra...): zoom right in
    if (m.span < 1) return Math.max(0.025, m.span / 4) * portrait;
    // Fill a good part of the screen but keep the neighbors in view for context
    let alt = 0.07 + m.span * 0.037;
    if (window.innerWidth < window.innerHeight) alt *= 1.5;   // portrait phones
    return Math.max(0.1, Math.min(2.3, alt));
  }
  // Each flight gets a number; starting a new one (or leaving the game) cancels the old one
  let flightId = 0;
  const cancelFlight = () => { flightId++; flying = false; landSharp(); };
  // Back to full photo detail right away (not waiting for the next camera move)
  function landSharp() {
    if (!lightTiles) return;
    lightTiles = false;
    setTileDetail();
    if (tileEngine) tileEngine.updatePov(globe.camera());
  }
  function arcDeg(lat1, lng1, lat2, lng2) {
    const r = Math.PI / 180;
    const c = Math.sin(lat1 * r) * Math.sin(lat2 * r) + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lng2 - lng1) * r);
    return Math.acos(Math.max(-1, Math.min(1, c))) / r;
  }
  // view (optional): fly to this {lat, lng, altitude} instead of right onto the country
  function flyTo(c, done, view) {
    const id = ++flightId;
    const alive = () => id === flightId;
    flying = true;
    lightTiles = true;
    setTileDetail();
    controls.autoRotate = false;
    const m = view || centerOf(c);
    const cur = globe.pointOfView();
    const endAlt = view ? view.altitude : altitudeFor(c);
    const end = { lat: view ? m.lat : m.lat - endAlt * 7, lng: m.lng, altitude: endAlt };
    // Short hops (e.g. Vietnam -> Laos) stay low and quick; long trips pull back to see the globe
    const dist = arcDeg(cur.lat, cur.lng, end.lat, end.lng);
    const high = Math.min(2.4, Math.max(cur.altitude, endAlt, dist / 28));
    const pullMs = high > cur.altitude * 1.15 ? 650 : 0;
    const spinMs = Math.round(500 + Math.min(1, dist / 120) * 1100);
    const zoomMs = high > endAlt * 1.3 ? 1300 : 600;
    const step = (ms, fn) => setTimeout(() => { if (alive()) fn(); }, ms);
    // 1) pull back, 2) spin over, 3) zoom in
    if (pullMs) globe.pointOfView({ lat: cur.lat, lng: cur.lng, altitude: high }, pullMs);
    step(pullMs, () => {
      globe.pointOfView({ lat: (end.lat + cur.lat) / 2 * 0.3 + end.lat * 0.7, lng: end.lng, altitude: high }, spinMs);
      step(spinMs + 30, () => {
        globe.pointOfView(end, zoomMs);
        step(zoomMs + 50, () => { flying = false; landSharp(); done && done(); });
      });
    });
  }

  // Circle (or oval) + arrow for small islands and the very smallest countries
  // (Vatican, Monaco). For island groups it stretches to wrap every island.
  // Redrawn each frame from where the islands land on screen, so it follows drags and zooms.
  const markerEl = $('marker');
  let markerPts = null;
  // After a wrong answer, ease the camera so both the right country and your
  // pick are in view above the answer card (it grows when the fact appears).
  // zoomIn: allowed to move closer (Find it starts far out; Name it is already close)
  function showBoth(a, b, zoomIn) {
    if (flying) return;
    const A = centerOf(a), B = centerOf(b);
    const sa = META[a].span / 2, sb = META[b].span / 2;
    const bl = B.lng + 360 * Math.round((A.lng - B.lng) / 360);   // same side of the date line
    const s = Math.min(A.lat - sa, B.lat - sb), n = Math.max(A.lat + sa, B.lat + sb);
    const w = Math.min(A.lng - sa, bl - sb), e = Math.max(A.lng + sa, bl + sb);
    const lat = (s + n) / 2, lng = ((w + e) / 2 + 540) % 360 - 180;
    const span = Math.max(n - s, (e - w) * Math.cos(lat * Math.PI / 180));
    const cur = globe.pointOfView();
    const portrait = window.innerWidth < window.innerHeight ? 1.5 : 1;
    const fit = (0.1 + span * 0.032) * portrait;
    const alt = Math.min(2.3, zoomIn ? Math.max(0.12, fit) : Math.max(cur.altitude, fit));
    // Degrees per screen pixel right now, scaled to the new height
    const p0 = globe.getScreenCoords(cur.lat, cur.lng, 0), p1 = globe.getScreenCoords(cur.lat + 1, cur.lng, 0);
    const degPerPx = (1 / Math.max(1, Math.abs(p0.y - p1.y))) * (alt / cur.altitude);
    // Put the pair in the middle of the space above the card
    const card = $('peek').classList.contains('hidden') ? $('question') : $('peek');
    const cardTop = card.getBoundingClientRect().top;
    const shiftPx = window.innerHeight / 2 - cardTop / 2;
    globe.pointOfView({ lat: lat - shiftPx * degPerPx, lng, altitude: alt }, 900);
  }

  // always: also circle smallish countries (Find it, where you may be zoomed far out)
  function setMarker(c, always) {
    const m = c && META[c];
    markerPts = null;
    if (m && always && !isTinyIsland(c) && m.span < 3) {
      markerPts = [[m.lat - m.span / 2, m.lng - m.span / 2], [m.lat + m.span / 2, m.lng + m.span / 2]];
    } else if (m && isTinyIsland(c)) {
      markerPts = [];
      for (const [w, s, e, n] of groupOf(c).boxes) markerPts.push([s, w], [s, e], [n, w], [n, e]);
    } else if (m && m.span < 0.1) markerPts = [[m.lat, m.lng]];
    markerEl.classList.toggle('hidden', !markerPts);
  }
  (function drawMarker() {
    requestAnimationFrame(drawMarker);
    if (!markerPts) return;
    const cam = globe.camera().position;
    const cr = cam.length();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, seen = 0;
    for (const [lat, lng] of markerPts) {
      const p = globe.getCoords(lat, lng, 0);
      // skip points around the back of the globe
      if ((p.x * cam.x + p.y * cam.y + p.z * cam.z) / cr < 100 * 100 / cr) continue;
      const q = globe.getScreenCoords(lat, lng, 0);
      x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y); seen++;
    }
    if (!seen) { markerEl.style.opacity = 0; return; }
    // Smallest oval around the box (x sqrt 2), plus breathing room
    const rx = Math.max(22, (x1 - x0) / 2 * 1.42 + 14), ry = Math.max(22, (y1 - y0) / 2 * 1.42 + 14);
    markerEl.style.opacity = 1;
    markerEl.style.transform = `translate(${(x0 + x1) / 2 - rx}px, ${(y0 + y1) / 2 - ry}px)`;
    markerEl.style.width = rx * 2 + 'px';
    markerEl.style.height = ry * 2 + 'px';
  })();

  // ---------- Screens ----------
  function showMenu() {
    clearAuto();
    cancelFlight();
    game.mode = null; game.target = null; game.answered = false;
    paintPolygons(); setMarker(null);
    buildShapes([peekTarget()]);   // first country's highlight is ready before you press play
    $('menu').classList.remove('hidden');
    peekAt = -1;
    document.body.classList.remove('finding');
    ['hud', 'question', 'over', 'peek'].forEach((id) => $(id).classList.add('hidden'));
    controls.autoRotate = true;
    globe.pointOfView({ altitude: 2.6 }, 1200);
    updateMenu();
    preloadFor(peekTarget());   // first country's photos load while you're on the menu
  }

  const DIFF_HINTS = {
    name: {
      easy: 'Wrong answers come from the same continent, but not right next door.',
      medium: 'A mix of neighbors and look-alikes from the same region.',
      hard: 'Wrong answers are the closest neighbors. Good luck.',
    },
    find: {
      easy: 'Starts zoomed in near the country.',
      medium: 'Starts over the right part of the world.',
      hard: 'The whole globe, no hints. Good luck.',
    },
  };
  const MENU_SUB = { name: 'Name the country lit up on the globe.', find: 'Find the country on the globe.' };
  function bestKey(mode) { return `best.${game.style === 'find' ? 'find.' : ''}${mode}.${game.difficulty}`; }
  function updateMenu() {
    document.querySelectorAll('#style button').forEach((b) =>
      b.classList.toggle('active', b.dataset.s === game.style));
    $('menu-sub').textContent = MENU_SUB[game.style];
    document.querySelectorAll('#difficulty button').forEach((b) =>
      b.classList.toggle('active', b.dataset.d === game.difficulty));
    $('difficulty-hint').textContent = DIFF_HINTS[game.style][game.difficulty];
    const br = store.get(bestKey('round'), null), be = store.get(bestKey('endless'), null);
    $('best-round').textContent = br !== null ? `Best: ${br}/${ROUND_LENGTH}` : '';
    $('best-endless').textContent = be !== null ? `Best: ${be} in a row` : '';
    const left = store.get('queue', []).length;
    const seen = left ? codes.length - left : 0;
    $('seen-text').textContent = seen
      ? `${seen} of ${codes.length} countries seen. No repeats until you've seen them all.`
      : `${codes.length} countries to see, no repeats until you've seen them all.`;
    $('btn-reset').classList.toggle('hidden', !seen);
  }
  // Forget which countries were seen and start a fresh shuffle
  $('btn-reset').addEventListener('click', () => {
    store.set('queue', []);
    showMenu();
  });

  document.querySelectorAll('#style button').forEach((b) => b.addEventListener('click', () => {
    game.style = b.dataset.s; store.set('style', game.style); updateMenu();
  }));
  document.querySelectorAll('#difficulty button').forEach((b) => b.addEventListener('click', () => {
    game.difficulty = b.dataset.d; store.set('difficulty', game.difficulty); updateMenu();
  }));
  document.querySelectorAll('.mode').forEach((b) => b.addEventListener('click', () => startGame(b.dataset.mode)));

  function startGame(mode) {
    Object.assign(game, { mode, score: 0, asked: 0, lives: START_LIVES, streak: 0, history: [] });
    count('game_start');
    $('menu').classList.add('hidden');
    $('over').classList.add('hidden');
    $('peek').classList.add('hidden');
    peekAt = -1;
    $('hud').classList.remove('hidden');
    document.body.classList.toggle('finding', game.style === 'find');
    $('hud-mode').textContent = (game.style === 'find' ? 'Find it · ' : '') + (mode === 'round' ? 'Quick Round' : 'Endless') +
      ' · ' + game.difficulty[0].toUpperCase() + game.difficulty.slice(1);
    nextQuestion();
  }

  function updateHud() {
    if (game.mode === 'round') {
      $('hud-progress').textContent = `${Math.min(game.asked, ROUND_LENGTH)}/${ROUND_LENGTH} · Score ${game.score}`;
    } else {
      const hearts = '♥'.repeat(game.lives) + `<span class="lost">${'♥'.repeat(START_LIVES - game.lives)}</span>`;
      $('hud-progress').innerHTML = `<span class="hearts">${hearts}</span> Streak ${game.score}`;
    }
  }

  // Swap a flag picture without ever showing the old one: it stays hidden
  // until the new picture has actually arrived.
  function setFlag(el, src) {
    const url = new URL(src, location.href).href;
    if (el.src === url) return;
    el.style.visibility = 'hidden';
    el.onload = () => { if (el.src === url) el.style.visibility = ''; };
    el.src = src;
  }

  function nextQuestion() {
    clearAuto();
    hoverEl.classList.add('hidden');
    game.target = nextTarget();
    preloadedFor = null;
    game.answered = false; game.picked = null;
    game.asked++;
    // Start loading the flag now, during the flight. If it waits until you answer,
    // it gets stuck in line behind all the new map photos and shows up late.
    const flag = `assets/flags/${META[game.target].iso2}.svg`;
    setFlag($('r-flag'), flag); setFlag($('f-flag'), flag);
    const finding = game.style === 'find';
    game.choices = finding ? [] : shuffle([game.target, ...pickDecoys(game.target, game.difficulty)]);
    updateHud();

    $('question').classList.add('hidden');
    clearTimeout(prebuildTimer);
    buildShapes([game.target]);   // already built while you answered the last one, so no freeze
    paintPolygons();
    setMarker(null);
    flyTo(game.target, () => {
      if (!finding) setMarker(game.target);
      renderChoices();
      // While you think about this one, quietly load the next country's photos
      // and build the wrong answers' outlines plus the next country's highlight
      setTimeout(() => preloadFor(peekTarget()), 1500);
      prebuildAhead([...game.choices.filter((c) => c !== game.target), peekTarget()]);
      $('question').classList.remove('hidden');
    }, (game.startView = finding ? findView(game.target) : null));
  }

  function renderChoices() {
    const finding = game.style === 'find';
    $('choices').classList.toggle('hidden', finding);
    $('find-prompt').classList.toggle('hidden', !finding);
    $('q-title').textContent = finding ? 'Find this country' : 'Which country is this?';
    if (finding) {
      setFlag($('f-flag'), `assets/flags/${META[game.target].iso2}.svg`);
      $('f-name').textContent = name(game.target);
      setFindNote(touchScreen ? 'Tap it on the globe. Drag to spin, pinch to zoom.' : 'Click it on the globe. Drag to spin, scroll to zoom.');
    }
    const box = $('choices');
    box.innerHTML = '';
    game.choices.forEach((c, i) => {
      const b = document.createElement('button');
      b.className = 'choice';
      b.innerHTML = `<kbd>${i + 1}</kbd><span></span>`;
      b.querySelector('span').textContent = name(c);
      b.addEventListener('click', () => answer(c));
      box.appendChild(b);
    });
    $('reveal').classList.add('hidden');
    $('next-row').classList.add('hidden');
  }

  function answer(c) {
    if (game.answered || !game.target) return;
    game.answered = true; game.picked = c;
    const right = c === game.target;
    game.history.push({ target: game.target, picked: c, right });
    if (right) game.score++;
    else if (game.mode === 'endless') game.lives--;
    updateHud();
    paintPolygons();

    [...$('choices').children].forEach((b, i) => {
      b.disabled = true;
      if (game.choices[i] === game.target) b.classList.add('correct');
      else if (game.choices[i] === c) b.classList.add('wrong');
    });

    const [nm, capital, fact] = window.FACTS[game.target];
    setFlag($('r-flag'), `assets/flags/${META[game.target].iso2}.svg`);
    $('r-name').innerHTML = '';
    $('r-name').append(nm);
    const tag = document.createElement('span');
    tag.className = 'tag ' + (right ? 'ok' : 'no');
    tag.textContent = right ? 'Correct' : 'Not quite';
    $('r-name').append(tag);
    $('r-capital').textContent = (game.style === 'find' && !right ? `You clicked ${name(c)} · ` : '') + 'Capital: ' + capital;
    $('r-fact').textContent = fact;
    $('reveal').classList.remove('hidden');
    $('next-row').classList.remove('hidden');
    if (game.style === 'find') {
      $('find-prompt').classList.add('hidden');
      setMarker(game.target, !right);   // after a miss you may be far out: circle it
      if (right) {   // glide in to show it off
        const m = centerOf(game.target), alt = altitudeFor(game.target);
        globe.pointOfView({ lat: m.lat - alt * 7, lng: m.lng, altitude: alt }, 1000);
      }
    }
    if (!right) showBoth(game.target, c, game.style === 'find');

    const finished = (game.mode === 'round' && game.asked >= ROUND_LENGTH) ||
      (game.mode === 'endless' && game.lives <= 0);
    $('btn-next').firstChild.textContent = finished ? 'See score ' : 'Next ';
    startAuto();
  }

  function goNext() {
    if (!game.answered || flying) return;
    const finished = (game.mode === 'round' && game.asked >= ROUND_LENGTH) ||
      (game.mode === 'endless' && game.lives <= 0);
    if (finished) gameOver(); else nextQuestion();
  }

  function gameOver() {
    clearAuto();
    cancelFlight();
    $('question').classList.add('hidden');
    const key = bestKey(game.mode);
    const prev = store.get(key, null);
    const isBest = prev === null || game.score > prev;
    if (isBest) store.set(key, game.score);
    $('over-title').textContent = game.mode === 'round' ? 'Round complete' : 'Out of lives';
    $('over-score').textContent = game.mode === 'round' ? `${game.score}/${ROUND_LENGTH}` : `${game.score}`;
    const unit = game.mode === 'round' ? '/' + ROUND_LENGTH : '';
    $('over-best').textContent = isBest && game.score > 0 ? 'New best score!'
      : prev === null || prev === 0 ? 'Play again to set a best score' : `Best: ${prev}${unit}`;
    count('game_finish');
    showResults();
    controls.autoRotate = true;
    globe.pointOfView({ altitude: 2.4 }, 1500);
  }

  // ---------- Find it ----------
  // Where the camera starts: Easy over the country and its neighbors, Medium
  // over its part of the world (e.g. South America), Hard the whole globe.
  // The view is placed around the group, not the country, so it isn't dead center.
  function findView(c) {
    const m = META[c];
    const portrait = window.innerWidth < window.innerHeight ? 1.4 : 1;
    if (game.difficulty === 'hard') {
      const cur = globe.pointOfView();
      return { lat: cur.lat, lng: cur.lng, altitude: 2.4 };
    }
    let group;
    if (game.difficulty === 'easy') {
      // its neighbors, or for islands the closest few countries
      const near = codes.filter((x) => x !== c).sort((a, b) => distDeg(c, a) - distDeg(c, b));
      group = [c, ...(m.neighbors.length >= 2 ? m.neighbors.filter((x) => META[x]) : near.slice(0, 3))];
    } else {
      // the 6 closest countries (whole sub-regions like "Southern Asia" were half the world)
      group = [c, ...codes.filter((x) => x !== c).sort((a, b) => distDeg(c, a) - distDeg(c, b)).slice(0, 6)];
    }
    const unwrap = (x) => x + 360 * Math.round((m.lng - x) / 360);   // keep groups across the date line together
    let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const x of group) {
      const g = META[x], h = Math.min(g.span, 14) / 2, lng = unwrap(g.lng);   // only the middle of giants like China
      w = Math.min(w, lng - h); e = Math.max(e, lng + h); s = Math.min(s, g.lat - h); n = Math.max(n, g.lat + h);
    }
    const lat = (s + n) / 2;
    const span = Math.max(n - s, (e - w) * Math.cos(lat * Math.PI / 180));
    const altitude = Math.max(0.45, Math.min(game.difficulty === 'easy' ? 1.1 : 1.5, (0.15 + span * 0.03) * portrait));
    // (a bit south, so the card at the bottom doesn't cover the group)
    return { lat: lat - altitude * 2, lng: ((w + e) / 2 + 540) % 360 - 180, altitude };
  }
  const touchScreen = matchMedia('(pointer: coarse)').matches;
  function setFindNote(text, warn) {
    const el = $('f-note');
    el.textContent = text;
    el.classList.remove('warn');
    if (warn) { void el.offsetWidth; el.classList.add('warn'); }   // restart the little shake
  }
  // Tiny countries are hard to hit exactly, so a click close to them on screen counts:
  // in the water around them, or on a neighbor only while they're too small to see
  // (Vatican City inside Rome). pad: how many pixels around them count.
  function nearOnScreen(c, x, y, pad, maxSize = Infinity) {
    const g = groupOf(c), m = META[c];
    const pts = g ? g.boxes.flatMap(([w, s, e, n]) => [[s, w], [s, e], [n, w], [n, e]])
      : [[m.lat - m.span / 2, m.lng - m.span / 2], [m.lat + m.span / 2, m.lng + m.span / 2]];
    const rect = globe.renderer().domElement.getBoundingClientRect();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [lat, lng] of pts) {
      const q = globe.getScreenCoords(lat, lng, 0);
      x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y);
    }
    const px = x - rect.left, py = y - rect.top;
    if (Math.max(x1 - x0, y1 - y0) >= maxSize) return false;
    return px > x0 - pad && px < x1 + pad && py > y0 - pad && py < y1 + pad;
  }
  function findClick(x, y) {
    if (game.style !== 'find' || !game.mode || game.answered || flying || !game.target ||
      $('question').classList.contains('hidden')) return;
    const at = screenToLatLng(x, y);
    if (!at) return;
    const t = game.target, m = META[t];
    const f = countryAt(at.lat, at.lng);
    const code = f && partToCode[f.properties.ADM0_A3];
    if (code === t) return answer(t);
    if ((groupOf(t) || m.span < 1.5) && nearOnScreen(t, x, y, f ? 12 : 28, f ? 10 : Infinity)) return answer(t);
    if (!f) return setFindNote("That's water. Try again.", true);
    if (!code) return setFindNote(`That's ${f.properties.ADMIN}, which isn't in the game. Try again.`, true);
    answer(code);
  }
  // A click, not a drag: the pointer barely moved
  let downAt = null;
  $('globe').addEventListener('pointerdown', (e) => { downAt = { x: e.clientX, y: e.clientY, t: performance.now() }; });
  $('globe').addEventListener('pointerup', (e) => {
    if (!downAt) return;
    const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
    if (moved < 6 && performance.now() - downAt.t < 600) findClick(e.clientX, e.clientY);
    downAt = null;
  });

  // ---------- Results ----------
  // Every country from the game, missed ones first. Click one to fly there.
  const saidWord = () => (game.style === 'find' ? 'You clicked' : 'You said');
  const flagSrc = (c) => `assets/flags/${META[c].iso2}.svg`;
  function showResults() {
    const h = game.history || [];
    const fill = (box, list, empty) => {
      box.innerHTML = '';
      if (!list.length) { box.innerHTML = `<div class="res-empty">${empty}</div>`; return; }
      for (const i of list) {
        const { target, picked, right } = h[i];
        const b = document.createElement('button');
        b.className = 'res-row';
        b.innerHTML = `<img alt=""><div><div class="res-name"></div>${right ? '' : `<div class="res-said">${saidWord()} <b></b></div>`}</div><span class="res-go">›</span>`;
        b.querySelector('img').src = flagSrc(target);
        b.querySelector('.res-name').textContent = name(target);
        if (!right) b.querySelector('.res-said b').textContent = name(picked);
        b.addEventListener('click', () => peekResult(i));
        box.appendChild(b);
      }
    };
    const missed = h.map((x, i) => i).filter((i) => !h[i].right);
    const got = h.map((x, i) => i).filter((i) => h[i].right);
    fill($('missed-list'), missed, 'None. Perfect game!');
    fill($('right-list'), got, 'None this time. Next round!');
    $('missed-count').textContent = missed.length;
    $('right-count').textContent = got.length;
    $('peek').classList.add('hidden');
    $('hud').classList.add('hidden');   // the results cover the whole screen
    $('over').classList.remove('hidden');
    $('over').scrollTop = 0;
  }
  // Order the arrows walk through: same as the lists (missed first)
  const peekOrder = () => {
    const h = game.history || [];
    return [...h.keys()].filter((i) => !h[i].right).concat([...h.keys()].filter((i) => h[i].right));
  };
  function peekResult(i) {
    const e = game.history[i];
    if (!e) return;
    peekAt = i;
    $('over').classList.add('hidden');
    $('hud').classList.remove('hidden');
    // Reuse the quiz highlight: the country in cyan, your wrong pick in red
    game.target = e.target; game.picked = e.picked; game.answered = true;
    buildShapes([e.target, e.right ? null : e.picked]);
    paintPolygons();
    setMarker(null);
    controls.autoRotate = false;
    const [nm, capital, fact] = window.FACTS[e.target];
    setFlag($('p-flag'), flagSrc(e.target));
    $('p-name').textContent = nm;
    const said = $('p-said');
    said.className = e.right ? 'ok' : '';
    if (e.right) said.textContent = 'You got this one';
    else { said.innerHTML = `${saidWord()} <b></b>`; said.querySelector('b').textContent = name(e.picked); }
    $('p-capital').textContent = 'Capital: ' + capital;
    $('p-fact').textContent = fact;
    const order = peekOrder(), k = order.indexOf(i);
    $('p-prev').disabled = k <= 0;
    $('p-next').disabled = k >= order.length - 1;
    $('peek').classList.remove('hidden');
    flyTo(e.target, () => {
      if (peekAt !== i) return;
      setMarker(e.target);
      if (!e.right) showBoth(e.target, e.picked);
    });
  }
  function stepPeek(d) {
    const order = peekOrder(), k = order.indexOf(peekAt) + d;
    if (k >= 0 && k < order.length) peekResult(order[k]);
  }
  function backToResults() {
    peekAt = -1;
    cancelFlight();
    game.target = null; game.picked = null;
    paintPolygons(); setMarker(null);
    showResults();
    controls.autoRotate = true;
    globe.pointOfView({ altitude: 2.4 }, 1200);
  }
  $('p-back').addEventListener('click', backToResults);
  $('p-prev').addEventListener('click', () => stepPeek(-1));
  $('p-next').addEventListener('click', () => stepPeek(1));

  // ---------- Auto-move ----------
  const autoToggle = $('auto-toggle');
  autoToggle.checked = store.get('auto', false);
  autoToggle.addEventListener('change', () => {
    store.set('auto', autoToggle.checked);
    if (game.answered) { if (autoToggle.checked) startAuto(); else clearAuto(); }
  });

  function startAuto() {
    clearAuto();
    autoPaused = false;
    $('paused-note').classList.add('hidden');
    if (!autoToggle.checked) { $('auto-bar').classList.add('hidden'); return; }
    $('auto-bar').classList.remove('hidden');
    autoStart = performance.now();
    const bar = $('auto-bar').firstElementChild;
    const tick = () => {
      const p = (performance.now() - autoStart) / AUTO_DELAY;
      bar.style.width = Math.min(100, p * 100) + '%';
      if (p >= 1) { autoTimer = null; goNext(); return; }
      autoTimer = requestAnimationFrame(tick);
    };
    autoTimer = requestAnimationFrame(tick);
  }
  function clearAuto() {
    if (autoTimer) cancelAnimationFrame(autoTimer);
    autoTimer = null;
    const bar = $('auto-bar').firstElementChild;
    if (bar) bar.style.width = '0';
  }
  // Touching the globe pauses auto-move so you can look around
  $('globe').addEventListener('pointerdown', () => {
    if (game.answered && autoTimer) {
      clearAuto(); autoPaused = true;
      $('auto-bar').classList.add('hidden');
      $('paused-note').classList.remove('hidden');
    }
  });
  $('globe').addEventListener('wheel', () => {
    if (game.answered && autoTimer) {
      clearAuto(); autoPaused = true;
      $('auto-bar').classList.add('hidden');
      $('paused-note').classList.remove('hidden');
    }
  }, { passive: true });

  // ---------- Buttons & keys ----------
  $('btn-next').addEventListener('click', goNext);
  if (window.__gg) Object.assign(window.__gg, { meta: () => META, game, photoQueue, disposeQueue, showBoth, flyTo, setMarker, paintPolygons, buildShapes, altitudeFor, groupOf });
  $('btn-menu').addEventListener('click', showMenu);
  $('btn-over-menu').addEventListener('click', showMenu);
  $('btn-again').addEventListener('click', () => startGame(game.mode));
  $('btn-recenter').addEventListener('click', () => {
    if (!game.target || flying) return;
    // Find it: before you answer, go back to where the question started (no peeking)
    if (game.style === 'find' && !game.answered && game.mode && game.startView) {
      globe.pointOfView(game.startView, 1000);
      return;
    }
    const m = centerOf(game.target);
    globe.pointOfView({ lat: m.lat - altitudeFor(game.target) * 7, lng: m.lng, altitude: altitudeFor(game.target) }, 1000);
  });

  window.addEventListener('keydown', (e) => {
    if (!game.mode) return;
    if (peekAt >= 0) {
      if (e.key === 'Escape') backToResults();
      else if (e.key === 'ArrowLeft') stepPeek(-1);
      else if (e.key === 'ArrowRight') stepPeek(1);
      return;
    }
    if (!game.answered && !flying && game.choices.length && /^[1-4]$/.test(e.key) && !$('question').classList.contains('hidden')) {
      answer(game.choices[+e.key - 1]);
    } else if (game.answered && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      if (!$('over').classList.contains('hidden')) return;
      goNext();
    } else if (e.key === 'Escape') {
      showMenu();
    }
  });
})();
