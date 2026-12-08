"""Builds assets/data/meta.json from the Natural Earth borders file.

For every playable country it works out: where to point the camera,
how far to zoom, its size, its region, and which countries touch it.
Run:  python tools/build_data.py
"""
import json
import math
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "assets", "data", "ne_50m.geojson")
OUT = os.path.join(ROOT, "assets", "data", "meta.json")

# 193 UN members + Vatican + Palestine + Taiwan + Kosovo = 197
PLAYABLE = """ZWE ZMB YEM VNM VEN VAT VUT UZB URY FSM MHL USA GBR ARE UKR UGA TKM TUR
TUN TTO TON TGO TLS THA TZA TJK TWN SYR CHE SWE SWZ SUR SDS SDN LKA ESP KOR ZAF
SOM SLB SVK SVN SGP SLE SYC SRB SEN SAU STP SMR WSM VCT LCA KNA RWA RUS ROU QAT
PRT POL PHL PER PRY PNG PAN PLW PAK OMN NOR PRK NGA NER NIC NZL NLD NPL NRU NAM
MOZ MAR MNE MNG MDA MCO MEX MUS MRT MLT MLI MDV MYS MWI MDG MKD LUX LTU LIE LBY
LBR LSO LBN LVA LAO KGZ KWT KOS KIR KEN KAZ JOR JPN JAM ITA ISR PSX IRL IRQ IRN
IDN IND ISL HUN HND HTI GUY GNB GIN GTM GRD GRC GHA DEU GEO GMB GAB FRA FIN FJI
ETH EST ERI GNQ SLV EGY ECU DOM DMA DJI DNK CZE CYP CUB HRV CIV CRI COD COG COM
COL CHN CHL TCD CAF CPV CAN CMR KHM MMR BDI BFA BGR BRN BRA BWA BIH BOL BTN BEN
BLZ BEL BLR BRB BGD BHR BHS AZE AUT AUS ARM ARG ATG AGO AND DZA ALB AFG TUV""".split()

# Extra map pieces highlighted together with a country
EXTRA_PARTS = {"SOM": ["SOL"], "CYP": ["CYN"]}


def polygons(geom):
    if geom["type"] == "Polygon":
        return [geom["coordinates"]]
    return geom["coordinates"]


def wrap(lon, ref):
    d = lon - ref
    while d > 180:
        d -= 360
    while d < -180:
        d += 360
    return ref + d


def ring_area_km2(ring):
    # Spherical polygon area (good enough for comparing sizes)
    r = 6371.0
    total = 0.0
    for i in range(len(ring) - 1):
        lon1, lat1 = map(math.radians, ring[i])
        lon2, lat2 = map(math.radians, ring[i + 1])
        dl = lon2 - lon1
        if dl > math.pi:
            dl -= 2 * math.pi
        if dl < -math.pi:
            dl += 2 * math.pi
        total += dl * (2 + math.sin(lat1) + math.sin(lat2))
    return abs(total * r * r / 2.0)


def great_circle_deg(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    c = math.sin(p1) * math.sin(p2) + math.cos(p1) * math.cos(p2) * math.cos(dl)
    return math.degrees(math.acos(max(-1, min(1, c))))


def main():
    data = json.load(open(SRC, encoding="utf-8"))
    by_code = {f["properties"]["ADM0_A3"]: f for f in data["features"]}
    missing = [c for c in PLAYABLE if c not in by_code]
    assert not missing, missing
    assert len(PLAYABLE) == 197, len(PLAYABLE)

    # Vertex index: countries sharing a border share exact vertices
    vertex_owner = {}
    for code, f in by_code.items():
        for poly in polygons(f["geometry"]):
            for ring in poly:
                for lon, lat in ring:
                    key = (round(lon, 3), round(lat, 3))
                    vertex_owner.setdefault(key, set()).add(code)
    touching = {c: set() for c in by_code}
    for owners in vertex_owner.values():
        if len(owners) > 1:
            for a in owners:
                touching[a] |= owners - {a}
    # Treat the extra parts as the main country
    part_of = {p: main for main, parts in EXTRA_PARTS.items() for p in parts}

    meta = {}
    for code in PLAYABLE:
        p = by_code[code]["properties"]
        lat, lon = p["LABEL_Y"], p["LABEL_X"]
        area = 0.0
        min_lat = min_lon = 999
        max_lat = max_lon = -999
        pieces = [poly for c in [code] + EXTRA_PARTS.get(code, [])
                  for poly in polygons(by_code[c]["geometry"])]
        biggest = max(ring_area_km2(poly[0]) for poly in pieces)
        for poly in pieces:
            if True:
                a = ring_area_km2(poly[0])
                area += a
                pts = poly[0]
                clat = sum(q[1] for q in pts) / len(pts)
                clon = wrap(sum(q[0] for q in pts) / len(pts), lon)
                # Only use nearby pieces for the camera box
                # (skip far-away islands like French Guiana or Hawaii)
                far = great_circle_deg(lat, lon, clat, clon)
                if far > 25 or (far > 8 and a < biggest * 0.25):
                    continue
                for qlon, qlat in pts:
                    qlon = wrap(qlon, lon)
                    min_lat, max_lat = min(min_lat, qlat), max(max_lat, qlat)
                    min_lon, max_lon = max(min(min_lon, qlon), -1e9), max(max_lon, qlon)
        if min_lat == 999:
            min_lat = max_lat = lat
            min_lon = max_lon = lon
        span = max(max_lat - min_lat,
                   (max_lon - min_lon) * math.cos(math.radians((min_lat + max_lat) / 2)))
        neighbors = set()
        for c in [code] + EXTRA_PARTS.get(code, []):
            for n in touching[c]:
                n = part_of.get(n, n)
                nl = by_code[n]["properties"]
                if (n in PLAYABLE and n != code and
                        great_circle_deg(lat, lon, nl["LABEL_Y"], nl["LABEL_X"]) < 60):
                    neighbors.add(n)
        meta[code] = {
            "iso2": p["ISO_A2_EH"].lower() if code != "KOS" else "xk",
            "lat": round((min_lat + max_lat) / 2, 3) if span > 3 else lat,
            "lng": round(wrap((min_lon + max_lon) / 2, 0), 3) if span > 3 else lon,
            "span": round(span, 3),
            "area": round(area),
            "continent": p["CONTINENT"],
            "region": p["REGION_UN"],
            "subregion": p["SUBREGION"],
            "neighbors": sorted(neighbors),
            "parts": [code] + EXTRA_PARTS.get(code, []),
        }
    json.dump(meta, open(OUT, "w", encoding="utf-8"), indent=0)
    print("wrote", len(meta), "countries")
    for c in ["THA", "FRA", "USA", "RUS", "VAT", "FSM", "FJI", "SOM", "CHL"]:
        m = meta[c]
        print(c, m["lat"], m["lng"], m["span"], m["area"], m["neighbors"])


if __name__ == "__main__":
    main()
