"""Logo lab: draws several versions of the Atlasso logo so Boone can pick one.

Each version mixes a globe style with a rope style:
  globe: 'photo'   real NASA satellite photo, plain lighting
         'rich'    photo + mountain relief, ocean shine, blue atmosphere, stars
         'country' 'rich' + one country lit up in cyan, like in the game
  rope:  'smooth'  a clean shaded tube
         'twist'   a real 3-strand twisted rope
         'fiber'   twisted rope + fine fibers, a frayed tip and a whipped knot

Run:  python tools/logo_lab.py
Out:  assets/img/logo-options/*.png and compare.html (open it to compare)
"""
import json
import math
import os

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'assets', 'img', 'logo-options')
S = 4                     # draw 4x big, then shrink (smooth edges)
N = 256 * S               # canvas size while drawing
CX, CY, R = 124 * S, 140 * S, 68 * S       # globe
LOOP_C = (124 * S, 146 * S)                  # lasso loop centre
LOOP_A, LOOP_B, LOOP_ROT = 100 * S, 28 * S, math.radians(-20)
ROPE_W = 10 * S
LIGHT = np.array([-0.5, -0.55, 0.67])        # from the upper left (y points down)
LIGHT = LIGHT / np.linalg.norm(LIGHT)
VIEW_LAT, VIEW_LON = 20.0, 14.0              # Africa and Europe face us

TEX = np.asarray(Image.open(os.path.join(ROOT, 'assets/img/earth-blue-marble.jpg')).convert('RGB')).astype(np.float32) / 255
TOPO = np.asarray(Image.open(os.path.join(ROOT, 'assets/img/earth-topology.png')).convert('L')).astype(np.float32) / 255


def lin(c):  # sRGB -> linear light
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def srgb(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


def sample(img, lat, lon):
    """Bilinear lookup in a world map picture (lat/long rows)."""
    h, w = img.shape[:2]
    x = (lon + 180) / 360 * w - 0.5
    y = (90 - lat) / 180 * h - 0.5
    x0 = np.floor(x).astype(int); y0 = np.floor(y).astype(int)
    fx = x - x0; fy = y - y0
    x0 %= w; x1 = (x0 + 1) % w
    y0 = np.clip(y0, 0, h - 1); y1 = np.clip(y0 + 1, 0, h - 1)
    if img.ndim == 3:
        fx = fx[..., None]; fy = fy[..., None]
    return (img[y0, x0] * (1 - fx) * (1 - fy) + img[y0, x1] * fx * (1 - fy)
            + img[y1, x0] * (1 - fx) * fy + img[y1, x1] * fx * fy)


def view_axes():
    la, lo = math.radians(VIEW_LAT), math.radians(VIEW_LON)
    C = np.array([math.cos(la) * math.cos(lo), math.cos(la) * math.sin(lo), math.sin(la)])
    E = np.array([-math.sin(lo), math.cos(lo), 0.0])
    Nn = np.array([-math.sin(la) * math.cos(lo), -math.sin(la) * math.sin(lo), math.cos(la)])
    return C, E, Nn


def project(lat, lon):
    """World lat/lon -> canvas x, y and whether it faces us."""
    C, E, Nn = view_axes()
    la, lo = np.radians(lat), np.radians(lon)
    P = np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)], -1)
    return CX + R * (P @ E), CY - R * (P @ Nn), P @ C


# ---------- background ----------
def background(stars):
    img = np.zeros((N, N, 4), np.float32)
    y = np.linspace(0, 1, N)[:, None]
    top, bot = np.array([13, 26, 48]) / 255, np.array([3, 6, 14]) / 255
    img[..., :3] = top * (1 - y[..., None]) + bot * y[..., None]
    mask = Image.new('L', (N, N), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, N - 1, N - 1], radius=56 * S, fill=255)
    img[..., 3] = np.asarray(mask) / 255
    yy, xx = np.mgrid[0:N, 0:N]
    r = np.hypot(xx - CX, yy - CY) / R
    glow = np.clip(1 - (r - 1) / 0.5, 0, 1) ** 2 * (r > 0.95) * 0.35
    img[..., :3] += glow[..., None] * np.array([34, 230, 255]) / 255 * 0.6
    if stars:
        rng = np.random.default_rng(7)
        layer = Image.new('L', (N, N), 0)
        dr = ImageDraw.Draw(layer)
        for _ in range(45):
            x, y0 = rng.integers(8 * S, N - 8 * S, 2)
            if math.hypot(x - CX, y0 - CY) < R * 1.3:
                continue
            rad = rng.uniform(0.35, 1.0) * S
            dr.ellipse([x - rad, y0 - rad, x + rad, y0 + rad], fill=int(rng.uniform(90, 230)))
        st = np.asarray(layer.filter(ImageFilter.GaussianBlur(0.6 * S))).astype(np.float32) / 255
        img[..., :3] = np.maximum(img[..., :3], st[..., None] * np.array([0.85, 0.92, 1.0]))
    return img


# ---------- globe ----------
def globe(img, rich, country=None):
    yy, xx = np.mgrid[0:N, 0:N].astype(np.float32)
    u = (xx - CX) / R; v = -(yy - CY) / R
    rr = u * u + v * v
    inside = rr <= 1.0
    z = np.sqrt(np.clip(1 - rr, 0, 1))
    C, E, Nn = view_axes()
    P = u[..., None] * E + v[..., None] * Nn + z[..., None] * C
    lat = np.degrees(np.arcsin(np.clip(P[..., 2], -1, 1)))
    lon = np.degrees(np.arctan2(P[..., 1], P[..., 0]))
    col = lin(sample(TEX, lat, lon))
    nrm = np.stack([u, -v, z], -1)            # screen space, y down
    if rich:
        h = sample(TOPO, lat, lon)
        gy, gx = np.gradient(h * inside)
        k = 26.0
        nrm = nrm + np.stack([-gx * k, -gy * k, np.zeros_like(gx)], -1)
        nrm /= np.linalg.norm(nrm, axis=-1, keepdims=True) + 1e-9
    d = np.clip(nrm @ LIGHT, 0, 1)
    shade = 0.14 + 1.05 * d
    out = col * shade[..., None]
    if rich:
        tc = sample(TEX, lat, lon)
        ocean = ((sample(TOPO, lat, lon) < 0.01) & (tc[..., 2] > tc[..., 0] + 0.08) & (tc[..., 2] > tc[..., 1])).astype(np.float32)
        H = LIGHT + np.array([0, 0, 1.0]); H /= np.linalg.norm(H)
        spec = np.clip(np.stack([u, -v, z], -1) @ H, 0, 1) ** 90 * 0.3 * ocean
        out += spec[..., None] * np.array([0.9, 0.95, 1.0])
        rim = (1 - z) ** 2.2 * 0.65
        out = out * (1 - rim[..., None]) + rim[..., None] * lin(np.array([90, 170, 255]) / 255) * (0.35 + d[..., None])
    else:
        rim = (1 - z) ** 3 * 0.35
        out = out * (1 - rim[..., None]) + rim[..., None] * lin(np.array([90, 170, 255]) / 255)
    rgb = srgb(out)
    # soft edge
    edge = np.clip((1 - np.sqrt(rr)) * R / 1.5 + 0.5, 0, 1)
    a = edge * inside
    img[..., :3] = img[..., :3] * (1 - a[..., None]) + rgb * a[..., None]
    # atmosphere halo outside the edge
    r = np.sqrt(rr)
    halo = np.clip(1 - (r - 1) / (0.09 if rich else 0.05), 0, 1) ** 2 * (r > 1) * (0.75 if rich else 0.45)
    img[..., :3] += halo[..., None] * np.array([90, 185, 255]) / 255
    if country:
        lit_country(img, country)
    # thin cyan rim, the game's colour
    ring = np.clip(1 - np.abs(r - 1) * R / (1.6 * S), 0, 1) * 0.9
    img[..., :3] = img[..., :3] * (1 - ring[..., None]) + ring[..., None] * np.array([34, 230, 255]) / 255


def lit_country(img, name):
    feats = json.load(open(os.path.join(ROOT, 'assets/data/ne_50m.geojson'), encoding='utf-8'))['features']
    f = next(f for f in feats if f['properties']['ADMIN'] == name)
    g = f['geometry']
    polys = g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]
    layer = Image.new('RGBA', (N, N), (0, 0, 0, 0))
    dr = ImageDraw.Draw(layer)
    for poly in polys:
        ring = np.array(poly[0])
        x, y, vis = project(ring[:, 1], ring[:, 0])
        if vis.min() < 0:
            continue
        pts = list(zip(x.tolist(), y.tolist()))
        dr.polygon(pts, fill=(34, 230, 255, 120))
        dr.line(pts + [pts[0]], fill=(170, 248, 255, 255), width=int(2.2 * S), joint='curve')
    over(img, np.asarray(layer).astype(np.float32) / 255)


def over(img, layer):
    a = layer[..., 3:4]
    img[..., :3] = img[..., :3] * (1 - a) + layer[..., :3] * a


# ---------- rope ----------
def loop_pts(t0, t1, n=500):
    t = np.linspace(t0, t1, n)
    x, y = LOOP_A * np.cos(t), LOOP_B * np.sin(t)
    c, s = math.cos(LOOP_ROT), math.sin(LOOP_ROT)
    return np.stack([LOOP_C[0] + x * c - y * s, LOOP_C[1] + x * s + y * c], -1)


def bezier(p0, p1, p2, p3, n=200):
    t = np.linspace(0, 1, n)[:, None]
    p0, p1, p2, p3 = (np.array(p, float) for p in (p0, p1, p2, p3))
    return (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t ** 2 * p2 + t ** 3 * p3


def tail_pts():
    start = loop_pts(0, 0, 1)[0] / S
    a = bezier(start, (238, 92), (236, 60), (214, 47))
    b = bezier((214, 47), (197, 37), (198, 23), (214, 21))
    return np.vstack([a, b[1:]]) * S


def rope(img, pts, style, width=ROPE_W, s0=0.0, cap_end=None, shadow_on_globe=False):
    """Draw a rope along a polyline with per-pixel shading."""
    seg_a, seg_b = pts[:-1], pts[1:]
    seg = seg_b - seg_a
    seg_len = np.linalg.norm(seg, axis=1)
    cum = np.concatenate([[0], np.cumsum(seg_len)]) + s0
    hw = width / 2
    best = np.full((N, N), np.inf, np.float32)
    S_ = np.zeros((N, N), np.float32); D_ = np.zeros((N, N), np.float32)
    TX = np.zeros((N, N), np.float32); TY = np.zeros((N, N), np.float32)
    for i in range(len(seg)):
        ax, ay = seg_a[i]; dx, dy = seg[i]; L = seg_len[i]
        if L < 1e-6:
            continue
        x0 = int(max(0, min(ax, ax + dx) - hw - 2)); x1 = int(min(N, max(ax, ax + dx) + hw + 3))
        y0 = int(max(0, min(ay, ay + dy) - hw - 2)); y1 = int(min(N, max(ay, ay + dy) + hw + 3))
        if x0 >= x1 or y0 >= y1:
            continue
        yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
        px, py = xx - ax, yy - ay
        t = np.clip((px * dx + py * dy) / (L * L), 0, 1)
        qx, qy = px - t * dx, py - t * dy
        dist = np.hypot(qx, qy)
        win = dist < best[y0:y1, x0:x1]
        best[y0:y1, x0:x1][win] = dist[win]
        S_[y0:y1, x0:x1][win] = (cum[i] + t * L)[win]
        sign = np.sign(dx * py - dy * px)
        D_[y0:y1, x0:x1][win] = (dist * sign)[win]
        TX[y0:y1, x0:x1][win] = dx / L; TY[y0:y1, x0:x1][win] = dy / L
    m = best < hw + 2
    q = np.clip(D_ / hw, -1, 1)
    nx, ny = -TY, TX                       # left normal
    nz = np.sqrt(np.clip(1 - q * q, 0, 1))
    nrm = np.stack([nx * q, ny * q, nz], -1)
    base = lin(np.array([214, 168, 100]) / 255)
    if style == 'smooth':
        groove = np.ones_like(q)
    else:
        # 3-strand rope: strands run on a slant around the rope
        pitch = width * 1.05
        phase = (S_ + D_ * 1.25) / pitch
        f = phase - np.floor(phase)
        bump = np.sin(np.pi * f)
        tilt = np.cos(np.pi * f) * 0.85
        sx, sy = TX * 0.62 + nx * -0.78, TY * 0.62 + ny * -0.78     # across the strand
        nrm = nrm + np.stack([sx * tilt, sy * tilt, np.zeros_like(tilt)], -1)
        groove = 0.45 + 0.55 * bump ** 0.6
        if style == 'fiber':
            fib = (S_ * 0.62 - D_ * 0.78) / (0.9 * S)
            noise = np.sin(fib * 2.1) * 0.5 + np.sin(fib * 5.3 + phase * 3) * 0.5
            groove *= 0.9 + 0.1 * noise
            strand = np.floor(phase).astype(int) % 3
            tint = np.choose(strand, [1.0, 0.93, 1.06])
            groove *= tint
    nrm /= np.linalg.norm(nrm, axis=-1, keepdims=True) + 1e-9
    d = np.clip(nrm @ LIGHT, 0, 1)
    H = LIGHT + np.array([0, 0, 1.0]); H /= np.linalg.norm(H)
    spec = np.clip(nrm @ H, 0, 1) ** 24 * (0.25 if style == 'smooth' else 0.18)
    col = base * (0.16 + 0.95 * d)[..., None] * groove[..., None] + spec[..., None]
    rgb = srgb(col)
    alpha = np.clip((hw - best) / 1.2 + 0.5, 0, 1) * m
    if cap_end is not None and style == 'fiber':
        # frayed tip: fibres splay out past the end
        pass
    if shadow_on_globe:
        sh = Image.fromarray((alpha * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(3 * S))
        sh = np.roll(np.asarray(sh).astype(np.float32) / 255, (5 * S, 3 * S), (0, 1))
        yy, xx = np.mgrid[0:N, 0:N]
        on_globe = (np.hypot(xx - CX, yy - CY) < R)
        img[..., :3] *= (1 - 0.5 * sh * on_globe)[..., None]
    img[..., :3] = img[..., :3] * (1 - alpha[..., None]) + rgb * alpha[..., None]


def frayed_tip(img, pts):
    """Little fibres splaying out of the rope's end."""
    end, prev = pts[-1], pts[-6]
    t = (end - prev) / np.linalg.norm(end - prev)
    n = np.array([-t[1], t[0]])
    layer = Image.new('RGBA', (N, N), (0, 0, 0, 0))
    dr = ImageDraw.Draw(layer)
    rng = np.random.default_rng(3)
    for k in range(14):
        off = (k / 13 - 0.5) * ROPE_W * 0.8
        start = end + n * off - t * 2 * S
        ang = (k / 13 - 0.5) * 1.1 + rng.normal(0, 0.12)
        dirv = t * math.cos(ang) + n * math.sin(ang)
        tip = start + dirv * rng.uniform(4, 8) * S
        c = tuple(int(v) for v in rng.uniform(0.75, 1.0) * np.array([236, 200, 140])) + (230,)
        dr.line([tuple(start), tuple(tip)], fill=c, width=int(0.9 * S))
    over(img, np.asarray(layer).astype(np.float32) / 255)


def wraps(img, style, count):
    """The knot: a few turns of rope wrapped across the loop where the tail leaves it."""
    p = loop_pts(0, 0, 1)[0]
    tdir = loop_pts(0.0, 0.08, 2); tv = tdir[1] - tdir[0]; tv /= np.linalg.norm(tv)
    nv = np.array([-tv[1], tv[0]])
    for k in range(count):
        c = p - tv * (k - (count - 1) / 2) * ROPE_W * 0.62 - tv * 6 * S
        a = c - nv * ROPE_W * 0.85; b = c + nv * ROPE_W * 0.85
        rope(img, np.linspace(a, b, 12), 'smooth' if style == 'smooth' else 'twist', width=ROPE_W * 0.62)


def make(globe_style, rope_style):
    img = background(stars=globe_style not in ('photo', 'photo-country'))
    rope(img, loop_pts(math.pi, 2 * math.pi), rope_style)                       # back of the loop
    globe(img, rich=globe_style not in ('photo', 'photo-country'),
          country='Egypt' if globe_style in ('country', 'photo-country') else None)
    tail = tail_pts()
    rope(img, loop_pts(0, math.pi), rope_style, shadow_on_globe=True)           # front of the loop
    rope(img, tail, rope_style, s0=3.0 * S)
    if rope_style == 'fiber':
        frayed_tip(img, tail)
    wraps(img, rope_style, 3 if rope_style == 'fiber' else 2)
    out = Image.fromarray((np.clip(img, 0, 1) * 255).astype(np.uint8), 'RGBA')
    return out.resize((512, 512), Image.LANCZOS)


VERSIONS = [
    ('A', 'photo', 'smooth', 'Satellite globe, smooth rope'),
    ('B', 'photo', 'twist', 'Satellite globe, twisted rope'),
    ('C', 'rich', 'twist', 'Detailed globe (mountains, ocean shine, sky glow, stars), twisted rope'),
    ('D', 'rich', 'fiber', 'Detailed globe, most detailed rope (fibres, frayed tip, wrapped knot)'),
    ('E', 'country', 'fiber', 'Detailed globe with a country lit up like in the game, most detailed rope'),
    ('F', 'photo-country', 'fiber', 'Satellite globe with a country lit up, most detailed rope'),
]

if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    for key, g, r, label in VERSIONS:
        im = make(g, r)
        im.save(os.path.join(OUT, f'{key}.png'))
        print('made', key, label)
