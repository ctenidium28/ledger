"""python -m unittest discover -s tests"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build
from article_graph import COLORS, references, sync


def empty():
    return dict(version=2, nodes=[], groups=[], edges=[], deleted=[])


def article(title, genre=(), links=()):
    return dict(title=title, genre=genre, links=links)


def coords(graph):
    return {n["article"]: (n["x"], n["y"]) for n in graph["nodes"] if "article" in n}


class GraphTest(unittest.TestCase):
    def test_urls(self):
        self.assertEqual(references("""
[a](https://github.com/ctenidium28/ledger/blob/main/content/ledger/a.md)
[b](https://ctenidium28.github.io/ledger/index.html#/article/notes/%E6%9C%AC)
[c](#/article/resources/c)
[d](https://raw.githubusercontent.com/ctenidium28/ledger/main/content/ledger/d.md)

<!-- [comment](#/article/ledger/missing) -->
`[code](#/article/ledger/missing)`
[external](https://example.org/#/article/notes/other)

```mermaid
[no](#/article/ledger/missing)
```
"""), {"ledger/a", "notes/本", "resources/c", "ledger/d"})

    def test_sync(self):
        items = {"ledger/a": article("同名", ["親","子"], ["notes/b", "notes/b", "ledger/a"]),
                 "notes/b": article("同名", ["親","子"], ["ledger/a"])}
        g = sync(empty(), items, initial=True)
        a, b = g["nodes"]
        self.assertEqual([a["color"], b["color"]], ["#56D364", "#58A6FF"])
        self.assertEqual(len(g["groups"]), 2)
        self.assertEqual(g["groups"][1]["parentId"], g["groups"][0]["id"])
        self.assertEqual([(e["from"], e["to"], e["type"]) for e in g["edges"]],
                         [(a["id"], b["id"], "directed"), (b["id"], a["id"], "directed")])
        a.update(x=-512.25, y=0, color="#abcdef", customLabel=True, label="手動", customGroup=True)
        before = coords(g)
        items["ledger/a"] = article("変更", ["別"])
        items["notes/b"] = article("新題", ["別"])
        items["resources/c"] = article("資料", ["別"], ["ledger/a"])
        g["edges"][0].update(custom=True, label="残す")
        sync(g, items)
        self.assertEqual(g["nodes"][-1]["color"], "#FFA657")
        self.assertLessEqual(before.items(), coords(g).items())
        self.assertEqual((a["label"], a["color"], b["label"]), ("手動", "#abcdef", "新題"))
        self.assertIn(a["id"], next(group["nodeIds"] for group in g["groups"] if group["name"]=="子"))
        self.assertEqual([e["label"] for e in g["edges"]], ["残す",""])
        g["deleted"].append(g["edges"].pop()["id"])
        del items["notes/b"]
        sync(g, items)
        self.assertTrue(b["missing"])
        self.assertEqual(len(g["edges"]), 1)
        removed = next(group for group in g["groups"] if group["name"] == "別")
        g["groups"].remove(removed)
        g["deleted"].extend([g["nodes"].pop()["id"], removed["id"]])
        items["notes/b"] = article("復帰", ["別"])
        sync(g, items)
        self.assertEqual(len(g["nodes"]), 2)
        self.assertNotIn("別", [group["name"] for group in g["groups"]])

    def test_history(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(build, "ROOT", Path(tmp)):
            root = Path(tmp)
            def git(*args):
                subprocess.run(["git", *args], cwd=root, check=True)
            def commit():
                git("add", "content")
                git("-c","user.name=Test","-c","user.email=test@example.org","commit","-qm","snapshot")
            git("init","-q")
            for section in COLORS:
                (root/"content"/section).mkdir(parents=True)
            graph = sync(empty(), {"ledger/a":article("A")}, initial=True)
            (root/"content/graph.json").write_text(json.dumps(graph))
            (root/"content/ledger/a.md").write_text("---\ntitle: A\n---\n")
            commit()
            path = root/"content/notes/本.md"
            path.write_text("---\ntitle: 追加\n---\n[A](#/article/ledger/a)")
            commit()
            before = json.loads(json.dumps(graph))
            build.replay_additions(before)
            self.assertEqual(len(before["nodes"]),2)
            path.write_text("---\ntitle: 長い題名に変更\ngenre: 親/子\n---\n")
            (root/"content/ledger/0.md").write_text("---\ntitle: 先に並ぶ記事\n---\n")
            commit()
            build.replay_additions(graph)
            self.assertEqual(len(graph["nodes"]),3)
            self.assertLessEqual(coords(before).items(),coords(graph).items())
            self.assertFalse(graph["edges"])
