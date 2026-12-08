// Geography Game: name the country lit up on the satellite globe.
(() => {
  const AUTO_DELAY = 4000;          // ms before auto-move goes to the next country
  const ROUND_LENGTH = 10;
  const START_LIVES = 3;
  const CYAN = '#22e6ff';

  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem('gg.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('gg.' + k, JSON.stringify(v)); } catch {} },
  };

  // ---------- State ----------
  let META = {};            // code -> {lat,lng,span,area,region,subregion,neighbors,parts,iso2}
  let FEATURES = [];        // all map shapes
  let partToCode = {};      // map shape code -> playable country code
  let codes = [];           // playable country codes

  const game = {
    mode: null, difficulty: store.get('difficulty', 'medium'),
    target: null, choices: [], answered: false, picked: null,
    score: 0, asked: 0, lives: START_LIVES, streak: 0,
  };
  let autoTimer = null, autoStart = 0, autoPaused = false, flying = false;

  // ---------- Globe ----------
  // Sharp satellite photos that load more detail as you zoom (needs internet).
  // Falls back to the built-in NASA image when offline.
  const TILE_URL = (x, y, l) =>
    `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${l}/${y}/${x}`;
  const MAX_TILE_LEVEL = 16;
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
    .polygonAltitude(BORDER_ALT * 3)
    .polygonCapCurvatureResolution(0.5)
    // Smoother ground (finer panels) so borders can sit right on it
    .globeCurvatureResolution(1)
    .htmlElement(() => {
      // Outer box is positioned by the globe; inner parts draw the marker
      const el = document.createElement('div');
      el.className = 'tiny-anchor';
      el.innerHTML = '<div class="tiny-arrow"></div><div class="tiny-marker"></div>';
      return el;
    })
    .htmlAltitude(0);

  // Open the page with ?debug to inspect the globe from the browser console
  if (location.search.includes('debug')) window.__gg = { globe };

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

  function fitSize() { globe.width(window.innerWidth).height(window.innerHeight); }
  window.addEventListener('resize', fitSize);
  fitSize();

  function paintPolygons() {
    const shown = [];
    const add = (code, kind) => {
      if (!code) return;
      for (const part of META[code].parts) {
        const f = FEATURES.find((x) => x.properties.ADM0_A3 === part);
        if (f) shown.push({ type: 'Feature', geometry: f.geometry, properties: { kind } });
      }
    };
    add(game.target, 'target');
    if (game.answered && game.picked !== game.target) add(game.picked, 'picked');
    globe
      .polygonCapColor((f) => f.properties.kind === 'target' ? 'rgba(34,230,255,0.2)' : 'rgba(248,113,113,0.2)')
      .polygonStrokeColor((f) => f.properties.kind === 'target' ? CYAN : '#f87171')
      .polygonsData(shown);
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
      const pts = [];
      const push = (lng, lat) => { const c = globe.getCoords(lat, lng, BORDER_ALT); pts.push(c.x, c.y, c.z); };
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
      const geom = new Geometry();
      geom.setAttribute('position', new Attr(new Float32Array(pts), 3));
      const mat = new Material({ color: 0xffffff, transparent: true, opacity: 0.55, depthWrite: false });
      const borders = new Line(geom, mat);   // a LineSegments: each pair of points is one short line
      globe.scene().add(borders);
    };
    tryBuild(120);
  }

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
    return firstTiles;
  }).then(() => {
    $('loading').style.opacity = 0;
    setTimeout(() => $('loading').remove(), 700);
    showMenu();
  }).catch((err) => {
    $('loading').textContent = 'Could not load the map. Start the game with "Play Geography Game.bat".';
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
  const levelFor = (alt) => Math.max(1, Math.min(MAX_TILE_LEVEL, Math.ceil(Math.log2(8 / alt))));
  function tileXY(lat, lng, z) {
    const n = 2 ** z;
    lat = Math.max(-85, Math.min(85, lat));
    const r = (lat * Math.PI) / 180;
    const x = Math.floor(((((lng + 180) % 360) + 360) % 360) / 360 * n);
    const y = Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n);
    return [Math.min(n - 1, x), Math.max(0, Math.min(n - 1, y))];
  }
  function tilesForView(lat, lng, alt, out) {
    const z = levelFor(alt);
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
    // Every zoom level the camera passes through on the way down
    for (let z = levelFor(2.3); z <= levelFor(finalAlt); z++) {
      const alt = Math.max(finalAlt, 8 / 2 ** z);
      tilesForView(m.lat - finalAlt * 7, m.lng, alt, wanted);
    }
    // One level sharper than needed, for when you zoom in a little yourself
    if (finalAlt < 1) tilesForView(m.lat, m.lng, finalAlt / 2, wanted);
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
  function altitudeFor(c) {
    const m = META[c];
    const portrait = window.innerWidth < window.innerHeight ? 1.4 : 1;
    const island = m.neighbors.length === 0;
    // Tiny island nations: stay far enough out to see nearby islands for context
    if (m.area < 3000 && island) return Math.max(0.35, Math.min(m.span / 11 + 0.35, 0.7)) * portrait;
    // Tiny countries on land (Vatican, Monaco, Andorra...): zoom right in
    if (m.span < 1) return Math.max(0.025, m.span / 4) * portrait;
    let alt = 0.2 + m.span * 0.033;
    if (window.innerWidth < window.innerHeight) alt *= 1.5;   // portrait phones
    return Math.max(0.14, Math.min(2.3, alt));
  }
  // Each flight gets a number; starting a new one (or leaving the game) cancels the old one
  let flightId = 0;
  const cancelFlight = () => { flightId++; flying = false; };
  function arcDeg(lat1, lng1, lat2, lng2) {
    const r = Math.PI / 180;
    const c = Math.sin(lat1 * r) * Math.sin(lat2 * r) + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lng2 - lng1) * r);
    return Math.acos(Math.max(-1, Math.min(1, c))) / r;
  }
  function flyTo(c, done) {
    const id = ++flightId;
    const alive = () => id === flightId;
    flying = true;
    controls.autoRotate = false;
    const m = META[c];
    const cur = globe.pointOfView();
    const endAlt = altitudeFor(c);
    const end = { lat: m.lat - endAlt * 7, lng: m.lng, altitude: endAlt };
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
        step(zoomMs + 50, () => { flying = false; done && done(); });
      });
    });
  }

  function setMarker(c) {
    const m = c && META[c];
    // Circle + arrow only for small islands and the very smallest countries (Vatican, Monaco, San Marino)
    const tiny = m && ((m.area < 3000 && m.neighbors.length === 0) || m.span < 0.1);
    globe.htmlElementsData(tiny ? [{ lat: m.lat, lng: m.lng }] : []);
  }

  // ---------- Screens ----------
  function showMenu() {
    clearAuto();
    cancelFlight();
    game.mode = null; game.target = null; game.answered = false;
    paintPolygons(); setMarker(null);
    $('menu').classList.remove('hidden');
    ['hud', 'question', 'over'].forEach((id) => $(id).classList.add('hidden'));
    controls.autoRotate = true;
    globe.pointOfView({ altitude: 2.6 }, 1200);
    updateMenu();
    preloadFor(peekTarget());   // first country's photos load while you're on the menu
  }

  const DIFF_HINTS = {
    easy: 'Wrong answers come from the same continent, but not right next door.',
    medium: 'A mix of neighbors and look-alikes from the same region.',
    hard: 'Wrong answers are the closest neighbors. Good luck.',
  };
  function bestKey(mode) { return `best.${mode}.${game.difficulty}`; }
  function updateMenu() {
    document.querySelectorAll('#difficulty button').forEach((b) =>
      b.classList.toggle('active', b.dataset.d === game.difficulty));
    $('difficulty-hint').textContent = DIFF_HINTS[game.difficulty];
    const br = store.get(bestKey('round'), null), be = store.get(bestKey('endless'), null);
    $('best-round').textContent = br !== null ? `Best: ${br}/${ROUND_LENGTH}` : '';
    $('best-endless').textContent = be !== null ? `Best: ${be} in a row` : '';
    const left = store.get('queue', []).length;
    const seen = left ? codes.length - left : 0;
    $('seen-count').textContent = `${seen} of ${codes.length} countries seen this cycle`;
  }

  document.querySelectorAll('#difficulty button').forEach((b) => b.addEventListener('click', () => {
    game.difficulty = b.dataset.d; store.set('difficulty', game.difficulty); updateMenu();
  }));
  document.querySelectorAll('.mode').forEach((b) => b.addEventListener('click', () => startGame(b.dataset.mode)));

  function startGame(mode) {
    Object.assign(game, { mode, score: 0, asked: 0, lives: START_LIVES, streak: 0 });
    $('menu').classList.add('hidden');
    $('over').classList.add('hidden');
    $('hud').classList.remove('hidden');
    $('hud-mode').textContent = (mode === 'round' ? 'Quick Round' : 'Endless') +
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

  function nextQuestion() {
    clearAuto();
    hoverEl.classList.add('hidden');
    game.target = nextTarget();
    preloadedFor = null;
    game.answered = false; game.picked = null;
    game.asked++;
    game.choices = shuffle([game.target, ...pickDecoys(game.target, game.difficulty)]);
    updateHud();

    $('question').classList.add('hidden');
    paintPolygons();
    setMarker(null);
    flyTo(game.target, () => {
      setMarker(game.target);
      renderChoices();
      // While you think about this one, quietly load the next country's photos
      setTimeout(() => preloadFor(peekTarget()), 1500);
      $('question').classList.remove('hidden');
    });
  }

  function renderChoices() {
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
    $('r-flag').src = `assets/flags/${META[game.target].iso2}.svg`;
    $('r-name').innerHTML = '';
    $('r-name').append(nm);
    const tag = document.createElement('span');
    tag.className = 'tag ' + (right ? 'ok' : 'no');
    tag.textContent = right ? 'Correct' : 'Not quite';
    $('r-name').append(tag);
    $('r-capital').textContent = 'Capital: ' + capital;
    $('r-fact').textContent = fact;
    $('reveal').classList.remove('hidden');
    $('next-row').classList.remove('hidden');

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
    $('over').classList.remove('hidden');
    controls.autoRotate = true;
    globe.pointOfView({ altitude: 2.4 }, 1500);
  }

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
  $('btn-menu').addEventListener('click', showMenu);
  $('btn-over-menu').addEventListener('click', showMenu);
  $('btn-again').addEventListener('click', () => startGame(game.mode));
  $('btn-recenter').addEventListener('click', () => {
    if (!game.target || flying) return;
    const m = META[game.target];
    globe.pointOfView({ lat: m.lat - altitudeFor(game.target) * 7, lng: m.lng, altitude: altitudeFor(game.target) }, 1000);
  });

  window.addEventListener('keydown', (e) => {
    if (!game.mode) return;
    if (!game.answered && !flying && /^[1-4]$/.test(e.key) && !$('question').classList.contains('hidden')) {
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
