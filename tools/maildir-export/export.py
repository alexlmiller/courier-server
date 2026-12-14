#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""JMAP-to-Maildir exporter.

Archive-only: it adds new mail, moves files when an email changes mailbox or its mailbox is renamed
or moved, rewrites Maildir flags from keywords, and never deletes. Destroyed emails stay on disk and are marked in the manifest.

  JMAP_URL=https://mail.example.org JMAP_TOKEN=... export.py sync   /maildir
  JMAP_URL=...                         JMAP_TOKEN=... export.py verify /maildir

State lives in <maildir>/.cf-export/manifest.json. Python 3.10+, standard library only.
"""

from __future__ import annotations

import argparse
import calendar
import contextlib
import fcntl
import hashlib
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]
PAGE = 256
SCAN_ATTEMPTS = 50
MAX_CHANGES = 256
FLAGS = (("$draft", "D"), ("$flagged", "F"), ("$answered", "R"), ("$seen", "S"))
SAFE = re.compile(r"[^A-Za-z0-9 ._-]+")
EMAIL_ID = re.compile(r"^[A-Za-z0-9_-]{1,255}$")
# An exported file's name: <receivedAt>.<email id>.cf-mail-server:2,<flags>
FILE_NAME = re.compile(r"^-?\d+\.([A-Za-z0-9_-]{1,255})\.cf-mail-server:2,[A-Z]*$")
STATE_DIR = ".cf-export"
NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
# A path component longer than this fails on most filesystems.
NAME_MAX = 255
# Network failures worth retrying. HTTPError (a URLError) is handled first.
TRANSIENT = (urllib.error.URLError, TimeoutError, ConnectionResetError, http.client.HTTPException)


class Busy(Exception):
    """Another export holds the lock on this Maildir."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the bearer token elsewhere: refuse it."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"refused redirect to {newurl}", headers, fp)


def origin(url: str) -> str:
    """scheme://host:port, with userinfo refused (it hides the real host from a reader)."""
    u = urllib.parse.urlsplit(url)
    if "@" in u.netloc:
        raise ValueError(f"URL with userinfo: {url}")
    return f"{u.scheme}://{(u.hostname or '')}:{u.port or (443 if u.scheme == 'https' else 80)}".lower()


def check_base(url: str) -> None:
    """HTTPS only, except a loopback server for tests."""
    u = urllib.parse.urlsplit(url)
    if u.scheme == "https" or (u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost", "::1")):
        return
    raise ValueError(f"JMAP_URL must be https: {url}")


class Jmap:
    def __init__(self, base: str, token: str, timeout: float = 60.0):
        check_base(base)
        self.base = base.rstrip("/")
        self.headers = {"Authorization": f"Bearer {token}"}
        cf_id = os.environ.get("CF_ACCESS_CLIENT_ID", "").strip()
        cf_secret = os.environ.get("CF_ACCESS_CLIENT_SECRET", "").strip()
        if cf_id and cf_secret:
            self.headers["CF-Access-Client-Id"] = cf_id
            self.headers["CF-Access-Client-Secret"] = cf_secret
        self.timeout = timeout
        self.opener = urllib.request.build_opener(NoRedirect)
        s = self._json("GET", f"{self.base}/.well-known/jmap")
        self.api = s["apiUrl"]
        self.download_url = s["downloadUrl"]
        # The token only ever goes to JMAP_URL's origin, whatever the session document says;
        # _open checks every expanded URL again.
        if origin(self.api) != origin(self.base):
            raise ValueError(f"session URL {self.api} is not on {origin(self.base)}")
        self.account = s["primaryAccounts"]["urn:ietf:params:jmap:mail"]

    def _open(self, method: str, url: str, body: bytes | None = None) -> bytes:
        # Checked on the final URL: a template like https://host{blobId}@evil/ passes a prefix check.
        if origin(url) != origin(self.base):
            raise ValueError(f"refusing to send the token to {origin(url)}")
        headers = dict(self.headers)
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        for attempt in range(5):
            try:
                with self.opener.open(req, timeout=self.timeout) as r:
                    return r.read()
            except urllib.error.HTTPError as e:
                if e.code < 500 and e.code != 429:
                    raise
                if attempt == 4:
                    raise
            except TRANSIENT:
                if attempt == 4:
                    raise
            time.sleep(2**attempt)
        raise AssertionError("unreachable")

    def _json(self, method: str, url: str, body: object | None = None) -> dict:
        data = None if body is None else json.dumps(body).encode()
        return json.loads(self._open(method, url, data))

    def call(self, name: str, args: dict) -> dict:
        args = {"accountId": self.account, **args}
        r = self._json("POST", self.api, {"using": USING, "methodCalls": [[name, args, "0"]]})
        rname, rargs, _ = r["methodResponses"][0]
        if rname == "error":
            raise JmapError(rargs.get("type", "unknown"), rargs)
        return rargs

    def download(self, blob_id: str) -> bytes:
        url = (
            self.download_url.replace("{accountId}", urllib.parse.quote(self.account, safe=""))
            .replace("{blobId}", urllib.parse.quote(blob_id, safe=""))
            .replace("{name}", "message.eml")
            .replace("{type}", urllib.parse.quote("message/rfc822", safe=""))
        )
        return self._open("GET", url)


class JmapError(Exception):
    def __init__(self, kind: str, detail: dict):
        super().__init__(f"{kind}: {detail}")
        self.kind = kind


def folder_names(mailboxes: list[dict]) -> dict[str, str]:
    """Maildir++ folder per mailbox id: INBOX is the root, others are .Parent.Child."""
    by_id = {m["id"]: m for m in mailboxes}
    out: dict[str, str] = {}
    for m in mailboxes:
        if m.get("role") == "inbox":
            out[m["id"]] = ""
            continue
        parts, cur, seen = [], m, set()
        while cur and cur["id"] not in seen:
            seen.add(cur["id"])
            parts.append(SAFE.sub("_", cur["name"]).replace(".", "_") or "_")
            cur = by_id.get(cur.get("parentId") or "")
        parts.reverse()
        # The exporter's own state directory is never a mail folder: only a top-level mailbox
        # named like it can collide, so only the first segment changes.
        if parts[0] == STATE_DIR[1:]:
            parts[0] = "_" + parts[0]
        out[m["id"]] = short_name("." + ".".join(parts))
    return out


def short_name(name: str) -> str:
    """A folder name that fits one path component: a long one is cut and given a hash suffix."""
    if len(name.encode()) <= NAME_MAX:
        return name
    digest = hashlib.sha256(name.encode()).hexdigest()[:16]
    return f"{name.encode()[: NAME_MAX - 17].decode(errors='ignore')}~{digest}"


def primary_mailbox(mailbox_ids: dict, mailboxes: dict[str, dict]) -> str | None:
    """One folder per email: Inbox first, then the first other mailbox by name, then Trash."""
    ids = [i for i, on in mailbox_ids.items() if on and i in mailboxes]
    if not ids:
        return None

    def rank(i: str) -> tuple:
        role = mailboxes[i].get("role")
        return (0 if role == "inbox" else 2 if role == "trash" else 1, mailboxes[i]["name"], i)

    return min(ids, key=rank)


def members(email: dict) -> list[str]:
    """The mailbox ids an email is in, as the manifest records them."""
    return sorted(i for i, on in (email.get("mailboxIds") or {}).items() if on)


def iso(t: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))


def flags(keywords: dict) -> str:
    return "".join(sorted(f for k, f in FLAGS if keywords.get(k)))


class Exporter:
    def __init__(self, client: Jmap, root: Path):
        self.c = client
        self.root = root
        self.state_dir = root / STATE_DIR
        self.manifest_path = self.state_dir / "manifest.json"
        self.state = {"emailState": None, "emails": {}}
        if self.manifest_path.exists():
            self.state = json.loads(self.manifest_path.read_text())

    @contextlib.contextmanager
    def locked(self):
        """One export per Maildir at a time: an exclusive flock on .cf-export/lock."""
        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(self.state_dir / "lock", os.O_WRONLY | os.O_CREAT | NOFOLLOW, 0o600)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Busy(f"another export is running on {self.root}") from None
            # Read again under the lock: a run that just finished may have moved the state on.
            if self.manifest_path.exists():
                self.state = json.loads(self.manifest_path.read_text())
            yield
        finally:
            os.close(fd)

    def save(self) -> None:
        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = self.state_dir / f"manifest.{os.getpid()}.tmp"
        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | NOFOLLOW, 0o600), "w") as f:
            json.dump(self.state, f, indent=1, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.manifest_path)

    def load_mailboxes(self) -> None:
        boxes = self.c.call("Mailbox/get", {"ids": None, "properties": ["id", "name", "parentId", "role"]})
        self.mailboxes = {m["id"]: m for m in boxes["list"]}
        self.folders = folder_names(boxes["list"])
        # What decides an email's folder: its mailbox's folder, and the name and role that rank it
        # against the email's other mailboxes (primary_mailbox).
        self.boxes = {
            mid: [self.folders[mid], m.get("role"), m["name"]] for mid, m in self.mailboxes.items()
        }

    def folder_dir(self, folder: str) -> Path:
        d = self.root / folder if folder else self.root
        for sub in ("cur", "new", "tmp"):
            (d / sub).mkdir(mode=0o700, parents=True, exist_ok=True)
        return d

    def inside(self, path: Path) -> Path:
        """`path` resolved, refused unless it is under the Maildir root."""
        resolved = path.resolve()
        if not resolved.is_relative_to(self.root.resolve()):
            raise ValueError(f"path escapes the Maildir: {path}")
        return resolved

    def target(self, email: dict) -> tuple[str, str]:
        if not EMAIL_ID.match(str(email.get("id", ""))):
            raise ValueError(f"bad email id {email.get('id')!r}")
        box = primary_mailbox(email.get("mailboxIds") or {}, self.mailboxes)
        folder = self.folders.get(box, ".Unfiled") if box else ".Unfiled"
        name = f"{email['receivedAt_s']}.{email['id']}.cf-mail-server:2,{flags(email.get('keywords') or {})}"
        return folder, name

    def get_emails(self, ids: list[str]) -> list[dict]:
        out = []
        for i in range(0, len(ids), PAGE):
            r = self.c.call(
                "Email/get",
                {
                    "ids": ids[i : i + PAGE],
                    "properties": ["id", "blobId", "mailboxIds", "keywords", "receivedAt", "size"],
                },
            )
            out.extend(r["list"])
        for e in out:
            e["receivedAt_s"] = calendar.timegm(time.strptime(e["receivedAt"][:19], "%Y-%m-%dT%H:%M:%S"))
        return out

    def place(self, email: dict) -> None:
        folder, name = self.target(email)
        entry = self.state["emails"].get(email["id"])
        dest = self.inside(self.folder_dir(folder) / "cur" / name)
        if entry and not entry.get("destroyed"):
            current = self.inside(self.root / entry["path"])
            if current != dest and current.exists():
                self.mark_moving()
                os.replace(current, dest)
            if current.exists() or dest.exists():
                entry["path"] = str(dest.relative_to(self.root.resolve()))
                entry["mailboxIds"] = members(email)
                return
        raw = self.c.download(email["blobId"])
        tmp = self.folder_dir(folder) / "tmp" / f"{name}.{os.getpid()}"
        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | NOFOLLOW, 0o600), "wb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, dest)
        self.state["emails"][email["id"]] = {
            "path": str(dest.relative_to(self.root.resolve())),
            "blobId": email["blobId"],
            "size": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(),
            "mailboxIds": members(email),
        }

    def mark_moving(self) -> None:
        """Before the first move of a run: the manifest says files may be elsewhere than recorded,
        so a run that stops before saving the new paths is reconciled by the next (reconcile)."""
        if not self.state.get("moving"):
            self.state["moving"] = True
            self.save()

    def reconcile(self) -> None:
        """After an interrupted run: every entry whose file is gone takes the file its email id
        names, wherever a move left it, before anything can mark the email destroyed."""
        found: dict[str, Path] = {}
        for d in [self.root, *(p for p in self.root.iterdir() if p.name.startswith(".") and p.name != STATE_DIR)]:
            for sub in ("cur", "new"):
                folder = d / sub
                if not folder.is_dir() or folder.is_symlink():
                    continue
                for f in folder.iterdir():
                    m = FILE_NAME.match(f.name)
                    if m and f.is_file() and not f.is_symlink():
                        found[m.group(1)] = f
        root = self.root.resolve()
        for eid, entry in self.state["emails"].items():
            try:
                if self.inside(self.root / entry["path"]).exists():
                    continue
            except ValueError:
                pass
            if eid in found:
                entry["path"] = str(self.inside(found[eid]).relative_to(root))
        self.state.pop("moving", None)
        self.save()

    def take(self, ids: list[str], live: set[str]) -> list[dict]:
        new = [i for i in ids if i not in live]
        emails = self.get_emails(new)
        for e in emails:
            self.place(e)
        live.update(new)
        return emails

    def scan_second(self, t: int, live: set[str]) -> None:
        """
        Every email received in the second `t`, by position, repeated until one pass reads every
        page at the same queryState, with as many ids as the total (nothing changed between pages).
        """
        window = {"after": iso(t), "before": iso(t + 1)}  # RFC 8621: after is inclusive
        for _ in range(SCAN_ATTEMPTS):
            got: list[str] = []
            states: set[str] = set()
            totals: set[int] = set()
            while True:
                r = self.c.call(
                    "Email/query",
                    {
                        "filter": window,
                        "sort": [{"property": "receivedAt", "isAscending": True}],
                        "position": len(got),
                        "limit": PAGE,
                        "calculateTotal": True,
                    },
                )
                states.add(r["queryState"])
                totals.add(r["total"])
                got.extend(r["ids"])
                if len(r["ids"]) < PAGE:
                    break
            self.take(got, live)
            if len(states) == 1 and len(totals) == 1 and len(set(got)) == next(iter(totals)):
                return
        raise JmapError("unstable", {"second": iso(t), "hint": "mail there kept changing; run again later"})

    def full(self, start_state: str) -> None:
        """
        Walks every email in receivedAt order, keyed by time rather than position: each page asks
        for mail received after the newest second seen so far, so a destroy mid-walk can't shift an
        unseen email into a page already read. A second holding more than a page is scanned on its
        own (`scan_second`). `start_state` was read before the walk, so the changes loop that
        follows replays anything that changed during it.
        """
        live: set[str] = set()
        newest: int | None = None
        pages = 0
        while True:
            args: dict = {"sort": [{"property": "receivedAt", "isAscending": True}], "limit": PAGE}
            if newest is not None:
                args["filter"] = {"after": iso(newest)}
            page = self.c.call("Email/query", args)["ids"]
            emails = self.take(page, live)
            if len(page) < PAGE:
                break
            latest = max((e["receivedAt_s"] for e in emails), default=None)
            if latest is None or latest == newest:
                # A full page without progress: this second holds more than a page.
                t = newest if newest is not None else self.first_second(page)
                self.scan_second(t, live)
                latest = t + 1
            newest = latest
            pages += 1
            if pages % 20 == 0:
                self.save()  # progress survives a crash; emailState is set only at the end
        for eid, entry in self.state["emails"].items():
            if eid not in live:
                entry["destroyed"] = True
        self.state["emailState"] = start_state

    def first_second(self, page: list[str]) -> int:
        got = self.c.call("Email/get", {"ids": page[:1], "properties": ["receivedAt"]})["list"]
        if not got:
            raise RuntimeError("email vanished during the walk; run sync again")
        return calendar.timegm(time.strptime(got[0]["receivedAt"][:19], "%Y-%m-%dT%H:%M:%S"))

    def current_state(self) -> str:
        return self.c.call("Email/get", {"ids": [], "properties": ["id"]})["state"]

    def sync(self) -> dict:
        with self.locked():
            return self._sync()

    def refolder(self) -> None:
        """A renamed or moved mailbox changes no email, so Email/changes never names its mail:
        place again every archived email that a changed mailbox may now file elsewhere. A manifest
        without the mailbox record (an older exporter) or an entry without its mailboxes is placed
        again once."""
        old = self.state.get("boxes")
        changed = (
            {mid for mid in set(old) | set(self.boxes) if old.get(mid) != self.boxes.get(mid)}
            if old is not None
            else None
        )
        ids = [
            eid
            for eid, entry in self.state["emails"].items()
            if not entry.get("destroyed")
            and (changed is None or "mailboxIds" not in entry or changed & set(entry["mailboxIds"]))
        ]
        for e in self.get_emails(ids):
            self.place(e)
        self.state.pop("folders", None)
        self.state.pop("moving", None)
        self.state["boxes"] = self.boxes
        if ids or old is None:
            # The files moved: the manifest must say so before anything else can fail.
            self.save()

    def _sync(self) -> dict:
        if self.state.get("moving"):
            self.reconcile()
        self.load_mailboxes()
        self.refolder()
        counts = {"created": 0, "updated": 0, "destroyed": 0}
        since = self.state.get("emailState")
        walked = False
        if since is None:
            self.full(self.current_state())
            walked = True
            counts["created"] = len(self.state["emails"])
            self.save()
            since = self.state["emailState"]
        while True:
            try:
                r = self.c.call("Email/changes", {"sinceState": since, "maxChanges": MAX_CHANGES})
            except JmapError as e:
                # History is gone: walk once, then replay what changed during the walk.
                if e.kind != "cannotCalculateChanges" or walked:
                    raise
                self.full(self.current_state())
                walked = True
                self.save()
                since = self.state["emailState"]
                continue
            changed = r["created"] + r["updated"]
            for e in self.get_emails(changed):
                self.place(e)
            for eid in r["destroyed"]:
                if eid in self.state["emails"]:
                    self.state["emails"][eid]["destroyed"] = True
            counts["created"] += len(r["created"])
            counts["updated"] += len(r["updated"])
            counts["destroyed"] += len(r["destroyed"])
            since = r["newState"]
            self.state["emailState"] = since
            # Every move so far is in the manifest being saved.
            self.state.pop("moving", None)
            self.save()
            if not r["hasMoreChanges"]:
                return counts

    def verify(self) -> list[str]:
        """Every file matches its recorded hash, and the live set matches the server's count."""
        with self.locked():
            return self._verify()

    def _verify(self) -> list[str]:
        problems = []
        live = 0
        for eid, entry in sorted(self.state["emails"].items()):
            try:
                path = self.inside(self.root / entry["path"])
            except ValueError:
                problems.append(f"{eid}: path outside the Maildir")
                continue
            if not entry.get("destroyed"):
                live += 1
            if not path.exists():
                problems.append(f"{eid}: missing {entry['path']}")
                continue
            data = path.read_bytes()
            if hashlib.sha256(data).hexdigest() != entry["sha256"] or len(data) != entry["size"]:
                problems.append(f"{eid}: content differs from manifest")
        total = self.c.call("Email/query", {"limit": 0, "calculateTotal": True})["total"]
        if total != live:
            problems.append(f"server has {total} emails, archive has {live}")
        return problems


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("command", choices=["sync", "verify"])
    p.add_argument("maildir", type=Path)
    a = p.parse_args(argv)
    url, token = os.environ.get("JMAP_URL"), os.environ.get("JMAP_TOKEN")
    if not url or not token:
        p.error("JMAP_URL and JMAP_TOKEN must be set")
    ex = Exporter(Jmap(url, token), a.maildir)
    try:
        if a.command == "sync":
            print(json.dumps(ex.sync()))
            return 0
        problems = ex.verify()
    except Busy as e:
        print(e, file=sys.stderr)
        return 75  # EX_TEMPFAIL: the scheduler tries again next run
    for line in problems:
        print(line, file=sys.stderr)
    print(json.dumps({"ok": not problems, "problems": len(problems)}))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
