#!/usr/bin/env python3
"""Claude Hub: every Claude Code session on this machine, in one local web page.

Standard library only. Two sources of truth:
  * ~/.claude/projects/*/<session>.jsonl  - the saved conversation (history, and
    whatever a terminal is adding to it right now)
  * `claude -p --input-format stream-json` child processes - one per session you
    are chatting with here (live text, approvals, status)
"""
import glob
import json
import mmap
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid
from collections import OrderedDict
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

PORT = int(os.environ.get("CLAUDE_HUB_PORT", "8888"))
HOME = os.path.expanduser("~")
CLAUDE_DIR = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude")
PROJECTS = os.path.join(CLAUDE_DIR, "projects")
STATIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
CLAUDE = shutil.which("claude") or os.path.join(HOME, ".local/bin/claude")
ALLOWED_HOSTS = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}

IDLE_CLOSE_SECONDS = 30 * 60   # an idle chat process is closed after this; sending reopens it
PAGE = 150                     # conversation items sent on first open
CLIP = 6000                    # characters of tool input/output sent inline
MAX_BODY = 40 * 1024 * 1024
SID_RE = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
MODES = {"default", "acceptEdits", "plan", "auto"}
EFFORTS = {"low", "medium", "high", "xhigh", "max"}
MODEL_RE = re.compile(r"^[A-Za-z0-9._\-\[\]]{1,80}$")


class ApiError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def parse_ts(s):
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except (ValueError, AttributeError, TypeError):
        return None


def folder_slug(path):
    return re.sub(r"[^A-Za-z0-9]", "-", path)


# --------------------------------------------------------------------------
# Session index: cheap facts about each transcript, without parsing all of it
# --------------------------------------------------------------------------

def json_string_at(mm, pos):
    """Decode the JSON string whose opening quote is at pos."""
    end = pos + 1
    while True:
        end = mm.find(b'"', end)
        if end < 0:
            return None
        back = end - 1
        while mm[back:back + 1] == b"\\":
            back -= 1
        if (end - back) % 2 == 1:
            break
        end += 1
    try:
        return json.loads(mm[pos:end + 1].decode("utf-8", "replace"))
    except ValueError:
        return None


class Index:
    MARKERS = {
        "custom": b'{"type":"custom-title","customTitle":',
        "ai": b'{"type":"ai-title","aiTitle":',
        "prompt": b'{"type":"last-prompt","lastPrompt":',
        "mode": b'{"type":"permission-mode","permissionMode":',
    }

    def __init__(self):
        self.lock = threading.Lock()
        self.cache = {}

    def path(self, sid):
        e = self.cache.get(sid)
        if e and os.path.exists(e["path"]):
            return e["path"]
        hits = glob.glob(os.path.join(PROJECTS, "*", sid + ".jsonl"))
        return max(hits, key=os.path.getmtime) if hits else None

    def get(self, sid):
        path = self.path(sid)
        return self._entry(path) if path else None

    def all(self):
        out = []
        for path in glob.glob(os.path.join(PROJECTS, "*", "*.jsonl")):
            if SID_RE.match(os.path.basename(path)[:-6]):
                e = self._entry(path)
                if e and e["has_messages"]:
                    out.append(e)
        return out

    def _entry(self, path):
        sid = os.path.basename(path)[:-6]
        try:
            st = os.stat(path)
        except OSError:
            return None
        with self.lock:
            old = self.cache.get(sid)
            if old and old["path"] == path and old["size"] == st.st_size and old["mtime"] == st.st_mtime:
                return old
            if not st.st_size:
                return None
            # Transcripts only grow, so only look at what is new.
            if not old or old["path"] != path or st.st_size < old["size"]:
                old = {"id": sid, "path": path, "size": 0, "cwd": None, "origin": None,
                       "has_messages": False, "active": None}
            e = dict(old, size=st.st_size, mtime=st.st_mtime)
            try:
                with open(path, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as mm:
                    self._scan(mm, e, max(0, old["size"] - 1))
            except (OSError, ValueError):
                return None
            self.cache[sid] = e
            return e

    def _scan(self, mm, e, start):
        for key, marker in self.MARKERS.items():
            at = mm.rfind(marker, start)
            if at >= 0:
                val = json_string_at(mm, at + len(marker))
                if val:
                    e[key] = val
        if not e["has_messages"]:
            e["has_messages"] = mm.find(b'"type":"user"', start) >= 0
        if not e["cwd"]:
            slug, at, first = os.path.basename(os.path.dirname(e["path"])), 0, None
            for _ in range(200):
                at = mm.find(b'"cwd":"', at)
                if at < 0:
                    break
                cwd = json_string_at(mm, at + 6)
                first = first or cwd
                if cwd and folder_slug(cwd) == slug:
                    first = cwd
                    break
                at += 7
            e["cwd"] = first
        if not e.get("first"):
            at = mm.find(self.MARKERS["prompt"])
            e["first"] = json_string_at(mm, at + len(self.MARKERS["prompt"])) if at >= 0 else None
        if not e["origin"]:
            at = mm.find(b'"entrypoint":"')
            e["origin"] = json_string_at(mm, at + 13) if at >= 0 else None
        at = len(mm)
        for _ in range(20):
            at = mm.rfind(b'"timestamp":"', start, at)
            if at < 0:
                break
            ts = parse_ts(json_string_at(mm, at + 12))
            if ts:
                e["active"] = ts
                break
        e["active"] = e["active"] or e["mtime"]


INDEX = Index()


def terminal_sessions():
    """Sessions held open by a claude process this hub did not start."""
    ours = {c.proc.pid for c in HUB.children() if c.proc}
    out = {}
    for path in glob.glob(os.path.join(CLAUDE_DIR, "sessions", "*.json")):
        try:
            with open(path) as f:
                d = json.load(f)
            pid = int(d["pid"])
            if pid in ours:
                continue
            with open(f"/proc/{pid}/stat") as f:
                started = f.read().rsplit(")", 1)[1].split()[19]
            if d.get("procStart") and str(d["procStart"]) != started:
                continue   # the pid was reused by something else
            out[d["sessionId"]] = {"pid": pid, "status": d.get("status"), "name": d.get("name"),
                                   "where": d.get("entrypoint")}
        except (OSError, ValueError, KeyError, IndexError, TypeError):
            continue
    return out


# --------------------------------------------------------------------------
# Transcript: one conversation, parsed into display items, following the file
# --------------------------------------------------------------------------

SKIP_LINE = re.compile(rb'^\{"type":"(?!user|assistant|system|attachment)')
TAG_BLOCK = re.compile(r"<(system-reminder|ide_opened_file|ide_selection|ide_diagnostics|"
                       r"local-command-caveat)>.*?</\1>\s*", re.S)


def tag(text, name):
    m = re.search(rf"<{name}>(.*?)</{name}>", text, re.S)
    return m.group(1).strip() if m else ""


def clip(text):
    return (text, False) if len(text) <= CLIP else (text[:CLIP], True)


def clip_input(value):
    cut = False

    def walk(v, depth=0):
        nonlocal cut
        if isinstance(v, str):
            t, c = clip(v)
            cut = cut or c
            return t
        if isinstance(v, list):
            return [walk(x, depth + 1) for x in v[:100]]
        if isinstance(v, dict):
            return {k: walk(x, depth + 1) for k, x in v.items()}
        return v
    return walk(value), cut


def result_text(content):
    if isinstance(content, str):
        return content
    parts = []
    for b in content or []:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "text":
            parts.append(b.get("text", ""))
        elif b.get("type") == "tool_reference":
            parts.append("Loaded tool: " + str(b.get("tool_name", "")))
    return "\n".join(parts)


class Transcript:
    def __init__(self, sid):
        self.sid = sid
        self.lock = threading.Lock()
        self.path = None
        self.offset = 0
        self.items = []
        self.results = []      # append-only log of finished tool calls
        self.tools = {}
        self.uuids = set()     # user messages that have reached the file
        self.model = None
        self.context = None

    def refresh(self):
        with self.lock:
            if not self.path:
                self.path = INDEX.path(self.sid)
                if not self.path:
                    return
            try:
                size = os.path.getsize(self.path)
            except OSError:
                return
            if size <= self.offset:
                return
            first = self.offset == 0
            parents, turns, last = {}, [], None
            with open(self.path, "rb") as f:
                f.seek(self.offset)
                while True:
                    at = f.tell()
                    line = f.readline()
                    if not line.endswith(b"\n"):
                        break      # half-written; pick it up next time
                    self.offset = at + len(line)
                    if SKIP_LINE.match(line):
                        continue
                    try:
                        d = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(d, dict):
                        continue
                    if first and d.get("uuid"):
                        parents[d["uuid"]] = (d.get("parentUuid") or d.get("logicalParentUuid"), at)
                    if d.get("isSidechain"):
                        continue
                    n = len(self.items)
                    self._add(d, at)
                    if first and d.get("type") in ("user", "assistant"):
                        last = d.get("uuid")
                        if len(self.items) > n and self.items[n]["k"] == "user":
                            turns.append((d.get("uuid"), at, n))
            if first:
                self._drop_rewound(parents, turns, last)

    def _drop_rewound(self, parents, turns, last):
        """Leave out prompts that were rewound: not on the path to the latest message."""
        seen, root, cur = set(), 0, last
        while cur in parents and cur not in seen:
            seen.add(cur)
            cur, root = parents[cur]
        gone = set()
        for i, (uid, at, n) in enumerate(turns):
            if uid not in seen and at > root:
                end = turns[i + 1][2] if i + 1 < len(turns) else len(self.items)
                gone.update(range(n, end))
        if gone:
            self.items = [it for i, it in enumerate(self.items) if i not in gone]

    def _add(self, d, at):
        kind, uid = d.get("type"), d.get("uuid")
        ts = parse_ts(d.get("timestamp"))
        base = {"id": uid, "o": at, "ts": ts}
        if kind == "assistant":
            m = d.get("message") or {}
            if m.get("model") and m["model"] != "<synthetic>":
                self.model = m["model"]
                u = m.get("usage") or {}
                self.context = sum(u.get(k) or 0 for k in (
                    "input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
            for i, b in enumerate(m.get("content") or []):
                key = f'{m.get("id")}:{(d.get("apiBlockIndex") or 0) + i}'
                t = b.get("type")
                if t == "text" and b.get("text", "").strip():
                    self.items.append(dict(base, k="text", key=key, text=b["text"],
                                           err=bool(d.get("isApiErrorMessage"))))
                elif t == "thinking":
                    self.items.append(dict(base, k="think", key=key, text=b.get("thinking", ""),
                                           ms=d.get("thinkingDurationMs")))
                elif t in ("tool_use", "server_tool_use"):
                    inp, cut = clip_input(b.get("input") or {})
                    it = dict(base, k="tool", key=key, tid=b.get("id"), name=b.get("name", "?"),
                              input=inp, cut=cut, res=None)
                    self.tools[it["tid"]] = it
                    self.items.append(it)
        elif kind == "user":
            self._add_user(d, base)
        elif kind == "attachment":
            a = d.get("attachment") or {}
            if a.get("type") == "queued_command":
                if a.get("source_uuid"):
                    self.uuids.add(a["source_uuid"])
                if not a.get("isMeta"):
                    self._add_prompt(a.get("prompt"), dict(base, id=a.get("source_uuid") or uid))
        elif kind == "system":
            sub, text = d.get("subtype"), d.get("content")
            if sub == "compact_boundary":
                self.items.append(dict(base, k="note", kind="compact", text="Conversation compacted"))
            elif sub == "local_command" and isinstance(text, str):
                self._add_prompt(text, base)
            elif sub == "api_error":
                self.items.append(dict(base, k="note", kind="error", text="API error, retrying"))

    def _add_user(self, d, base):
        self.uuids.add(d.get("uuid"))
        content = (d.get("message") or {}).get("content")
        if isinstance(content, list):
            for i, b in enumerate(content):
                if isinstance(b, dict) and b.get("type") == "tool_result":
                    c = b.get("content")
                    text, cut = clip(result_text(c))
                    imgs = [f"{base['o']}/{i}/{j}" for j, x in enumerate(c if isinstance(c, list) else [])
                            if isinstance(x, dict) and x.get("type") == "image"]
                    res = {"text": text, "cut": cut, "err": bool(b.get("is_error")), "imgs": imgs,
                           "o": base["o"], "ts": base["ts"]}
                    tool = self.tools.get(b.get("tool_use_id"))
                    if tool:
                        tool["res"] = res
                        self.results.append((b["tool_use_id"], res))
            if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
                return
        if d.get("isMeta"):
            return
        if d.get("isCompactSummary"):
            text = content if isinstance(content, str) else result_text(content)
            self.items.append(dict(base, k="note", kind="summary", text=text))
            return
        self._add_prompt(content, base)

    def _add_prompt(self, content, base):
        imgs = []
        if isinstance(content, list):
            imgs = [f"{base['o']}/{i}" for i, b in enumerate(content)
                    if isinstance(b, dict) and b.get("type") == "image"]
            text = "\n".join(b.get("text", "") for b in content
                             if isinstance(b, dict) and b.get("type") == "text")
        else:
            text = content if isinstance(content, str) else ""
        text = TAG_BLOCK.sub("", text).strip()
        note = None
        if text.startswith("<task-notification"):
            note = ("task", tag(text, "summary") or "Background task update")
        elif text.startswith(("<local-command-stdout", "<local-command-stderr")):
            out = tag(text, "local-command-stdout") or tag(text, "local-command-stderr")
            if not out:
                return
            note = ("output", re.sub(r"\x1b\[[0-9;]*m", "", out))
        elif text.startswith("[Request interrupted"):
            note = ("stop", "Interrupted")
        elif text.startswith("<bash-stdout") or text.startswith("<bash-stderr"):
            note = ("output", (tag(text, "bash-stdout") + "\n" + tag(text, "bash-stderr")).strip())
        elif text.startswith("<bash-input"):
            text = "! " + tag(text, "bash-input")
        elif text.startswith(("<command-name", "<command-message")):
            text = (tag(text, "command-name") + " " + tag(text, "command-args")).strip()
        if note:
            self.items.append(dict(base, k="note", kind=note[0], text=note[1]))
        elif text or imgs:
            text = re.sub(r"</?pasted_content[^>]*>\n?", "", text).strip()
            self.items.append(dict(base, k="user", text=text, imgs=imgs))

    def record(self, offset):
        """The raw line at a byte offset (for full tool output and images)."""
        if not self.path or not 0 <= offset < self.offset:
            raise ApiError("Not found", 404)
        with open(self.path, "rb") as f:
            f.seek(offset)
            try:
                return json.loads(f.readline())
            except ValueError:
                raise ApiError("Not found", 404)


class Transcripts:
    """The few most recently opened conversations stay parsed in memory."""
    def __init__(self, keep=10):
        self.keep, self.lock, self.map = keep, threading.Lock(), OrderedDict()

    def get(self, sid):
        with self.lock:
            t = self.map.pop(sid, None) or Transcript(sid)
            self.map[sid] = t
            while len(self.map) > self.keep:
                self.map.popitem(last=False)
            return t


TRANSCRIPTS = Transcripts()


# --------------------------------------------------------------------------
# Child: a claude process this hub is chatting with
# --------------------------------------------------------------------------

def child_env():
    # Started from inside another Claude session, the hub must not pass that
    # session's identity on to its children.
    keep = {"CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"}
    return {k: v for k, v in os.environ.items()
            if k in keep or not (k.startswith("CLAUDE_CODE_") or k in ("CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT"))}


class Child:
    def __init__(self, sid, cwd, model=None, mode=None, effort=None, resume=False, fork_from=None):
        self.sid, self.cwd = sid, cwd
        self.lock = threading.RLock()
        self.subs = set()
        self.busy = False
        self.busy_since = None
        self.activity = None        # e.g. compacting
        self.perms = OrderedDict()
        self.pending = OrderedDict()
        self.blocks = OrderedDict()  # text still being written
        self.msg_id = None
        self.tasks = []
        self.mode, self.model, self.effort = mode or "default", model, effort
        self.error = None
        self.closing = False
        self.dead = False
        self.touched = time.time()
        self.stderr = []
        self.replies = {}
        self.untitled = not resume   # new chats and copies get a generated title
        cmd = [CLAUDE, "-p", "--input-format", "stream-json", "--output-format", "stream-json",
               "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio"]
        if fork_from:
            cmd += ["--resume", fork_from, "--fork-session", "--session-id", sid]
        elif resume:
            cmd += ["--resume", sid]
        else:
            cmd += ["--session-id", sid]
        if model:
            cmd += ["--model", model]
        if mode:
            cmd += ["--permission-mode", mode]
        if effort:
            cmd += ["--effort", effort]
        self.proc = subprocess.Popen(cmd, cwd=cwd, env=child_env(), stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     start_new_session=True)
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()
        self.control({"subtype": "initialize"})

    # --- talking to claude

    def write(self, obj):
        data = (json.dumps(obj) + "\n").encode()
        with self.lock:
            if self.dead or self.closing:
                raise ApiError("This chat just closed. Send again to reopen it.", 409)
            try:
                self.proc.stdin.write(data)
                self.proc.stdin.flush()
            except (OSError, ValueError):
                raise ApiError("Claude Code stopped unexpectedly. Send again to reopen it.", 409)

    def control(self, request):
        rid = uuid.uuid4().hex
        self.replies[rid] = request
        self.write({"type": "control_request", "request_id": rid, "request": request})

    def send(self, text, images, uid):
        content = text
        if images:
            content = [{"type": "image", "source": {"type": "base64", "media_type": i["type"], "data": i["data"]}}
                       for i in images]
            if text:
                content.append({"type": "text", "text": text})
        with self.lock:
            self.pending[uid] = {"id": uid, "text": text, "imgs": len(images), "started": False}
            self.error = None
            self._busy(True)
        try:
            self.write({"type": "user", "uuid": uid, "message": {"role": "user", "content": content}})
        except ApiError:
            self.pending.pop(uid, None)
            self._busy(False)
            raise
        if self.untitled and text.strip() and not text.startswith("/"):
            self.untitled = False
            self.control({"subtype": "generate_session_title", "description": text[:2000], "persist": True})
        self.publish()

    def answer(self, rid, body):
        with self.lock:
            req = self.perms.pop(rid, None)
        if not req:
            raise ApiError("That request was already answered.", 409)
        if body.get("allow"):
            resp = {"behavior": "allow", "updatedInput": req["input"]}
            if isinstance(body.get("answers"), dict):
                resp["updatedInput"] = dict(req["input"], answers=body["answers"])
            pick = body.get("suggestion")
            if isinstance(pick, int) and 0 <= pick < len(req["suggestions"]):
                resp["updatedPermissions"] = [req["suggestions"][pick]]
            elif body.get("mode") in MODES:
                resp["updatedPermissions"] = [{"type": "setMode", "mode": body["mode"], "destination": "session"}]
        else:
            # Say who is speaking: a bare note looks like tool output, and Claude ignores it.
            note = str(body.get("message") or "").strip()
            resp = {"behavior": "deny", "message":
                    "The user doesn't want to proceed with this tool use, so it was rejected and did not run. "
                    + (f"To tell you how to proceed, the user said:\n{note}" if note else
                       "Stop what you are doing and wait for the user to tell you how to proceed.")}
        self.write({"type": "control_response", "response": {
            "subtype": "success", "request_id": rid, "response": resp}})
        self.publish()

    def close(self):
        with self.lock:
            if self.closing or self.dead:
                return
            self.closing = True
            try:
                self.proc.stdin.close()
            except OSError:
                pass

        def finish():
            for sig, wait in ((None, 4), (signal.SIGTERM, 4), (signal.SIGKILL, 2)):
                try:
                    if sig:
                        self.proc.send_signal(sig)
                    self.proc.wait(wait)
                    return
                except subprocess.TimeoutExpired:
                    continue
        t = threading.Thread(target=finish, daemon=True)
        t.start()
        return t

    # --- listening to claude

    def _read_err(self):
        for line in self.proc.stderr:
            self.stderr = (self.stderr + [line.decode("utf-8", "replace").rstrip()])[-20:]

    def _read(self):
        for line in self.proc.stdout:
            try:
                self._event(json.loads(line))
            except Exception as e:   # one odd event must not end the chat
                print(f"[{self.sid[:8]}] could not handle event: {e!r}", file=sys.stderr)
        rc = self.proc.wait()
        time.sleep(0.1)
        with self.lock:
            self.dead = True
            if rc and not self.closing:
                tail = "\n".join(x for x in self.stderr if x.strip())[-800:]
                self.error = tail or self.error or f"Claude Code exited with code {rc}."
            self.busy, self.tasks = False, []
            self.perms.clear()
            self.pending.clear()
            self.blocks.clear()
        HUB.drop(self)
        self.publish()

    def _busy(self, on):
        if on and not self.busy:
            self.busy_since = time.time()
        self.busy = on
        self.touched = time.time()
        if not on:
            self.activity = None

    def _event(self, d):
        t, sub = d.get("type"), d.get("subtype")
        self.touched = time.time()
        if t == "stream_event":
            if not d.get("parent_tool_use_id"):
                self._stream(d.get("event") or {})
            return
        if t == "control_request":
            r = d.get("request") or {}
            if r.get("subtype") == "can_use_tool":
                with self.lock:
                    self.perms[d["request_id"]] = {
                        "id": d["request_id"], "tool": r.get("tool_name"), "input": r.get("input") or {},
                        "description": r.get("description"), "reason": r.get("decision_reason"),
                        "suggestions": r.get("permission_suggestions") or [], "tid": r.get("tool_use_id")}
            else:
                self.write({"type": "control_response", "response": {
                    "subtype": "error", "request_id": d.get("request_id"), "error": "Not supported by Claude Hub"}})
                return
        elif t == "control_cancel_request":
            self.perms.pop(d.get("request_id"), None)
        elif t == "control_response":
            r = d.get("response") or {}
            req = self.replies.pop(r.get("request_id"), {})
            body = r.get("response") or {}
            if req.get("subtype") == "generate_session_title":
                pass
            elif r.get("subtype") == "error":
                self.error = str(r.get("error"))[:500]
            elif req.get("subtype") == "initialize":
                HUB.learn(body)
                self.mode = body.get("current_permission_mode") or self.mode
            elif req.get("subtype") == "set_permission_mode":
                self.mode = body.get("mode") or self.mode
            elif req.get("subtype") == "set_model":
                self.model = body.get("model") or req.get("model")
        elif t == "command_lifecycle":
            uid, state = d.get("command_uuid"), d.get("state")
            if uid in self.pending:
                if state == "started":
                    self.pending[uid]["started"] = True
                elif state not in ("queued",):
                    self.pending.pop(uid, None)
        elif t == "system":
            if sub == "init":
                self.model = d.get("model") or self.model
                self.mode = d.get("permissionMode") or self.mode
            elif sub == "status":
                if d.get("permissionMode"):
                    self.mode = d["permissionMode"]
                if d.get("status"):
                    self._busy(True)
                    self.activity = d["status"] if d["status"] != "requesting" else None
                else:
                    self.activity = None
            elif sub == "background_tasks_changed":
                self.tasks = [str(x.get("description") or x.get("task_type")) for x in d.get("tasks") or []]
            else:
                return
        elif t == "result":
            self._busy(any(p["started"] is False for p in self.pending.values()))
            self.blocks.clear()
            if d.get("is_error") and d.get("subtype") != "error_during_execution":
                self.error = str(d.get("result") or "; ".join(map(str, d.get("errors") or [])) or sub)[:800]
        else:
            return
        self.publish()

    def _stream(self, e):
        t = e.get("type")
        if t == "message_start":
            self.msg_id = (e.get("message") or {}).get("id")
            self.blocks.clear()
            if not self.busy:
                self._busy(True)
                self.publish()
        elif t == "content_block_start":
            b = e.get("content_block") or {}
            kind = {"text": "text", "thinking": "think", "tool_use": "tool"}.get(b.get("type"))
            if kind:
                block = {"key": f"{self.msg_id}:{e.get('index')}", "k": kind, "text": b.get("text", ""),
                         "name": b.get("name")}
                with self.lock:
                    self.blocks[block["key"]] = block
                    self.emit({"t": "block", "b": dict(block)})
        elif t == "content_block_delta":
            dl = e.get("delta") or {}
            add = dl.get("text") or dl.get("thinking")
            key = f"{self.msg_id}:{e.get('index')}"
            if add and key in self.blocks:
                with self.lock:
                    self.blocks[key]["text"] += add
                    self.emit({"t": "delta", "key": key, "text": add})

    # --- telling the browser

    def state(self):
        with self.lock:
            seen = TRANSCRIPTS.get(self.sid).uuids
            for uid in [u for u in self.pending if u in seen]:
                self.pending.pop(uid, None)
            return {"alive": not self.dead and not self.closing, "busy": self.busy, "since": self.busy_since,
                    "activity": self.activity, "perms": list(self.perms.values()),
                    "pending": list(self.pending.values()), "tasks": self.tasks, "mode": self.mode,
                    "model": self.model, "effort": self.effort, "error": self.error}

    def publish(self):
        self.emit({"t": "live", "live": self.state()})

    def emit(self, ev):
        with self.lock:
            for q in self.subs:
                q.put(ev)


# --------------------------------------------------------------------------
# Hub: the set of running chats
# --------------------------------------------------------------------------

class Hub:
    def __init__(self):
        self.lock = threading.RLock()
        self.map = {}
        self.waiting = {}      # sid -> queues of open pages with no process yet
        self.models = []
        self.commands = []
        self.failed = {}

    def children(self):
        with self.lock:
            return list(self.map.values())

    def child(self, sid):
        return self.map.get(sid)

    def learn(self, init):
        if init.get("models"):
            self.models = [{k: m.get(k) for k in ("value", "displayName", "description", "resolvedModel",
                                                  "supportedEffortLevels")} for m in init["models"]]
        hide = {"clear"}       # the page handles this one itself
        if init.get("commands"):
            self.commands = [{"name": c["name"], "description": (c.get("description") or "")[:200],
                              "hint": c.get("argumentHint") or ""}
                             for c in init["commands"] if c.get("name") and c["name"] not in hide]

    def warm(self):
        """Ask Claude Code for its models and commands without starting a conversation."""
        try:
            p = subprocess.Popen([CLAUDE, "-p", "--input-format", "stream-json", "--output-format", "stream-json",
                                  "--verbose", "--no-session-persistence"], cwd=HOME, env=child_env(),
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            timer = threading.Timer(20, p.kill)
            timer.start()
            p.stdin.write(b'{"type":"control_request","request_id":"warm","request":{"subtype":"initialize"}}\n')
            p.stdin.flush()
            for line in p.stdout:
                d = json.loads(line)
                if d.get("type") == "control_response":
                    self.learn(d["response"].get("response") or {})
                    break
            p.stdin.close()
            p.wait(10)
            timer.cancel()
        except Exception as e:
            print(f"could not load models and commands: {e!r}", file=sys.stderr)

    def subscribe(self, sid, q):
        with self.lock:
            self.waiting.setdefault(sid, set()).add(q)
            c = self.map.get(sid)
            if not c:
                return None, []
            with c.lock:
                c.subs.add(q)
                return c.state(), [dict(b) for b in c.blocks.values()]

    def unsubscribe(self, sid, q):
        with self.lock:
            qs = self.waiting.get(sid)
            if qs:
                qs.discard(q)
                if not qs:
                    del self.waiting[sid]
            c = self.map.get(sid)
            if c:
                with c.lock:
                    c.subs.discard(q)

    def start(self, sid, cwd, **kw):
        with self.lock:
            c = self.map.get(sid)
            if c and not c.closing and not c.dead:
                return c
            if not os.path.isdir(cwd or ""):
                raise ApiError(f"The folder {cwd} no longer exists, so this session can't continue.")
            if c:              # still shutting down: two processes must not share a transcript
                try:
                    c.proc.wait(8)
                except subprocess.TimeoutExpired:
                    raise ApiError("The previous process is still closing. Try again in a moment.", 409)
            try:
                c = Child(sid, cwd, **kw)
            except OSError as e:
                raise ApiError(f"Could not start Claude Code: {e}", 500)
            c.subs = set(self.waiting.get(sid, ()))
            self.map[sid] = c
            return c

    def drop(self, child):
        with self.lock:
            if self.map.get(child.sid) is child:
                del self.map[child.sid]

    def open(self, sid, options):
        """The running chat for a saved session, resuming it if needed."""
        c = self.child(sid)
        if c and not c.closing and not c.dead:
            return c
        e = INDEX.get(sid)
        if not e:
            raise ApiError("That session was not found.", 404)
        if sid in terminal_sessions():
            raise ApiError("This session is open in a terminal. Exit it there first, or continue in a copy.", 409)
        mode = options.get("mode") or (e.get("mode") if e.get("mode") in MODES else None)
        return self.start(sid, e["cwd"], resume=True, mode=mode,
                          model=options.get("model"), effort=options.get("effort"))

    def tidy(self):
        while True:
            time.sleep(5)
            try:
                held = terminal_sessions()
                for c in self.children():
                    if c.busy or c.perms or c.tasks:
                        continue
                    if c.sid in held or time.time() - c.touched > IDLE_CLOSE_SECONDS:
                        c.close()
            except Exception as e:
                print(f"tidy: {e!r}", file=sys.stderr)

    def shutdown(self):
        for t in [c.close() for c in self.children()]:
            if t:
                t.join(6)


HUB = Hub()


def session_list():
    held = terminal_sessions()
    out, seen = [], set()
    for e in INDEX.all():
        sid = e["id"]
        seen.add(sid)
        c, term = HUB.child(sid), held.get(sid)
        out.append({
            "id": sid, "cwd": e["cwd"], "active": e["active"],
            "title": e.get("custom") or e.get("ai") or (e.get("first") or "")[:80] or (term or {}).get("name") or "Untitled",
            "prompt": (e.get("prompt") or "")[:160], "origin": e["origin"], "mode": e.get("mode"),
            "temp": (e["cwd"] or "").startswith(("/tmp/", "/var/tmp/")) or e["cwd"] == "/tmp",
            "terminal": term, "live": brief(c)})
    for c in HUB.children():
        if c.sid not in seen:
            first = next(iter(c.pending.values()), {}).get("text", "")
            out.append({"id": c.sid, "cwd": c.cwd, "active": c.touched, "title": first[:80] or "New session",
                        "prompt": first[:160], "origin": "hub", "temp": False, "terminal": None, "live": brief(c)})
    out.sort(key=lambda s: -(s["active"] or 0))
    return out


def brief(c):
    if not c or c.dead or c.closing:
        return None
    return {"busy": c.busy, "asks": len(c.perms), "tasks": len(c.tasks)}


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------

TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml"}
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
       "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


def clean_options(b):
    out = {}
    if b.get("model"):
        if not MODEL_RE.match(str(b["model"])):
            raise ApiError("Unknown model.")
        out["model"] = b["model"]
    if b.get("mode"):
        if b["mode"] not in MODES:
            raise ApiError("Unknown permission mode.")
        out["mode"] = b["mode"]
    if b.get("effort"):
        if b["effort"] not in EFFORTS:
            raise ApiError("Unknown effort level.")
        out["effort"] = b["effort"]
    return out


def clean_message(b):
    text = str(b.get("text") or "")
    images = []
    for i in b.get("images") or []:
        if i.get("type") not in ("image/png", "image/jpeg", "image/gif", "image/webp"):
            raise ApiError("Images must be PNG, JPEG, GIF or WebP.")
        images.append({"type": i["type"], "data": str(i["data"])})
    if not text.strip() and not images:
        raise ApiError("Write a message first.")
    uid = str(b.get("uuid") or uuid.uuid4())
    if not SID_RE.match(uid):
        raise ApiError("Bad message id.")
    return text, images, uid


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "ClaudeHub"

    def log_message(self, *a):
        pass

    def guard(self):
        # This server can run commands as you. Only this page may talk to it:
        # Host stops DNS rebinding, Origin / Sec-Fetch-Site stop other websites.
        if self.headers.get("Host", "").lower() not in ALLOWED_HOSTS:
            raise ApiError("Forbidden", 403)
        origin = self.headers.get("Origin")
        if origin and origin not in {"http://" + h for h in ALLOWED_HOSTS}:
            raise ApiError("Forbidden", 403)
        if self.path.startswith("/api/") and self.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none"):
            raise ApiError("Forbidden", 403)

    def reply(self, body, status=200, ctype="application/json", cache="no-store"):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype + ("; charset=utf-8" if ctype.startswith(("text/", "application/json")) else ""))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        self.end_headers()
        self.wfile.write(body)

    def run(self, fn):
        try:
            self.guard()
            fn()
        except ApiError as e:
            self.close_connection = True
            self.reply({"error": str(e)}, e.status)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception as e:
            print(f"{self.command} {self.path}: {e!r}", file=sys.stderr)
            self.close_connection = True
            try:
                self.reply({"error": "Something went wrong in Claude Hub. See its log."}, 500)
            except OSError:
                pass

    def do_GET(self):
        self.run(self.get)

    def do_POST(self):
        self.run(self.post)

    def get(self):
        url = urlsplit(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        parts = [p for p in url.path.split("/") if p]
        if parts[:1] != ["api"]:
            return self.static(url.path)
        if parts == ["api", "sessions"]:
            return self.reply({"sessions": session_list(), "models": HUB.models, "commands": HUB.commands,
                               "home": HOME})
        if parts == ["api", "folders"]:
            return self.reply(self.folders(q.get("q", "")))
        if len(parts) == 4 and parts[1] == "sessions" and SID_RE.match(parts[2]):
            sid, what = parts[2], parts[3]
            if what == "stream":
                return self.stream(sid)
            t = TRANSCRIPTS.get(sid)
            t.refresh()
            if what == "items":
                before = max(0, min(int(q.get("before", 0)), len(t.items)))
                start = max(0, before - 300)
                return self.reply({"items": t.items[start:before], "start": start})
            if what == "full":
                return self.reply(self.full(t, int(q["o"]), q.get("tid")))
            if what == "image":
                return self.image(t, [int(x) for x in q["at"].split("/")])
        raise ApiError("Not found", 404)

    def static(self, path):
        name = "index.html" if path == "/" else path.lstrip("/")
        full = os.path.realpath(os.path.join(STATIC, name))
        if not full.startswith(STATIC + os.sep) or not os.path.isfile(full):
            raise ApiError("Not found", 404)
        with open(full, "rb") as f:
            self.reply(f.read(), ctype=TYPES.get(os.path.splitext(full)[1], "application/octet-stream"), cache="no-cache")

    def folders(self, typed):
        path = os.path.expanduser(typed or "~/")
        if not path.startswith("/"):
            path = os.path.join(HOME, path)
        parent, stem = os.path.split(path)
        try:
            names = sorted((e.name for e in os.scandir(parent) if e.is_dir()
                            and e.name.lower().startswith(stem.lower())
                            and (stem.startswith(".") or not e.name.startswith("."))), key=str.lower)
        except OSError:
            names = []
        return {"exists": os.path.isdir(path), "folders": [os.path.join(parent, n) for n in names[:40]]}

    def full(self, t, offset, tid):
        d = t.record(offset)
        for b in (d.get("message") or {}).get("content") or []:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "tool_result" and b.get("tool_use_id") == tid:
                return {"text": result_text(b.get("content"))}
            if b.get("type") == "tool_use" and b.get("id") == tid:
                return {"input": b.get("input")}
        raise ApiError("Not found", 404)

    def image(self, t, at):
        import base64
        d = t.record(at[0])
        node = (d.get("attachment") or {}).get("prompt") if d.get("type") == "attachment" else (d.get("message") or {}).get("content")
        try:
            for i in at[1:]:
                node = node["content"][i] if isinstance(node, dict) else node[i]
            src = node["source"]
            if src.get("media_type") not in ("image/png", "image/jpeg", "image/gif", "image/webp"):
                raise KeyError
            data = base64.b64decode(src["data"])
        except (KeyError, IndexError, TypeError, ValueError):
            raise ApiError("Not found", 404)
        self.reply(data, ctype=src["media_type"], cache="private, max-age=3600")

    def stream(self, sid):
        """Server-sent events: the conversation so far, then everything new."""
        t = TRANSCRIPTS.get(sid)
        t.refresh()
        if not t.path and not HUB.child(sid):
            raise ApiError("That session was not found.", 404)
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()

        def push(ev):
            self.wfile.write(b"data: " + json.dumps(ev).encode() + b"\n\n")
            self.wfile.flush()

        q = queue.Queue()
        live, blocks = HUB.subscribe(sid, q)
        try:
            with t.lock:
                pos, rpos = len(t.items), len(t.results)
                start = max(0, pos - PAGE)
                items = t.items[start:pos]
            term = terminal_sessions().get(sid)
            facts = (t.model, t.context)
            push({"t": "init", "items": items, "start": start, "live": live, "blocks": blocks,
                  "terminal": term, "model": t.model, "context": t.context})
            beat = checked = time.time()
            others = None
            while True:
                evs = []
                try:
                    evs.append(q.get(timeout=0.25))
                    while len(evs) < 200:
                        evs.append(q.get_nowait())
                except queue.Empty:
                    pass
                t.refresh()
                with t.lock:
                    new, done = t.items[pos:], t.results[rpos:]
                    pos, rpos = len(t.items), len(t.results)
                    now_facts = (t.model, t.context)
                if new:
                    push({"t": "items", "items": new})
                fresh = {i.get("tid") for i in new if i["k"] == "tool"}
                for tid, res in done:
                    if tid not in fresh:
                        push({"t": "result", "tid": tid, "res": res})
                if now_facts != facts:
                    facts = now_facts
                    push({"t": "facts", "model": facts[0], "context": facts[1]})
                for ev in evs:
                    push(ev)
                now = time.time()
                if now - checked > 2:
                    checked = now
                    cur = terminal_sessions().get(sid)
                    if cur != term:
                        term = cur
                        push({"t": "terminal", "terminal": term})
                    # Background tabs throttle their own timers, but not this stream.
                    now_others = {c.sid: brief(c) for c in HUB.children()}
                    if now_others != others:
                        others = now_others
                        push({"t": "changed"})
                if now - beat > 15:
                    beat = now
                    push({"t": "ping"})
        except OSError:
            pass
        finally:
            HUB.unsubscribe(sid, q)

    def post(self):
        if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
            raise ApiError("Forbidden", 403)
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            raise ApiError("That message is too large. Attach fewer or smaller images.", 413)
        try:
            b = json.loads(self.rfile.read(n) or b"{}")
            assert isinstance(b, dict)
        except (ValueError, AssertionError):
            raise ApiError("Bad request")
        parts = [p for p in urlsplit(self.path).path.split("/") if p]
        if parts == ["api", "sessions"]:
            return self.create(b)
        if len(parts) != 4 or parts[1] != "sessions" or not SID_RE.match(parts[2]):
            raise ApiError("Not found", 404)
        sid, action = parts[2], parts[3]
        if action == "send":
            msg = clean_message(b)
            HUB.open(sid, clean_options(b)).send(*msg)
            return self.reply({"ok": True})
        if action == "fork":
            msg, opts = clean_message(b), clean_options(b)
            e = INDEX.get(sid)
            if not e:
                raise ApiError("That session was not found.", 404)
            if not opts.get("mode") and e.get("mode") in MODES:
                opts["mode"] = e["mode"]
            new = str(uuid.uuid4())
            HUB.start(new, e["cwd"], fork_from=sid, **opts).send(*msg)
            return self.reply({"id": new})
        c = HUB.child(sid)
        if not c:
            raise ApiError("This chat isn't running.", 409)
        if action == "answer":
            c.answer(str(b.get("request")), b)
        elif action == "stop":
            c.control({"subtype": "interrupt"})
        elif action == "close":
            c.close()
        elif action == "set":
            o = clean_options(b)
            if o.get("mode"):
                c.control({"subtype": "set_permission_mode", "mode": o["mode"]})
            if o.get("model"):
                c.control({"subtype": "set_model", "model": o["model"]})
        else:
            raise ApiError("Not found", 404)
        self.reply({"ok": True})

    def create(self, b):
        cwd = os.path.expanduser(str(b.get("cwd") or "").strip())
        if not os.path.isabs(cwd) or not os.path.isdir(cwd):
            raise ApiError(f"The folder {cwd or '(empty)'} doesn't exist.")
        msg, sid = clean_message(b), str(uuid.uuid4())
        HUB.start(sid, os.path.realpath(cwd), **clean_options(b)).send(*msg)
        self.reply({"id": sid})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    server = Server(("127.0.0.1", PORT), Handler)
    threading.Thread(target=HUB.tidy, daemon=True).start()
    threading.Thread(target=HUB.warm, daemon=True).start()
    threading.Thread(target=INDEX.all, daemon=True).start()   # warm the list

    def stop(*_):
        threading.Thread(target=server.shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(f"Claude Hub is at http://localhost:{PORT}", flush=True)
    server.serve_forever()
    HUB.shutdown()


if __name__ == "__main__":
    main()
