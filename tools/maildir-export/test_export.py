# SPDX-License-Identifier: AGPL-3.0-only
# python3 -m unittest discover tools/maildir-export
import hashlib
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import export
from export import Exporter, Jmap, flags, folder_names, primary_mailbox

TOKEN = "t"


class FakeServer:
    """Just enough JMAP: session, Mailbox/get, Email/query|get|changes, download."""

    def __init__(self):
        self.mailboxes = [
            {"id": "mi", "name": "Inbox", "parentId": None, "role": "inbox"},
            {"id": "ma", "name": "Archive", "parentId": None, "role": "archive"},
            {"id": "mp", "name": "Projects", "parentId": None, "role": None},
            {"id": "mc", "name": "Client.A", "parentId": "mp", "role": None},
        ]
        self.emails = {}
        self.blobs = {}
        self.log = []  # (state, kind, id)
        self.lost_history = False
        self.api_base = None  # serve a session whose apiUrl is elsewhere
        self.redirect_downloads = False
        self.download_template = None
        self.on_query = None  # called with the position before each Email/query
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def reply(self, code, body, ctype="application/json"):
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                    return self.reply(401, b"{}")
                base = f"http://127.0.0.1:{self.server.server_port}"
                if self.path == "/.well-known/jmap":
                    return self.reply(
                        200,
                        json.dumps(
                            {
                                "apiUrl": f"{fake.api_base or base}/api",
                                "downloadUrl": (
                                    fake.download_template.format(base=base)
                                    if fake.download_template
                                    else f"{base}/dl/{{accountId}}/{{blobId}}/{{name}}?accept={{type}}"
                                ),
                                "primaryAccounts": {"urn:ietf:params:jmap:mail": "acc"},
                            }
                        ).encode(),
                    )
                if fake.redirect_downloads:
                    self.send_response(302)
                    self.send_header("Location", "http://127.0.0.2:9/steal")
                    self.end_headers()
                    return
                blob = self.path.split("/")[3]
                if blob in fake.blobs:
                    return self.reply(200, fake.blobs[blob], "message/rfc822")
                self.reply(404, b"")

            def do_POST(self):
                req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                name, args, cid = req["methodCalls"][0]
                self.reply(200, json.dumps({"methodResponses": [fake.method(name, args, cid)]}).encode())

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.httpd.server_port}"

    def state(self):
        return str(len(self.log))

    def add(self, eid, body, mailbox, keywords=None, at="2026-12-01T10:00:00Z"):
        blob = f"b{eid}"
        self.blobs[blob] = body
        self.emails[eid] = {
            "id": eid,
            "blobId": blob,
            "mailboxIds": {mailbox: True},
            "keywords": keywords or {},
            "receivedAt": at,
            "size": len(body),
        }
        self.log.append(("c", eid))

    def update(self, eid, **props):
        self.emails[eid].update(props)
        self.log.append(("u", eid))

    def destroy(self, eid):
        del self.emails[eid]
        self.log.append(("d", eid))

    def method(self, name, args, cid):
        if name == "Mailbox/get":
            return [name, {"list": self.mailboxes, "state": "m"}, cid]
        if name == "Email/query":
            if self.on_query:
                self.on_query(args)
            f = args.get("filter") or {}
            after, before = f.get("after"), f.get("before")
            ids = sorted(
                (
                    i
                    for i in self.emails
                    if (after is None or self.emails[i]["receivedAt"] >= after)
                    and (before is None or self.emails[i]["receivedAt"] < before)
                ),
                key=lambda i: (self.emails[i]["receivedAt"], i),
            )
            pos, limit = args.get("position", 0), args.get("limit", 256)
            out = {"ids": ids[pos : pos + limit], "queryState": self.state()}
            if args.get("calculateTotal"):
                out["total"] = len(ids)
            return [name, out, cid]
        if name == "Email/get":
            got = [self.emails[i] for i in args["ids"] if i in self.emails]
            return [name, {"list": got, "state": self.state()}, cid]
        if name == "Email/changes":
            if self.lost_history:
                self.lost_history = False  # only the old state is gone
                return ["error", {"type": "cannotCalculateChanges"}, cid]
            since = int(args["sinceState"])
            new = self.log[since : since + args["maxChanges"]]
            c, u, d = [], [], []
            for kind, eid in new:
                {"c": c, "u": u, "d": d}[kind].append(eid)
            return [
                name,
                {
                    "created": [i for i in c if i not in d],
                    "updated": [i for i in u if i not in c and i not in d],
                    "destroyed": d,
                    "newState": str(since + len(new)),
                    "hasMoreChanges": since + len(new) < len(self.log),
                },
                cid,
            ]
        return ["error", {"type": "unknownMethod"}, cid]


class ExporterTest(unittest.TestCase):
    def setUp(self):
        self.srv = FakeServer()
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)

    def tearDown(self):
        self.srv.httpd.shutdown()
        self.dir.cleanup()

    def run_sync(self):
        return Exporter(Jmap(self.srv.url, TOKEN), self.root).sync()

    def verify(self):
        return Exporter(Jmap(self.srv.url, TOKEN), self.root).verify()

    def files(self):
        return sorted(str(p.relative_to(self.root)) for p in self.root.rglob("*") if p.is_file() and ".cf-export" not in p.parts)

    def test_full_then_incremental(self):
        self.srv.add("e1", b"Subject: one\r\n\r\nhi\r\n", "mi", {"$seen": True})
        self.srv.add("e2", b"Subject: two\r\n\r\nyo\r\n", "mc")
        self.assertEqual(self.run_sync()["created"], 2)
        self.assertEqual(
            self.files(),
            [
                ".Projects.Client_A/cur/1796119200.e2.cf-mail-server:2,",
                "cur/1796119200.e1.cf-mail-server:2,S",
            ],
        )
        self.assertEqual((self.root / "cur/1796119200.e1.cf-mail-server:2,S").read_bytes(), self.srv.blobs["be1"])
        self.assertEqual(self.verify(), [])

        # Archive e1 and flag it, destroy e2, receive e3.
        self.srv.update("e1", mailboxIds={"ma": True}, keywords={"$seen": True, "$flagged": True})
        self.srv.destroy("e2")
        self.srv.add("e3", b"Subject: three\r\n\r\n", "mi")
        self.assertEqual(self.run_sync(), {"created": 1, "updated": 1, "destroyed": 1})
        self.assertEqual(
            self.files(),
            [
                ".Archive/cur/1796119200.e1.cf-mail-server:2,FS",
                ".Projects.Client_A/cur/1796119200.e2.cf-mail-server:2,",
                "cur/1796119200.e3.cf-mail-server:2,",
            ],
        )
        manifest = json.loads((self.root / ".cf-export/manifest.json").read_text())
        self.assertTrue(manifest["emails"]["e2"]["destroyed"])
        self.assertEqual(manifest["emails"]["e3"]["sha256"], hashlib.sha256(b"Subject: three\r\n\r\n").hexdigest())
        self.assertEqual(self.verify(), [])

    def test_follows_a_renamed_or_moved_mailbox(self):
        self.srv.add("e1", b"Subject: one\r\n\r\n", "mc")
        self.srv.add("e2", b"Subject: two\r\n\r\n", "mp")
        self.run_sync()
        # Projects is renamed and Client.A moves under Archive; no email changes.
        self.srv.mailboxes[2]["name"] = "Work"
        self.srv.mailboxes[3]["parentId"] = "ma"
        self.assertEqual(self.run_sync(), {"created": 0, "updated": 0, "destroyed": 0})
        self.assertEqual(
            self.files(),
            [
                ".Archive.Client_A/cur/1796119200.e1.cf-mail-server:2,",
                ".Work/cur/1796119200.e2.cf-mail-server:2,",
            ],
        )
        self.assertEqual(self.verify(), [])

    def test_revisits_an_email_whose_other_mailbox_now_ranks_first(self):
        self.srv.add("e1", b"Subject: one\r\n\r\n", "ma")
        self.srv.emails["e1"]["mailboxIds"]["mp"] = True
        self.run_sync()
        self.assertEqual(self.files(), [".Archive/cur/1796119200.e1.cf-mail-server:2,"])
        # Renaming Projects, whose folder holds nothing, makes it rank before Archive.
        self.srv.mailboxes[2]["name"] = "Accounts"
        self.run_sync()
        self.assertEqual(self.files(), [".Accounts/cur/1796119200.e1.cf-mail-server:2,"])
        self.assertEqual(self.verify(), [])

    def test_reconciles_a_legacy_manifest_once_and_saves_after_moving(self):
        self.srv.add("e1", b"Subject: one\r\n\r\n", "mp")
        self.run_sync()
        path = self.root / ".cf-export/manifest.json"
        manifest = json.loads(path.read_text())
        # An older exporter's manifest: no mailbox record, entries without their mailboxes, and
        # a mailbox renamed before this run.
        del manifest["boxes"]
        del manifest["emails"]["e1"]["mailboxIds"]
        path.write_text(json.dumps(manifest))
        self.srv.mailboxes[2]["name"] = "Work"
        ex = Exporter(Jmap(self.srv.url, TOKEN), self.root)
        ex.load_mailboxes()
        ex.refolder()
        # Saved before any Email/changes call could fail.
        saved = json.loads(path.read_text())
        self.assertEqual(saved["emails"]["e1"]["path"], ".Work/cur/1796119200.e1.cf-mail-server:2,")
        self.assertEqual(saved["emails"]["e1"]["mailboxIds"], ["mp"])
        self.assertIn("boxes", saved)
        self.assertEqual(self.verify(), [])

    def test_reconciles_files_a_failed_refolder_moved(self):
        self.srv.add("e1", b"Subject: one\r\n\r\n", "mp")
        self.srv.add("e2", b"Subject: two\r\n\r\n", "mp")
        self.run_sync()
        self.srv.mailboxes[2]["name"] = "Work"
        ex = Exporter(Jmap(self.srv.url, TOKEN), self.root)
        place, calls = ex.place, []

        def failing(email):
            calls.append(email["id"])
            if len(calls) == 2:
                raise OSError("disk full")
            place(email)

        ex.place = failing
        with self.assertRaises(OSError):
            ex.sync()
        # e1 moved but the manifest still names its old path; then it is destroyed.
        self.assertIn(".Work/cur/1796119200.e1.cf-mail-server:2,", self.files())
        self.srv.destroy("e1")
        self.run_sync()
        manifest = json.loads((self.root / ".cf-export/manifest.json").read_text())
        self.assertEqual(manifest["emails"]["e1"]["path"], ".Work/cur/1796119200.e1.cf-mail-server:2,")
        self.assertTrue(manifest["emails"]["e1"]["destroyed"])
        self.assertNotIn("moving", manifest)
        self.assertEqual(self.verify(), [])

    def test_resyncs_when_history_is_gone_and_verify_catches_damage(self):
        self.srv.add("e1", b"one", "mi")
        self.run_sync()
        self.srv.add("e2", b"two", "ma")
        self.srv.lost_history = True
        self.run_sync()
        self.assertEqual(len(self.files()), 2)
        self.assertEqual(self.verify(), [])
        (self.root / "cur/1796119200.e1.cf-mail-server:2,").write_bytes(b"changed")
        self.srv.add("e3", b"three", "mi")
        problems = self.verify()
        self.assertIn("e1: content differs from manifest", problems)
        self.assertIn("server has 3 emails, archive has 2", problems)

    def test_token_stays_on_the_jmap_origin(self):
        with self.assertRaises(ValueError):
            Jmap("http://mail.example.com", TOKEN)
        self.srv.api_base = "http://127.0.0.2:1"
        with self.assertRaises(ValueError):
            Jmap(self.srv.url, TOKEN)
        self.srv.api_base = None
        self.srv.add("e1", b"one", "mi")
        self.srv.redirect_downloads = True
        with self.assertRaises(export.urllib.error.HTTPError):
            self.run_sync()

    def test_refuses_bad_ids_and_keeps_the_state_dir(self):
        self.srv.mailboxes.append({"id": "mx", "name": "cf-export", "parentId": None, "role": None})
        self.assertEqual(folder_names(self.srv.mailboxes)["mx"], "._cf-export")
        self.srv.add("../../x", b"bad", "mi")
        with self.assertRaises(ValueError):
            self.run_sync()

    def walk(self, destroy_on_call):
        calls = []

        def hook(args):
            calls.append(args)
            for eid in destroy_on_call.get(len(calls), []):
                self.srv.destroy(eid)

        self.srv.on_query = hook
        old = export.PAGE
        export.PAGE = 2
        try:
            self.run_sync()
        finally:
            export.PAGE = old
        return json.loads((self.root / ".cf-export/manifest.json").read_text())["emails"]

    def test_walk_catches_emails_skipped_by_a_destroy(self):
        for i in range(1, 6):
            self.srv.add(f"e{i}", f"m{i}".encode(), "mi", at=f"2026-12-01T10:00:0{i}Z")
        # e1 goes after the first page; position paging would then skip e3.
        emails = self.walk({2: ["e1"]})
        self.assertEqual(sorted(emails), ["e1", "e2", "e3", "e4", "e5"])
        self.assertTrue(emails["e1"].get("destroyed"))

    def test_walk_steps_through_a_second_with_more_than_a_page(self):
        for i in range(1, 8):
            self.srv.add(f"e{i}", f"m{i}".encode(), "mi", at="2026-12-01T10:00:00Z")
        emails = self.walk({2: ["e1"], 3: ["e2"], 4: ["e3"]})
        live = sorted(i for i, e in emails.items() if not e.get("destroyed"))
        self.assertEqual(live, ["e4", "e5", "e6", "e7"])
        self.assertEqual(self.verify(), [])

    def test_second_scan_needs_one_query_state(self):
        for i in range(1, 7):
            self.srv.add(f"e{i}", f"m{i}".encode(), "mi", at="2026-12-01T10:00:00Z")
        calls = []

        def hook(args):
            calls.append(args)
            # Between two pages of the per-second scan: one destroy and one arrival in the same
            # second keep the total unchanged while shifting positions.
            if len(calls) == 4:
                self.srv.destroy("e1")
                self.srv.add("e7", b"m7", "mi", at="2026-12-01T10:00:00Z")

        self.srv.on_query = hook
        old = export.PAGE
        export.PAGE = 2
        try:
            self.run_sync()
            self.run_sync()
        finally:
            export.PAGE = old
        emails = json.loads((self.root / ".cf-export/manifest.json").read_text())["emails"]
        live = sorted(i for i, e in emails.items() if not e.get("destroyed"))
        self.assertEqual(live, ["e2", "e3", "e4", "e5", "e6", "e7"])
        self.assertEqual(self.verify(), [])

    def test_refuses_userinfo_in_session_urls(self):
        self.srv.download_template = "{base}{{blobId}}@127.0.0.2/x"
        self.srv.add("e1", b"one", "mi")
        with self.assertRaises(ValueError):
            self.run_sync()

    def test_one_export_at_a_time(self):
        self.srv.add("e1", b"one", "mi")
        holder = Exporter(Jmap(self.srv.url, TOKEN), self.root)
        with holder.locked():
            with self.assertRaises(export.Busy):
                self.run_sync()
        self.assertEqual(self.run_sync()["created"], 1)
        # Temp files carry the PID, so two writers never share one.
        self.assertEqual(list((self.root / "tmp").iterdir()), [])

    def test_retries_dropped_connections(self):
        client = Jmap(self.srv.url, TOKEN)
        real = client.opener.open
        failures = [ConnectionResetError(), TimeoutError(), export.http.client.IncompleteRead(b"")]

        def flaky(req, timeout):
            if failures:
                raise failures.pop(0)
            return real(req, timeout=timeout)

        client.opener.open = flaky
        old = export.time.sleep
        export.time.sleep = lambda _s: None
        try:
            self.assertIn("list", client.call("Mailbox/get", {"ids": None}))
        finally:
            export.time.sleep = old

    def test_folder_names_stay_distinct_and_short(self):
        boxes = [
            {"id": "a", "name": "cf-export", "parentId": None, "role": None},
            {"id": "b", "name": "Child", "parentId": "a", "role": None},
            {"id": "c", "name": "P", "parentId": None, "role": None},
            {"id": "d", "name": "cf-export", "parentId": "c", "role": None},
            {"id": "e", "name": "x" * 300, "parentId": None, "role": None},
            {"id": "f", "name": "x" * 301, "parentId": None, "role": None},
        ]
        names = folder_names(boxes)
        self.assertEqual(names["a"], "._cf-export")
        self.assertEqual(names["b"], "._cf-export.Child")
        self.assertEqual(names["d"], ".P.cf-export")
        self.assertLessEqual(len(names["e"].encode()), 255)
        self.assertNotEqual(names["e"], names["f"])

    def test_helpers(self):
        self.assertEqual(flags({"$seen": True, "$answered": True, "$junk": True}), "RS")
        names = folder_names(self.srv.mailboxes)
        self.assertEqual(names["mi"], "")
        self.assertEqual(names["mc"], ".Projects.Client_A")
        boxes = {m["id"]: m for m in self.srv.mailboxes}
        self.assertEqual(primary_mailbox({"ma": True, "mi": True}, boxes), "mi")
        self.assertIsNone(primary_mailbox({}, boxes))

    def test_recovery_matches_pre_1970_files(self):
        self.assertEqual(export.FILE_NAME.match("-1.e1.cf-mail-server:2,S").group(1), "e1")
        self.assertEqual(export.FILE_NAME.match("17.e2.cf-mail-server:2,").group(1), "e2")
        self.assertIsNone(export.FILE_NAME.match("--1.e3.cf-mail-server:2,"))


if __name__ == "__main__":
    unittest.main()
