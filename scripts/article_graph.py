"""記事からの差分同期。配置済みの座標には書き込まない。"""
from __future__ import annotations

import hashlib
import math
import re
import unicodedata
from collections import defaultdict
from html.parser import HTMLParser
from urllib.parse import unquote, urljoin, urlsplit

from markdown_it import MarkdownIt

COLORS = {"ledger": "#56D364", "notes": "#58A6FF", "resources": "#FFA657"}
BASE = "https://ctenidium28.github.io/ledger/"
MARKDOWN = MarkdownIt("commonmark").enable(["table", "strikethrough"])


class Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []
        self.code = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("pre", "code"):
            self.code += 1
        elif not self.code and tag == "a":
            self.urls.append(dict(attrs).get("href"))

    def handle_endtag(self, tag):
        if tag in ("pre", "code"):
            self.code = max(0, self.code - 1)


def article_key(href):
    """app.js の resolveArticleReference と同じ URL 形式。"""
    if not href:
        return None
    try:
        url = urlsplit(urljoin(BASE, href))
    except ValueError:
        return None
    if url.scheme not in ("http", "https"):
        return None
    if url.hostname in ("github.com", "raw.githubusercontent.com"):
        prefix = "/ctenidium28/ledger/" + ("blob/" if url.hostname == "github.com" else "")
        match = re.fullmatch(prefix + r"[^/]+/content/((?:notes|ledger|resources)/[^/]+)\.md", url.path)
    elif url.scheme == "https" and url.netloc == "ctenidium28.github.io" and url.path in (
        "/ledger", "/ledger/", "/ledger/index.html"
    ):
        match = re.fullmatch(r"/article/((?:notes|ledger|resources)/[^/?#]+)/?", url.fragment)
    else:
        return None
    return unquote(match[1]) if match else None


def references(body):
    parser = Links()
    parser.feed(MARKDOWN.render(body))
    return {key for url in parser.urls if (key := article_key(url))}


def ident(prefix, value):
    return prefix + "-" + hashlib.sha256(value.encode()).hexdigest()[:24]


def width(text, size=21):
    units = sum(1 if unicodedata.east_asian_width(c) in "WFA" else 0.68 for c in text)
    return math.ceil(units * size) + 32


def node_box(n):
    size = round(12 + (n["size"] - 80) * 28 / 220)
    w, h = width(n["label"], size) / 2, size * 0.7 + 5
    return (n["x"] - w, n["y"] - h, n["x"] + w, n["y"] + h)


def bounds(boxes, padding=0):
    return (min(b[0] for b in boxes) - padding, min(b[1] for b in boxes) - padding,
            max(b[2] for b in boxes) + padding, max(b[3] for b in boxes) + padding)


def overlaps(a, b, gap=0):
    return a[0] < b[2]+gap and b[0] < a[2]+gap and a[1] < b[3]+gap and b[1] < a[3]+gap


def group_boxes(groups, boxes):
    result = {}
    for g in reversed(groups):  # 親から子の順で保存する
        parts = [boxes[i] for i in g["nodeIds"] if i in boxes]
        parts.extend(result[h["id"]] for h in groups if h.get("parentId") == g["id"] and h["id"] in result)
        if parts:
            x, y, r, b = bounds(parts, 30)
            result[g["id"]] = (x, y-18, max(r, x+width(g["name"], 17)), b)
    return result


def initial_layout(groups, nodes, neighbors):
    """子グループと記事を矩形として詰める。接続先の多い隣接要素を優先。"""
    membership = {i: g["id"] for g in groups for i in g["nodeIds"]}

    def pack(parent):
        tiles = []
        for g in groups:
            if g.get("parentId") == parent:
                w, h, inside = pack(g["id"])
                tiles.append((max(w+80, width(g["name"], 17)), h+100,
                              {i: (x+40, y+60) for i, (x, y) in inside.items()}))
        for i, n in nodes.items():
            if membership.get(i) == parent:
                w = width(n["label"]) + 46
                tiles.append((w, 82, {i: (w//2, 41)}))
        points, w, y, prev = {}, 0, 0, set()
        limit = math.sqrt(sum(a*b for a, b, _ in tiles) * (1.65 if parent is None else 1.1))
        shelves = []
        while tiles:
            def rank(tile):
                adjacent = set().union(*(neighbors[i] for i in tile[2]))
                return len(adjacent & prev), len(adjacent), tile[1], tile[0]
            tile = max(tiles, key=rank)
            tiles.remove(tile)
            tw, th, inside = tile
            prev = set(inside)
            if not shelves or shelves[-1][0] + tw > limit:
                shelves.append([0, 0, []])
            shelf = shelves[-1]
            shelf[2].append((shelf[0], th, inside))
            shelf[0] += tw
            shelf[1] = max(shelf[1], th)
        for row_w, row_h, row in shelves:
            for left, th, inside in row:
                for i, (x, z) in inside.items():
                    points[i] = (left + x, y + z + (row_h-th)//2)
            y += row_h
            w = max(w, row_w)
        return w, y, points

    for i, (x, y) in pack(None)[2].items():
        nodes[i].update(x=x, y=y)


def crosses(a, b, c, d):
    def side(p, q, r):
        return (q[0]-p[0])*(r[1]-p[1]) - (q[1]-p[1])*(r[0]-p[0])
    return side(a,b,c)*side(a,b,d) < 0 and side(c,d,a)*side(c,d,b) < 0


def place_one(n, groups, placed, neighbors, edges):
    boxes = {i: node_box(p) for i, p in placed.items()}
    frames = group_boxes(groups, boxes)
    group = next((g for g in groups if n["id"] in g["nodeIds"]), None)
    family = []
    while group:
        family.append(group["id"])
        group = next((g for g in groups if g["id"] == group.get("parentId")), None)
    frame = next((frames[i] for i in family if i in frames), None)
    linked = [placed[i] for i in sorted(neighbors[n["id"]]) if i in placed]
    segments = []
    for edge in edges:
        if edge["from"] in placed and edge["to"] in placed:
            points = [placed[edge["from"]], *edge["waypoints"], placed[edge["to"]]]
            route = [(p["x"], p["y"]) for p in points]
            segments.extend(zip(route, route[1:]))
    if frame:
        cx, cy = (frame[0]+frame[2])/2, (frame[1]+frame[3])/2
    else:
        anchors = linked or list(placed.values())
        cx, cy = (sum(p[k] for p in anchors)/len(anchors) if anchors else 0 for k in ("x", "y"))
    others = [b for i, b in frames.items() if i not in family]
    titles = [(x, y, r, y+42) for x, y, r, _ in frames.values()]
    best = None
    half = width(n["label"])/2
    for radius in range(1, 22):
        for j in range(24):
            angle = j * math.pi / 12
            x = round(cx + radius * 82 * math.cos(angle))
            y = round(cy + radius * 68 * math.sin(angle))
            box = (x-half, y-22, x+half, y+22)
            if any(overlaps(box, b, 15) for b in boxes.values()):
                continue
            region = bounds([box], 38 if family else 0)
            if frame:
                region = bounds([frame, region])
            collisions = sum(overlaps(region, b) for b in others) + sum(overlaps(box, b) for b in titles)
            length = sum(math.hypot(p["x"]-x, p["y"]-y) for p in linked)
            crossings = sum(crosses((x,y), (p["x"],p["y"]), a, b)
                            for p in linked for a, b in segments)
            score = (collisions, 70*crossings + math.hypot(cx-x, cy-y) + length/max(len(linked), 1)
                     + (region[2]-region[0]+region[3]-region[1])*0.5, x, y)
            if best is None or score < best:
                best = score
        if radius >= 6 and best and not best[0]:
            break
    # 空きがない場合も、既存の座標は固定して外側へ追加する。
    if best:
        n.update(x=best[2], y=best[3])
    else:
        n.update(x=max(b[2] for b in boxes.values()) + half + 100, y=cy)


def sync(graph, articles, *, initial=False):
    if graph.get("version") != 2:
        raise ValueError("グラフ原本の形式が不正です")
    if not all(isinstance(graph.get(k), list) for k in ("nodes", "edges", "groups", "deleted")):
        raise ValueError("グラフ原本の配列が不正です")
    fixed = {n["id"]: (n["x"], n["y"]) for n in graph["nodes"]}
    blocked = set(graph["deleted"])
    nodes = {n["id"]: n for n in graph["nodes"]}
    groups = {g["id"]: g for g in graph["groups"]}
    edges = {e["id"]: e for e in graph["edges"]}
    if any(len(graph[k]) != len(items) for k, items in (("nodes", nodes), ("groups", groups), ("edges", edges))):
        raise ValueError("グラフのIDが重複しています")
    for n in nodes.values():
        if n.get("article"):
            n["missing"] = n["article"] not in articles
    active = {}
    for key, entry in sorted(articles.items()):
        i = ident("a", key)
        if i in blocked:
            continue
        active[key] = i
        n = nodes.setdefault(i, dict(id=i, article=key, size=150, description="", missing=False,
                                     color=COLORS[key.split("/")[0]]))
        if not n.get("customLabel"):
            n["label"] = entry["title"]
        if n.get("customGroup"):
            continue
        for g in groups.values():
            if g.get("path") and i in g["nodeIds"]:
                g["nodeIds"].remove(i)
        parent = None
        for depth, name in enumerate(entry["genre"], 1):
            path = "/".join(entry["genre"][:depth])
            gid = ident("g", path)
            if gid in blocked:
                continue
            group = groups.setdefault(gid, dict(id=gid, path=path, name=name, nodeIds=[], color="#758BB3"))
            group["parentId"] = parent
            parent = gid
        if parent:
            groups[parent]["nodeIds"].append(i)

    # 整理済みの親は、子グループだけを含む場合にも残す。
    def depth(g):
        visited = set()
        while g.get("parentId") in groups:
            if g["id"] in visited:
                raise ValueError("グループが循環しています")
            visited.add(g["id"])
            g = groups[g["parentId"]]
        return len(visited)

    ordered = sorted(groups.values(), key=depth)
    keep = set()
    for g in reversed(ordered):
        if g["nodeIds"] or g["id"] in keep or g.get("custom"):
            keep.update((g["id"], g.get("parentId")))
    graph["groups"] = [g for g in ordered if g["id"] in keep]
    wanted = set()
    for key, source in active.items():
        for target in sorted(articles[key]["links"]):
            if target == key or target not in active:
                continue
            dest = active[target]
            eid = ident("r", source + "/" + dest)
            if eid not in blocked:
                wanted.add(eid)
                edges.setdefault(eid, {"id": eid, "from": source, "to": dest, "type": "directed",
                                       "label": "", "waypoints": [], "auto": True})
    graph["edges"] = [e for i, e in edges.items() if not e.get("auto") or i in wanted or e.get("custom")]
    neighbors = defaultdict(set)
    for e in graph["edges"]:
        neighbors[e["from"]].add(e["to"])
        neighbors[e["to"]].add(e["from"])
    if initial and not fixed:
        initial_layout(graph["groups"], nodes, neighbors)
    else:
        placed = {i: nodes[i] for i in fixed}
        for i, n in nodes.items():
            if i not in fixed:
                place_one(n, graph["groups"], placed, neighbors, graph["edges"])
                placed[i] = n
    graph["nodes"] = list(nodes.values())
    for i, xy in fixed.items():
        if (nodes[i]["x"], nodes[i]["y"]) != xy:
            raise ValueError(f"既存座標の変更を検出: {i}")
    return graph
