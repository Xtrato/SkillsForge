#!/usr/bin/env python3
"""SkillForge — a small local web UI to browse, edit and map Agent Skills.

Skills are either folders containing a SKILL.md or standalone Markdown files
with YAML frontmatter (name + description), grouped in category folders.
Everything here is Python stdlib.
"""
from __future__ import annotations

import argparse
import bisect
import io
import json
import os
import re
import shutil
import sys
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

APP_DIR = os.path.dirname(os.path.realpath(__file__))
DEFAULT_CONFIG = os.path.join(APP_DIR, "config.json")
DEFAULT_SKILLS_DIR = "~/skills"
STATIC_DIR = os.path.join(APP_DIR, "static")
TRASH_DIR = os.path.join(APP_DIR, ".trash")
MAX_FILE_BYTES = 512 * 1024
MAX_SCAN_DEPTH = 5
SKIP_DIRS = {"__pycache__", "node_modules", ".git", ".hg", ".svn", ".venv", "venv", ".obsidian"}
LINK_KEYS = (
    "related_skills", "related", "calls", "uses", "depends_on",
    "dependencies", "next_skills", "child_skills", "required_skills", "preceded_by",
)
WRITE_LOCK = threading.Lock()
CONFIG: dict = {}
CONFIG_FILE = DEFAULT_CONFIG
MAX_IMPORT_BYTES = 200 * 1024 * 1024
EXPORT_SKIP_NAMES = {"__pycache__", ".git", ".trash", ".hub", ".locks"}

STATIC_ROUTES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}


class ApiError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


# --------------------------------------------------------------------------- #
# Config
# --------------------------------------------------------------------------- #

def load_config(path: str) -> dict:
    cfg = {"skills_dir": DEFAULT_SKILLS_DIR, "host": "0.0.0.0", "port": 80, "title": "SkillForge"}
    if os.path.isfile(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                cfg.update(raw)
        except (OSError, ValueError) as exc:
            sys.stderr.write(f"[skillforge] cannot read config {path}: {exc}\n")
            sys.exit(2)
    else:
        sys.stderr.write(f"[skillforge] config not found: {path}\n")
        sys.exit(2)
    raw_dir = str(cfg.get("skills_dir") or "").strip() or DEFAULT_SKILLS_DIR
    skills_dir = os.path.realpath(os.path.expanduser(raw_dir))
    if not os.path.isdir(skills_dir):
        try:
            os.makedirs(skills_dir, exist_ok=True)
        except OSError as exc:
            sys.stderr.write(f"[skillforge] skills_dir does not exist: {cfg.get('skills_dir')!r} ({exc})\n")
            sys.exit(2)
    cfg["skills_dir"] = skills_dir
    try:
        cfg["port"] = int(cfg.get("port") or 80)
    except (TypeError, ValueError):
        cfg["port"] = 80
    cfg["host"] = str(cfg.get("host") or "0.0.0.0")
    cfg["title"] = str(cfg.get("title") or "SkillForge")
    return cfg


# --------------------------------------------------------------------------- #
# Tiny YAML subset parser (frontmatter only)
# --------------------------------------------------------------------------- #

def _unquote(v: str) -> str:
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        return v[1:-1]
    return v


def _scalar(v: str):
    v = v.strip()
    if v == "":
        return ""
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        return v[1:-1]
    if v.startswith("[") and v.endswith("]"):
        inner = v[1:-1].strip()
        if not inner:
            return []
        return [_unquote(x) for x in inner.split(",") if x.strip()]
    low = v.lower()
    if low in ("true", "false"):
        return low == "true"
    if low in ("null", "~"):
        return None
    return v


def _tokenize_yaml(lines):
    tokens = []
    for raw in lines:
        if "\t" in raw[: len(raw) - len(raw.lstrip())]:
            raw = raw.replace("\t", "  ")
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        tokens.append((len(raw) - len(raw.lstrip(" ")), stripped))
    return tokens


def _yaml_block(tokens, i, indent):
    if i >= len(tokens):
        return "", i
    if tokens[i][1].startswith("- ") or tokens[i][1] == "-":
        arr = []
        while i < len(tokens) and tokens[i][0] == indent and (
            tokens[i][1].startswith("- ") or tokens[i][1] == "-"
        ):
            rest = tokens[i][1][2:].strip() if len(tokens[i][1]) > 1 else ""
            i += 1
            if rest == "":
                if i < len(tokens) and tokens[i][0] > indent:
                    val, i = _yaml_block(tokens, i, tokens[i][0])
                    arr.append(val)
                else:
                    arr.append("")
            elif ":" in rest and not rest.startswith(("'", '"')):
                k, _, v = rest.partition(":")
                item = {k.strip().strip("\"'"): _scalar(v)}
                while (
                    i < len(tokens)
                    and tokens[i][0] > indent
                    and ":" in tokens[i][1]
                    and not tokens[i][1].startswith("- ")
                ):
                    k2, _, v2 = tokens[i][1].partition(":")
                    item[k2.strip().strip("\"'")] = _scalar(v2)
                    i += 1
                arr.append(item)
            else:
                arr.append(_scalar(rest))
        return arr, i

    obj = {}
    while i < len(tokens) and tokens[i][0] == indent:
        line = tokens[i][1]
        if line.startswith("- ") or line == "-":
            break
        if ":" not in line:
            i += 1
            continue
        k, _, v = line.partition(":")
        k = k.strip().strip("\"'")
        v = v.strip()
        i += 1
        if v == "":
            if i < len(tokens) and tokens[i][0] > indent:
                val, i = _yaml_block(tokens, i, tokens[i][0])
                obj[k] = val
            elif i < len(tokens) and tokens[i][0] == indent and (
                tokens[i][1].startswith("- ") or tokens[i][1] == "-"
            ):
                val, i = _yaml_block(tokens, i, indent)
                obj[k] = val
            else:
                obj[k] = ""
        elif v in ("|", ">", "|-", ">-", "|+", ">+"):
            keep = []
            while i < len(tokens) and tokens[i][0] > indent:
                keep.append(tokens[i][1])
                i += 1
            obj[k] = ("\n" if v.startswith("|") else " ").join(keep)
        else:
            obj[k] = _scalar(v)
    return obj, i


def parse_yaml(text: str) -> dict:
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    tokens = _tokenize_yaml(lines)
    if not tokens:
        return {}
    base = tokens[0][0]
    val, _ = _yaml_block(tokens, 0, base)
    return val if isinstance(val, dict) else {}


def split_frontmatter(text: str):
    """Return (frontmatter_dict, body_text, body_first_line_number)."""
    if text.startswith("\ufeff"):
        text = text[1:]
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = text.split("\n")
    if not lines or lines[0].strip() != "---":
        return {}, text, 1
    end = None
    for i in range(1, len(lines)):
        if lines[i].strip() in ("---", "..."):
            end = i
            break
    if end is None:
        return {}, text, 1
    fm = parse_yaml("\n".join(lines[1:end]))
    return fm, "\n".join(lines[end + 1:]), end + 2


def _as_list(v):
    if isinstance(v, list):
        out = []
        for x in v:
            if isinstance(x, dict):
                x = x.get("name") or x.get("skill") or x.get("id") or ""
            if x is not None and str(x).strip():
                out.append(str(x).strip())
        return out
    if isinstance(v, str) and v.strip():
        return [x.strip() for x in v.split(",") if x.strip()]
    return []


def meta_from_parts(fm: dict, body: str, body_line: int, slug: str) -> dict:
    hermes = {}
    if isinstance(fm.get("metadata"), dict) and isinstance(fm["metadata"].get("hermes"), dict):
        hermes = fm["metadata"]["hermes"]
    links = []
    for src in (fm, hermes):
        for key in LINK_KEYS:
            for item in _as_list(src.get(key)):
                if item not in links:
                    links.append(item)
    tags = _as_list(fm.get("tags")) or _as_list(hermes.get("tags"))
    name = str(fm.get("name") or slug).strip() or slug
    desc = fm.get("description") or ""
    if not isinstance(desc, str):
        desc = str(desc)
    category = str(fm.get("category") or hermes.get("category") or "").strip().strip("/")
    return {
        "name": name,
        "description": " ".join(desc.split()),
        "version": str(fm.get("version") or ""),
        "tags": tags,
        "links": links,
        "category": category,
        "body": body,
        "body_line": body_line,
        "has_frontmatter": bool(fm),
    }


def extract_meta(text: str, slug: str) -> dict:
    fm, body, body_line = split_frontmatter(text)
    return meta_from_parts(fm, body, body_line, slug)


# --------------------------------------------------------------------------- #
# Skill scanning / graph
# --------------------------------------------------------------------------- #

def _read_text_raw(path: str, limit: int = MAX_FILE_BYTES * 4) -> str:
    with open(path, "rb") as f:
        data = f.read(limit)
    if b"\x00" in data[:2048]:
        raise ApiError(415, "Binary file.")
    return data.decode("utf-8", errors="replace")


def list_companion_files(root: str):
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root)
        depth = 0 if rel_dir == "." else rel_dir.count(os.sep) + 1
        dirnames[:] = sorted(
            d for d in dirnames if not d.startswith(".") and d not in SKIP_DIRS and d != "tooling" and depth < 3
        )
        for fn in sorted(filenames):
            if fn.startswith("."):
                continue
            if rel_dir == "." and fn == "SKILL.md":
                continue
            full = os.path.join(dirpath, fn)
            if not os.path.isfile(full) or os.path.islink(full):
                continue
            try:
                size = os.path.getsize(full)
            except OSError:
                continue
            if size > MAX_FILE_BYTES:
                continue
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            out.append({"path": rel, "size": size})
            if len(out) >= 80:
                return out
    return out


def is_flat_skill(text: str) -> bool:
    """True if this markdown file is a standalone skill file (frontmatter + name)."""
    fm, _, _ = split_frontmatter(text)
    return bool(fm and str(fm.get("name") or "").strip())


def _skill_record(skill_id, slug, meta, text, st, folder, base, path, kind, files):
    return {
        "id": skill_id,
        "slug": slug,
        "name": meta["name"],
        "description": meta["description"],
        "version": meta["version"],
        "tags": meta["tags"],
        "links": meta["links"],
        "folder": folder,
        "category": folder or os.path.basename(base),
        "path": path,
        "kind": kind,
        "mtime": int(st.st_mtime),
        "size": st.st_size,
        "lines": text.count("\n") + 1,
        "files": files,
        "has_frontmatter": meta["has_frontmatter"],
        "_body": meta["body"],
        "_body_line": meta["body_line"],
        "_text": text,
    }


def scan_skills():
    """Scan skills_dir for folder skills (dir/SKILL.md) and flat skill files (dir/name.md)."""
    base = CONFIG["skills_dir"]
    skills = []
    seen_ids = set()
    skill_root_rels = set()

    def inside_skill_root(rel_dir: str) -> bool:
        for rr in skill_root_rels:
            if rel_dir == rr or rel_dir.startswith(rr + "/"):
                return True
        return False

    for root, dirs, files in os.walk(base):
        rel = os.path.relpath(root, base).replace(os.sep, "/")
        depth = 0 if rel == "." else rel.count("/") + 1
        dirs[:] = sorted(
            d for d in dirs if not d.startswith(".") and d not in SKIP_DIRS and d != "tooling" and depth < MAX_SCAN_DEPTH
        )
        rel_ok = rel != "."

        # Folder skill: <skill-folder>/SKILL.md
        if rel_ok and "SKILL.md" in files and not inside_skill_root(rel):
            spath = os.path.join(root, "SKILL.md")
            if not os.path.islink(spath) and os.path.isfile(spath):
                try:
                    text = _read_text_raw(spath)
                    st = os.stat(spath)
                except (OSError, ApiError):
                    text = None
                if text is not None:
                    slug = os.path.basename(root)
                    meta = extract_meta(text, slug)
                    folder = rel.rsplit("/", 1)[0] if "/" in rel else ""
                    skill_root_rels.add(rel)
                    if rel not in seen_ids:
                        seen_ids.add(rel)
                        skills.append(
                            _skill_record(
                                rel, slug, meta, text, st, folder, base,
                                rel + "/SKILL.md", "dir", list_companion_files(root),
                            )
                        )
                    continue  # files in a skill folder are companions, not skills

        if inside_skill_root(rel):
            continue

        # Flat skills: markdown files (in any subfolder) with YAML frontmatter + name
        for fn in sorted(files):
            if not fn.endswith(".md") or fn == "SKILL.md" or fn.startswith("."):
                continue
            fpath = os.path.join(root, fn)
            if os.path.islink(fpath) or not os.path.isfile(fpath):
                continue
            slug = fn[:-3]
            if rel_ok:
                sibling_dir = os.path.join(root, slug)
                if os.path.isdir(sibling_dir) and os.path.isfile(os.path.join(sibling_dir, "SKILL.md")):
                    continue
                rel_file = rel + "/" + fn
                skill_id = rel + "/" + slug
                folder = rel
            else:
                rel_file = fn
                skill_id = slug
                folder = ""
            if skill_id in seen_ids:
                continue
            try:
                text = _read_text_raw(fpath)
                st = os.stat(fpath)
            except (OSError, ApiError):
                continue
            fm, body, body_line = split_frontmatter(text)
            if not fm or not str(fm.get("name") or "").strip():
                continue
            meta = meta_from_parts(fm, body, body_line, slug)
            seen_ids.add(skill_id)
            skills.append(
                _skill_record(skill_id, slug, meta, text, st, folder, base, rel_file, "file", [])
            )
    skills.sort(key=lambda s: (s["category"] == "", s["category"].lower(), s["name"].lower()))
    return skills


def _dedupe_occurrences(occs, limit=40):
    seen = set()
    out = []
    for o in occs:
        key = (o["line"], o["col"], o["end"])
        if key in seen:
            continue
        seen.add(key)
        out.append(o)
        if len(out) >= limit:
            break
    out.sort(key=lambda o: (o["line"], o["col"]))
    return out


def _scan_body_mentions(skills, lookup, pattern):
    """{(source_id, target_id): [occurrence, ...]} for skill names mentioned in bodies."""
    found = {}
    if not pattern:
        return found
    for s in skills:
        body = s.get("_body", "")
        if not body:
            continue
        base_line = s.get("_body_line", 1)
        starts = [0]
        for i, ch in enumerate(body):
            if ch == "\n":
                starts.append(i + 1)
        sid = s["id"]
        for m in pattern.finditer(body):
            tid = lookup.get(m.group(1).lower())
            if not tid or tid == sid:
                continue
            li = bisect.bisect_right(starts, m.start()) - 1
            line_end = starts[li + 1] - 1 if li + 1 < len(starts) else len(body)
            col = m.start() - starts[li]
            occ = {
                "line": base_line + li,
                "col": col,
                "end": col + (m.end() - m.start()),
                "text": body[starts[li]:line_end].strip()[:200],
            }
            found.setdefault((sid, tid), []).append(occ)
    return found


def _declared_occurrences(text, body_line, token):
    """Lines in the frontmatter that name a declared link target."""
    occs = []
    if not token:
        return occs
    fm_lines = text.split("\n")[: max(0, body_line - 1)]
    token_re = re.compile(r"(?<![A-Za-z0-9_-])" + re.escape(token) + r"(?![A-Za-z0-9_-])", re.IGNORECASE)
    for idx, ln in enumerate(fm_lines):
        for m in token_re.finditer(ln):
            occs.append({"line": idx + 1, "col": m.start(), "end": m.end(), "text": ln.strip()[:200]})
    return occs


def build_graph(skills):
    name_to_id = {}
    for s in skills:
        name_to_id.setdefault(s["name"].lower(), s["id"])
        name_to_id.setdefault(s["slug"].lower(), s["id"])

    nodes = [
        {
            "id": s["id"],
            "name": s["name"],
            "category": s["category"],
            "description": s["description"],
            "missing": False,
        }
        for s in skills
    ]
    seen_nodes = {n["id"] for n in nodes}
    edges = {}

    # Mentions of other skill names inside skill bodies.
    candidates = []
    for s in skills:
        for nm in {s["name"].lower(), s["slug"].lower()}:
            if len(nm) >= 3:
                candidates.append((nm, s["id"]))
    lookup = {}
    for nm, sid in candidates:
        lookup.setdefault(nm, sid)
    pattern = None
    if lookup:
        pattern = re.compile(
            r"(?<![A-Za-z0-9_-])("
            + "|".join(re.escape(n) for n in sorted(lookup, key=len, reverse=True))
            + r")(?![A-Za-z0-9_-])",
            re.IGNORECASE,
        )
    body_hits = _scan_body_mentions(skills, lookup, pattern)

    # Declared links (frontmatter) plus any body mentions for the same pair.
    for s in skills:
        sid = s["id"]
        for raw in s["links"]:
            t = raw.strip()
            if not t:
                continue
            tid = name_to_id.get(t.lower()) or name_to_id.get(re.sub(r"\s+", "-", t.lower()))
            if tid is None:
                gid = "ghost:" + t.lower()
                if gid not in seen_nodes:
                    seen_nodes.add(gid)
                    nodes.append({
                        "id": gid,
                        "name": t,
                        "category": "",
                        "description": "Declared link — no matching skill yet",
                        "missing": True,
                    })
                tid = gid
            if tid == sid:
                continue
            key = (sid, tid)
            entry = edges.setdefault(key, {"kind": "declared", "occurrences": []})
            entry["kind"] = "declared"
            entry["occurrences"].extend(_declared_occurrences(s.get("_text", ""), s.get("_body_line", 1), t))
            entry["occurrences"].extend(body_hits.pop(key, []))

    # Everything still left in body_hits is a mention-only link.
    for key, occs in body_hits.items():
        entry = edges.setdefault(key, {"kind": "mention", "occurrences": []})
        if entry["kind"] != "declared":
            entry["occurrences"].extend(occs)

    edge_list = []
    for (a, b), entry in edges.items():
        edge_list.append({
            "source": a,
            "target": b,
            "kind": entry["kind"],
            "occurrences": _dedupe_occurrences(entry["occurrences"]),
        })
    return {"nodes": nodes, "edges": edge_list}


def public_skill(s):
    return {k: v for k, v in s.items() if not k.startswith("_")}


def list_payload():
    skills = scan_skills()
    graph = build_graph(skills)
    metas = [public_skill(s) for s in skills]
    cats = sorted({s["category"] for s in metas if s["category"]})
    return {
        "title": CONFIG.get("title", "SkillForge"),
        "skills_dir": CONFIG["skills_dir"],
        "skills": metas,
        "graph": graph,
        "categories": cats,
    }


# --------------------------------------------------------------------------- #
# Filesystem helpers
# --------------------------------------------------------------------------- #

def _split_skill_id(skill_id: str) -> list:
    sid = str(skill_id or "")
    if not sid or sid.startswith("/") or "\\" in sid:
        raise ApiError(400, "Invalid skill id.")
    parts = sid.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise ApiError(400, "Invalid skill id.")
    return parts


def resolve_skill(skill_id: str) -> dict:
    """Resolve a skill id to a folder skill (dir/SKILL.md) or a flat file skill (name.md)."""
    parts = _split_skill_id(skill_id)
    base = CONFIG["skills_dir"]
    d = os.path.realpath(os.path.join(base, *parts))
    if d.startswith(base + os.sep) and os.path.isdir(d):
        sp = os.path.join(d, "SKILL.md")
        if os.path.isfile(sp) and not os.path.islink(sp):
            return {"id": skill_id, "kind": "dir", "dir": d, "main_path": sp, "main_file": "SKILL.md"}
    f = os.path.realpath(os.path.join(base, *parts) + ".md")
    if f.startswith(base + os.sep) and os.path.isfile(f) and not os.path.islink(f):
        try:
            text = _read_text_raw(f)
        except (OSError, ApiError):
            text = ""
        if is_flat_skill(text):
            return {"id": skill_id, "kind": "file", "dir": os.path.dirname(f), "main_path": f, "main_file": os.path.basename(f)}
    raise ApiError(404, f"No skill at “{skill_id}”.")


def safe_skill_file(d: str, rel: str) -> str:
    rel = (rel or "SKILL.md").strip().replace("\\", "/")
    if rel.startswith("/") or any(p in ("", ".", "..") for p in rel.split("/")):
        raise ApiError(400, "Invalid file path.")
    full = os.path.realpath(os.path.join(d, *rel.split("/")))
    if not full.startswith(d + os.sep):
        raise ApiError(400, "File is outside the skill folder.")
    if not os.path.isfile(full):
        raise ApiError(404, f"No file “{rel}” in this skill.")
    return full


def read_text(path: str) -> str:
    size = os.path.getsize(path)
    if size > MAX_FILE_BYTES:
        raise ApiError(413, "File is larger than 512 KB — edit it on the server instead.")
    with open(path, "rb") as f:
        data = f.read()
    if b"\x00" in data[:2048]:
        raise ApiError(415, "Binary file — not editable as text.")
    return data.decode("utf-8", errors="replace")


def atomic_write(path: str, text: str):
    data = text.encode("utf-8")
    if len(data) > MAX_FILE_BYTES:
        raise ApiError(413, "Content is larger than the 512 KB limit.")
    tmp = f"{path}.tmp-{os.getpid()}-{threading.get_ident()}"
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def build_skill_meta(skill_id: str, target=None, text=None) -> dict:
    target = target or resolve_skill(skill_id)
    full = target["main_path"]
    if text is None:
        text = _read_text_raw(full)
    st = os.stat(full)
    base = CONFIG["skills_dir"]
    slug = skill_id.rsplit("/", 1)[-1]
    folder = skill_id.rsplit("/", 1)[0] if "/" in skill_id else ""
    meta = extract_meta(text, slug)
    if target["kind"] == "dir":
        files = list_companion_files(target["dir"])
        path = skill_id + "/SKILL.md"
        kind = "dir"
    else:
        files = []
        path = skill_id + ".md"
        kind = "file"
    return _skill_record(skill_id, slug, meta, text, st, folder, base, path, kind, files)


def get_skill_meta(skill_id: str, target=None, text=None):
    return public_skill(build_skill_meta(skill_id, target=target, text=text))


# --------------------------------------------------------------------------- #
# Mutations
# --------------------------------------------------------------------------- #

def _prune_empty_parents(path: str, base: str):
    """Remove now-empty parent folders up to (not including) base."""
    parent = os.path.dirname(path)
    while parent.startswith(base + os.sep):
        try:
            os.rmdir(parent)  # only succeeds when empty
        except OSError:
            break
        parent = os.path.dirname(parent)


def do_save(skill_id: str, file: str, content: str):
    target = resolve_skill(skill_id)
    file = (file or "SKILL.md").strip()
    is_main = False
    if target["kind"] == "file":
        if file in ("SKILL.md", target["main_file"]):
            full = target["main_path"]
            is_main = True
        else:
            raise ApiError(404, f"No file “{file}” in this skill.")
    else:
        full = safe_skill_file(target["dir"], file)
        is_main = file == "SKILL.md"
    if not isinstance(content, str):
        raise ApiError(400, "Content must be text.")
    warning = ""
    with WRITE_LOCK:
        atomic_write(full, content)
    if is_main:
        fm, _, _ = split_frontmatter(content)
        if not fm:
            warning = "Saved, but the file has no YAML frontmatter — it may not be listed as a skill."
    return {
        "ok": True,
        "skill": get_skill_meta(skill_id, target=target, text=(content if is_main else None)),
        "warning": warning,
    }


def do_create(payload: dict):
    base = CONFIG["skills_dir"]
    raw_input = str(payload.get("name") or "")
    if re.search(r"[/\\]|\.\.", raw_input):
        raise ApiError(400, "Name can't contain slashes or “..”.")
    raw_name = raw_input.strip().lower()
    slug = re.sub(r"[^a-z0-9_-]+", "-", raw_name).strip("-_")
    if not slug or len(slug) > 64:
        raise ApiError(400, "Name must contain letters or numbers (max 64 characters).")
    if not re.match(r"^[a-z0-9][a-z0-9_-]*$", slug):
        raise ApiError(400, "Name must start with a letter or number and use a-z, 0-9, - or _.")
    category = str(payload.get("category") or "").strip().strip("/").lower()
    if category:
        if ".." in category or not re.match(r"^[a-z0-9][a-z0-9_/-]*$", category):
            raise ApiError(400, "Category may only use a-z, 0-9, - and _.")
    # If the manager is already pointed at a category folder (…/skills/pentest),
    # a skill categorised with that same name belongs flat in this folder.
    front_cat = category
    path_cat = "" if (category and category == os.path.basename(base).lower()) else category
    desc = " ".join(str(payload.get("description") or "").split())[:400]
    tags_raw = payload.get("tags") or []
    if isinstance(tags_raw, str):
        tags_raw = tags_raw.split(",")
    tags = []
    for t in tags_raw:
        t = re.sub(r"[^a-z0-9_.-]+", "", str(t).strip().lower())
        if t and t not in tags:
            tags.append(t)
    tags = tags[:12]

    for s in scan_skills():
        if s["slug"].lower() == slug or s["name"].lower() == slug:
            raise ApiError(409, f"A skill named “{slug}” already exists (at {s['path']}).")
        if s["id"].lower() == (f"{path_cat}/{slug}" if path_cat else slug):
            raise ApiError(409, f"A skill already exists at {s['id']}.")

    rel = f"{path_cat}/{slug}" if path_cat else slug
    flat_style = False
    if path_cat:
        cat_dir = os.path.join(base, *path_cat.split("/"))
        if os.path.isdir(cat_dir):
            try:
                for n in os.listdir(cat_dir):
                    if n.endswith(".md") and n.lower() != "skill.md" and os.path.isfile(os.path.join(cat_dir, n)):
                        flat_style = True
                        break
            except OSError:
                flat_style = False

    title = slug.replace("-", " ").replace("_", " ").title()
    safe_desc = desc or f"TODO: describe what {slug} does and when to use it."
    esc_desc = safe_desc.replace("\\", "\\\\").replace('"', '\\"')
    tag_list = ", ".join(tags)
    cat_line = f"    category: {front_cat}\n" if front_cat else ""
    content = f"""---
name: {slug}
description: "{esc_desc}"
version: 0.1.0
author: ""
license: MIT
platforms: [linux]
metadata:
  hermes:
    tags: [{tag_list}]
{cat_line}    related_skills: []
---

# {title}

## Overview

{safe_desc}

## When to Use

- Use this skill when ...

## Procedure

1. ...

## Pitfalls

- ...
"""
    if flat_style:
        flat_path = os.path.join(base, *(path_cat.split("/") + [slug + ".md"]))
        if os.path.exists(flat_path):
            raise ApiError(409, f"A skill already exists at {rel}.md.")
        with WRITE_LOCK:
            os.makedirs(os.path.dirname(flat_path), exist_ok=True)
            atomic_write(flat_path, content)
        return {"ok": True, "skill": get_skill_meta(rel)}

    d = os.path.join(base, *rel.split("/"))
    if os.path.exists(d):
        raise ApiError(409, f"Directory “{rel}” already exists.")
    with WRITE_LOCK:
        os.makedirs(os.path.dirname(d), exist_ok=True)
        os.makedirs(d, exist_ok=False)
        atomic_write(os.path.join(d, "SKILL.md"), content)
    return {"ok": True, "skill": get_skill_meta(rel)}


def do_delete(skill_id: str):
    target = resolve_skill(skill_id)
    if target["kind"] == "file":
        src = target["main_path"]
        slug = os.path.splitext(os.path.basename(src))[0]
    else:
        src = target["dir"]
        slug = os.path.basename(src)
    os.makedirs(TRASH_DIR, exist_ok=True)
    dest = os.path.join(TRASH_DIR, f"{int(time.time())}-{slug}")
    n = 1
    while os.path.exists(dest):
        dest = os.path.join(TRASH_DIR, f"{int(time.time())}-{slug}-{n}")
        n += 1
    with WRITE_LOCK:
        shutil.move(src, dest)
    # tidy up empty parent category folders left behind
    _prune_empty_parents(src, CONFIG["skills_dir"])
    return {"ok": True, "trashed": os.path.basename(dest)}

def _folder_rel(value, allow_empty: bool = True) -> str:
    raw = str(value or "").strip().replace("\\", "/").strip("/")
    if not raw:
        if allow_empty:
            return ""
        raise ApiError(400, "A folder is required.")
    parts = raw.split("/")
    if any(p in ("", ".", "..") or p.startswith(".") for p in parts):
        raise ApiError(400, "Invalid folder path.")
    return "/".join(parts)


def do_move_folder(payload: dict):
    """Move a folder (with everything in it) into another folder; to="" moves it to the root."""
    src_rel = _folder_rel(payload.get("from"), allow_empty=False)
    dst_rel = _folder_rel(payload.get("to"), allow_empty=True)
    base = os.path.realpath(CONFIG["skills_dir"])
    src = os.path.realpath(os.path.join(base, *src_rel.split("/")))
    if not src.startswith(base + os.sep) or not os.path.isdir(src):
        raise ApiError(404, f"No folder at “{src_rel}”.")
    if dst_rel == src_rel or dst_rel.startswith(src_rel + "/"):
        raise ApiError(400, "A folder can’t be moved into itself.")
    dst_parent = os.path.realpath(os.path.join(base, *dst_rel.split("/"))) if dst_rel else base
    if (dst_parent != base and not dst_parent.startswith(base + os.sep)) or not os.path.isdir(dst_parent):
        raise ApiError(404, f"No folder at “{dst_rel}”.")
    if os.path.isfile(os.path.join(dst_parent, "SKILL.md")):
        raise ApiError(400, "A folder can’t be moved inside a skill folder.")
    name = os.path.basename(src)
    dst = os.path.join(dst_parent, name)
    if os.path.realpath(dst) == src:
        return {"ok": True, "from": src_rel, "to": src_rel, "unchanged": True}
    if os.path.exists(dst):
        raise ApiError(409, f"“{name}” already exists in {dst_rel or 'the root folder'}.")
    with WRITE_LOCK:
        try:
            shutil.move(src, dst)
        except OSError as exc:
            raise ApiError(500, f"Could not move folder: {exc}")
    _prune_empty_parents(src, base)
    new_rel = f"{dst_rel}/{name}" if dst_rel else name
    return {"ok": True, "from": src_rel, "to": new_rel}


def save_config():
    """Persist current config (skills_dir etc.) back to the config file."""
    data = {
        "skills_dir": CONFIG["skills_dir"],
        "host": CONFIG.get("host", "0.0.0.0"),
        "port": CONFIG.get("port", 80),
        "title": CONFIG.get("title", "SkillForge"),
    }
    tmp = f"{CONFIG_FILE}.tmp-{os.getpid()}"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, CONFIG_FILE)
    except OSError as exc:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise ApiError(500, f"Could not write config file: {exc}")


def export_filename():
    slug = re.sub(r"[^a-z0-9]+", "-", CONFIG.get("title", "skillforge").lower()).strip("-") or "skillforge"
    return f"{slug}-skills-{time.strftime('%Y%m%d-%H%M%S', time.gmtime())}.zip"


def build_export_zip():
    """Zip every skill file under skills_dir, preserving folder structure."""
    base = CONFIG["skills_dir"]
    buf = io.BytesIO()
    files = 0
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(
                d for d in dirnames if not d.startswith(".") and d not in EXPORT_SKIP_NAMES
            )
            for fn in sorted(filenames):
                if fn.startswith(".") or fn.endswith(".pyc"):
                    continue
                full = os.path.join(dirpath, fn)
                if os.path.islink(full) or not os.path.isfile(full):
                    continue
                rel = os.path.relpath(full, root).replace(os.sep, "/")
                try:
                    zf.write(full, rel)
                except OSError:
                    continue
                files += 1
    return buf.getvalue(), files


def import_zip(data: bytes):
    """Extract a skills zip into skills_dir, skipping unsafe/hidden entries."""
    base = CONFIG["skills_dir"]
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise ApiError(400, "Not a valid .zip archive.")
    with zf:
        infos = zf.infolist()
        if sum(max(0, i.file_size) for i in infos) > 500 * 1024 * 1024:
            raise ApiError(413, "Archive is too large when unpacked (limit 500 MB).")
        files = 0
        skipped = 0
        skill_dirs = set()
        with WRITE_LOCK:
            for info in infos:
                if info.is_dir():
                    continue
                name = info.filename.replace("\\", "/")
                parts = [p for p in name.split("/") if p not in ("", ".")]
                if not parts or name.startswith("/") or any(p == ".." for p in parts):
                    skipped += 1
                    continue
                if parts[0] == "__MACOSX" or any(p.startswith(".") or p in EXPORT_SKIP_NAMES for p in parts):
                    skipped += 1
                    continue
                dest = os.path.realpath(os.path.join(base, *parts))
                if not (dest == base or dest.startswith(base + os.sep)):
                    skipped += 1
                    continue
                try:
                    os.makedirs(os.path.dirname(dest), exist_ok=True)
                    with zf.open(info) as src, open(dest, "wb") as out:
                        shutil.copyfileobj(src, out)
                except (OSError, zipfile.BadZipFile):
                    skipped += 1
                    continue
                files += 1
                if parts[-1] == "SKILL.md" and len(parts) > 1:
                    skill_dirs.add("/".join(parts[:-1]))
    try:
        skills_count = len(scan_skills())
    except Exception:
        skills_count = len(skill_dirs)
    return {"files": files, "skills": skills_count, "skipped": skipped}


# --------------------------------------------------------------------------- #
# HTTP handler
# --------------------------------------------------------------------------- #

class Handler(BaseHTTPRequestHandler):
    server_version = "SkillForge/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stdout.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))
        sys.stdout.flush()

    def _send(self, code: int, body: bytes, ctype: str, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _json(self, obj, code: int = 200):
        self._send(code, json.dumps(obj).encode("utf-8"), "application/json; charset=utf-8")

    def _read_json(self) -> dict:
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if n > 4 * 1024 * 1024:
            raise ApiError(413, "Request body too large.")
        raw = self.rfile.read(n) if n > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8") or "{}")
        except (UnicodeDecodeError, ValueError):
            raise ApiError(400, "Invalid JSON body.")
        if not isinstance(data, dict):
            raise ApiError(400, "JSON body must be an object.")
        return data

    def _read_raw(self, limit: int) -> bytes:
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if n <= 0:
            raise ApiError(400, "Empty request body.")
        if n > limit:
            raise ApiError(413, "Upload is too large (limit 200 MB).")
        data = self.rfile.read(n)
        if len(data) != n:
            raise ApiError(400, "Incomplete upload.")
        return data

    def _dispatch(self, fn):
        try:
            fn()
        except ApiError as exc:
            self._json({"error": exc.message}, exc.code)
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f"[skillforge] error: {exc!r}\n")
            try:
                self._json({"error": "Internal server error."}, 500)
            except Exception:
                pass

    # ---- GET ---- #
    def do_GET(self):
        self._dispatch(self._get)

    def do_HEAD(self):
        self._dispatch(self._get)

    def _get(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path in STATIC_ROUTES:
            fname, ctype = STATIC_ROUTES[path]
            fpath = os.path.join(STATIC_DIR, fname)
            try:
                with open(fpath, "rb") as f:
                    body = f.read()
            except OSError:
                raise ApiError(404, "Not found.")
            self._send(200, body, ctype)
            return

        if path == "/favicon.ico":
            self._send(204, b"", "image/x-icon")
            return

        if path == "/api/skills":
            self._json(list_payload())
            return

        if path == "/api/config":
            self._json({
                "title": CONFIG.get("title", "SkillForge"),
                "skills_dir": CONFIG["skills_dir"],
                "host": CONFIG["host"],
                "port": CONFIG["port"],
            })
            return

        if path == "/api/export":
            data, _files = build_export_zip()
            fname = export_filename()
            self._send(200, data, "application/zip", {
                "Content-Disposition": f'attachment; filename="{fname}"',
            })
            return

        if path == "/api/skill":
            skill_id = (qs.get("id") or [""])[0]
            file = (qs.get("file") or ["SKILL.md"])[0].strip()
            target = resolve_skill(skill_id)
            served_file = file
            if target["kind"] == "file":
                if file in ("SKILL.md", target["main_file"]):
                    full = target["main_path"]
                    served_file = "SKILL.md"
                else:
                    raise ApiError(404, f"No file “{file}” in this skill.")
            else:
                full = safe_skill_file(target["dir"], file)
            content = read_text(full)
            is_main = target["kind"] == "file" or file == "SKILL.md"
            self._json({
                "skill": get_skill_meta(skill_id, target=target, text=(content if is_main else None)),
                "file": served_file,
                "content": content,
            })
            return

        raise ApiError(404, "Not found.")

    # ---- PUT ---- #
    def do_PUT(self):
        self._dispatch(self._put)

    def _put(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        if parsed.path != "/api/skill":
            raise ApiError(404, "Not found.")
        skill_id = (qs.get("id") or [""])[0]
        file = (qs.get("file") or ["SKILL.md"])[0]
        body = self._read_json()
        content = body.get("content")
        if not isinstance(content, str):
            raise ApiError(400, "Missing “content” string.")
        self._json(do_save(skill_id, file, content))
        return

    # ---- POST ---- #
    def do_POST(self):
        self._dispatch(self._post)

    def _post(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/folder/move":
            self._json(do_move_folder(self._read_json()))
            return
        if parsed.path == "/api/skill":
            self._json(do_create(self._read_json()), 201)
            return
        if parsed.path == "/api/import":
            data = self._read_raw(MAX_IMPORT_BYTES)
            result = import_zip(data)
            result["ok"] = True
            self._json(result)
            return
        if parsed.path == "/api/config":
            body = self._read_json()
            raw = str(body.get("skills_dir") or "").strip()
            if not raw:
                raise ApiError(400, "A folder path is required.")
            new_dir = os.path.realpath(os.path.expanduser(raw))
            if not os.path.isdir(new_dir):
                raise ApiError(400, f"Folder does not exist: {new_dir}")
            if not os.access(new_dir, os.R_OK | os.X_OK):
                raise ApiError(400, f"Folder is not readable: {new_dir}")
            old = CONFIG["skills_dir"]
            with WRITE_LOCK:
                CONFIG["skills_dir"] = new_dir
                try:
                    save_config()
                except ApiError:
                    CONFIG["skills_dir"] = old
                    raise
            payload = list_payload()
            payload["ok"] = True
            self._json(payload)
            return
        raise ApiError(404, "Not found.")

    # ---- DELETE ---- #
    def do_DELETE(self):
        self._dispatch(self._delete)

    def _delete(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        if parsed.path != "/api/skill":
            raise ApiError(404, "Not found.")
        skill_id = (qs.get("id") or [""])[0]
        self._json(do_delete(skill_id))


def main():
    ap = argparse.ArgumentParser(description="SkillForge — local skills manager")
    ap.add_argument("--config", default=os.environ.get("SKILLFORGE_CONFIG") or DEFAULT_CONFIG)
    ap.add_argument("--port", type=int, default=None)
    ap.add_argument("--host", default=None)
    args = ap.parse_args()

    global CONFIG, CONFIG_FILE
    CONFIG_FILE = os.path.abspath(args.config)
    CONFIG = load_config(args.config)
    if args.port is not None:
        CONFIG["port"] = args.port
    if args.host:
        CONFIG["host"] = args.host

    ThreadingHTTPServer.allow_reuse_address = True
    server = ThreadingHTTPServer((CONFIG["host"], CONFIG["port"]), Handler)
    server.daemon_threads = True
    try:
        count = len(scan_skills())
    except Exception:  # noqa: BLE001
        count = 0
    print(
        f"[skillforge] {count} skill(s) from {CONFIG['skills_dir']} — "
        f"listening on http://{CONFIG['host']}:{CONFIG['port']}",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()