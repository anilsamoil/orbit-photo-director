"""Guarded bootstrap exercises the real CLI and a synthetic machine transport."""

import hashlib
import json
import sys

import pytest
import requests

from scripts import bootstrap_profile

APPROVAL = "676cdc50-dded-45d1-b09c-e28ee60a0b8a"
ORIGIN = "https://station.invalid"
DATE = "2026-01-01T00:00:00Z"
BEFORE = dict(id="personal:demo:first", name="First", priority=1, lat=0, lon=0, createdAt=DATE)
AFTER = dict(id="personal:demo:final", name="Café", priority=3, lat=10, lon=-10, createdAt=DATE)
HIDDEN = dict(removedCuratedIds=["hidden-1"], removedCuratedUpdatedAt=DATE)
SCOPE = dict(profileGeneration="generation-1", dataRevision="data-1")


def encode(data):
    return json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


class Machine:
    def __init__(self, root):
        self.path = root / APPROVAL
        self.path.mkdir(parents=True)
        source = encode(dict(profile="demo", targets=[dict(AFTER, _v2_note="Internal")]))
        self.source = self.path / "source.json"
        self.source.write_bytes(source)
        self.body = encode(
            dict(
                replacement=dict(targets=[AFTER]),
                **SCOPE,
                sourceApproval=APPROVAL,
                sourceSHA256=digest(source),
            )
        )
        self.approval = dict(
            profile="demo",
            origin=ORIGIN,
            revision=1,
            **SCOPE,
            sourceApproval=APPROVAL,
            sourceSHA256=digest(source),
            payloadSHA256=digest(self.body),
            removedSHA256=digest(encode(HIDDEN)),
        )
        self.save()
        self.pair = dict(profile="demo", targets=[BEFORE], **HIDDEN, **SCOPE, revision=1)
        self.sent = []
        self.fault = None

    def save(self):
        (self.path / "approval.json").write_bytes(encode(self.approval))

    def send(self, request, **kwargs):
        method = request.method
        self.sent.append(method)
        assert request.url == f"{ORIGIN}/api/profiles/demo/targets"
        assert kwargs["timeout"] == 30
        assert kwargs["allow_redirects"] is False
        assert request.headers["Cache-Control"] == "no-store"
        response = requests.Response()
        response.status_code = 200
        response._content = b"synthetic private response"
        response.url = request.url
        if self.fault == "redirect":
            response.status_code = 307
            response.headers["Location"] = "https://other.invalid/"
            return response
        if self.fault == "offline":
            raise requests.ConnectionError("synthetic private response")
        if method == "PUT":
            assert request.body == self.body
            assert request.headers["Content-Type"] == "application/json"
            assert request.headers.get("If-Match") == '"1"'
            payload = json.loads(request.body)
            if self.fault == "rollback":
                # Legacy handlePutTargets rejects a body lacking both top-level fields.
                assert {"targets", "removedCuratedIds"}.isdisjoint(payload)
                response.status_code = 400
                return response
            if self.fault in (403, 409, 428, 503):
                response.status_code = self.fault
                return response
            if request.headers["If-Match"] != f'"{self.pair["revision"]}"':
                response.status_code = 412
                return response
            self.pair.update(targets=payload["replacement"]["targets"], revision=2)
            if self.fault == "closed":
                response.status_code = 403
                return response
            if self.fault == "lost":
                raise requests.Timeout("synthetic private response")
        else:
            assert method == "GET"
        body = self.pair.copy()
        if self.fault == "rollback":
            body = {"targets": [BEFORE], **HIDDEN}
        elif self.fault == "bad-ack" and method == "PUT":
            body["profile"] = "other"
        elif self.fault == "stale-read" and method == "GET":
            body.update(revision=1, targets=[BEFORE])
        elif self.fault == "changed-hides" and method == "GET":
            body["removedCuratedIds"] = []
        elif self.fault == "wrong-targets" and method == "GET":
            body["targets"] = [BEFORE]
        response._content = encode(body)
        response.headers["ETag"] = f'"{self.pair.get("revision")}"'
        if self.fault == "weak":
            response.headers["ETag"] = 'W/"1"'
        return response


@pytest.fixture
def machine(tmp_path, monkeypatch):
    root = tmp_path / "store"
    machine = Machine(root)
    monkeypatch.setenv("OPD_BOOTSTRAP_STORE", str(root))
    monkeypatch.setenv("OPD_BOOTSTRAP_ORIGIN", ORIGIN)
    monkeypatch.setenv("OPD_CALIB_TOKEN", "synthetic-auth-only")
    monkeypatch.setattr(bootstrap_profile, "REPO_ROOT", tmp_path / "checkout")
    monkeypatch.setattr(bootstrap_profile, "DEFAULT_BASE", ORIGIN)
    monkeypatch.setattr(requests.Session, "send", lambda _, r, **kw: machine.send(r, **kw))
    return machine


def run(capsys, *options, origin=ORIGIN, profile="demo"):
    argv = ["bootstrap_profile.py", profile, "--base", origin, *options]
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(sys, "argv", argv)
        try:
            status = bootstrap_profile.main()
        except SystemExit as error:
            status = error.code
    out, err = capsys.readouterr()
    for private in (
        "synthetic private response",
        "synthetic-auth-only",
        "Café",
        "hidden-1",
        APPROVAL,
    ):
        assert private not in out + err
    return status, out + err


def preview(capsys):
    code, out = run(capsys, "--preview", APPROVAL)
    assert code == 0
    assert "added 1, changed 0, removed 1" in out
    return out.split("--reviewed ")[1].split()[0]


def apply(capsys, review, **kwargs):
    return run(capsys, "--apply", APPROVAL, "--reviewed", review, **kwargs)


def test_review_then_apply_exact_bytes_and_read_back_both_documents(machine, capsys):
    review = preview(capsys)
    assert machine.sent == ["GET"]
    code, out = apply(capsys, review)
    assert code == 0
    assert "verified" in out
    assert machine.sent == ["GET", "PUT", "GET"]
    assert machine.pair == dict(profile="demo", targets=[AFTER], revision=2, **SCOPE, **HIDDEN)


def test_stale_revision_never_resubmits(machine, capsys):
    review = preview(capsys)
    machine.pair.update(targets=[], revision=2)
    code, out = apply(capsys, review)
    assert code != 0 and "412" in out and "review" in out
    assert machine.sent == ["GET", "PUT"]
    assert machine.pair["targets"] == []


@pytest.mark.parametrize(
    "fault",
    [
        "source",
        "metadata",
        "approval",
        "view",
        "profile",
        "origin",
        "link",
        "digest",
        "generation",
        "data",
        "revision",
        "retired",
    ],
)
def test_review_cannot_move_or_change(machine, capsys, fault):
    review = preview(capsys)
    options = {}
    if fault == "source":
        machine.source.write_bytes(machine.source.read_bytes().replace(b"10", b"11"))
    elif fault == "metadata":
        machine.source.write_bytes(machine.source.read_bytes() + b"\n")
    elif fault == "approval":
        machine.approval["sourceApproval"] = "8c0714eb-3358-4f82-a25d-78882482f73d"
    elif fault == "view":
        review = "0" * 64
    elif fault == "profile":
        options["profile"] = "elsewhere"
    elif fault == "origin":
        options["origin"] = "https://other.invalid"
    elif fault == "link":
        target = machine.source.rename(machine.source.with_suffix(".saved"))
        machine.source.symlink_to(target)
    elif fault == "digest":
        machine.approval["payloadSHA256"] = "a" * 64
    elif fault == "generation":
        machine.approval["profileGeneration"] = "generation-2"
    elif fault == "data":
        machine.approval["dataRevision"] = "data-2"
    elif fault == "revision":
        machine.approval["revision"] = 2
    elif fault == "retired":
        machine.source.unlink()
    machine.save()
    assert apply(capsys, review, **options)[0] != 0
    assert machine.sent == ["GET"]


@pytest.mark.parametrize(
    "options",
    [
        ("--apply", APPROVAL),
        ("--apply", "../other", "--reviewed", "a" * 64),
        ("--reviewed", "a" * 64),
        ("--preview", APPROVAL, "--apply", APPROVAL),
        ("--preview", APPROVAL, "--dry-run"),
        ("--apply", APPROVAL, "--reviewed", ""),
    ],
)
def test_unguarded_options_never_fall_back(machine, capsys, options):
    assert run(capsys, *options)[0] != 0
    assert machine.sent == []


@pytest.mark.parametrize(
    "change",
    [
        {"revision": True},
        {"revision": 2},
        {"profile": "alias"},
        {"dataRevision": "later"},
        {"profileGeneration": "other"},
        {"removedCuratedUpdatedAt": None},
        {"removedCuratedIds": []},
        {"targets": [BEFORE, BEFORE]},
        {"targets": None},
    ],
)
def test_preview_must_match_canonical_pair(machine, capsys, change):
    machine.pair.update(change)
    assert run(capsys, "--preview", APPROVAL)[0] != 0
    assert machine.sent == ["GET"]


@pytest.mark.parametrize("fault", ["redirect", "weak", "offline", "rollback"])
def test_refuses_unverified_read(machine, capsys, fault):
    machine.fault = fault
    assert run(capsys, "--preview", APPROVAL)[0] != 0
    assert machine.sent == ["GET"]


@pytest.mark.parametrize("fault", ["redirect", "rollback", 403, 409, 428])
def test_no_retry_or_legacy_shape(machine, capsys, fault):
    review = preview(capsys)
    machine.fault = fault
    assert apply(capsys, review)[0] != 0
    assert machine.sent == ["GET", "PUT"]
    assert machine.pair["revision"] == 1


@pytest.mark.parametrize(
    "fault", ["lost", "bad-ack", 503, "stale-read", "changed-hides", "wrong-targets"]
)
def test_unknown_commit_requires_readback_without_replay(machine, capsys, fault):
    review = preview(capsys)
    machine.fault = fault
    code, out = apply(capsys, review)
    assert code != 0
    assert "retry" in out
    assert machine.sent == ["GET", "PUT", "GET"]
    assert machine.pair["revision"] == (1 if fault == 503 else 2)


@pytest.mark.parametrize(
    "bad", ["store", "checkout", "origin", "auth", "duplicate", "bad-digest", "unsafe"]
)
def test_configuration_or_export_failure_precedes_io(machine, capsys, monkeypatch, bad):
    if bad == "store":
        monkeypatch.delenv("OPD_BOOTSTRAP_STORE")
    elif bad == "checkout":
        monkeypatch.setattr(bootstrap_profile, "REPO_ROOT", machine.path.parent)
    elif bad == "origin":
        monkeypatch.setenv("OPD_BOOTSTRAP_ORIGIN", "https://different.invalid")
    elif bad == "auth":
        monkeypatch.delenv("OPD_CALIB_TOKEN")
    elif bad == "duplicate":
        raw = machine.source.read_bytes().replace(b"{", b'{"profile":"other",', 1)
        machine.source.write_bytes(raw)
        machine.approval["sourceSHA256"] = digest(raw)
        machine.save()
    elif bad == "bad-digest":
        machine.approval["removedSHA256"] = True
        machine.save()
    elif bad == "unsafe":
        machine.approval["revision"] = 2**53
        machine.save()
    assert run(capsys, "--preview", APPROVAL)[0] != 0
    assert machine.sent == []


def test_fresh_review_required_even_with_rebuilt_source_and_matching_new_digests(machine, capsys):
    review = preview(capsys)
    source = machine.source.read_bytes().replace(b"Internal", b"Changed")
    machine.source.write_bytes(source)
    machine.approval["sourceSHA256"] = digest(source)
    payload = json.loads(machine.body)
    payload["sourceSHA256"] = digest(source)
    machine.body = encode(payload)
    machine.approval["payloadSHA256"] = digest(machine.body)
    machine.save()
    assert apply(capsys, review)[0] != 0
    assert machine.sent == ["GET"]


def test_empty_hide_list_and_changed_target(machine, capsys):
    machine.pair["targets"] = [dict(AFTER, lat=1)]
    machine.pair["removedCuratedIds"] = []
    machine.approval["removedSHA256"] = digest(encode(dict(HIDDEN, removedCuratedIds=[])))
    machine.save()
    code, out = run(capsys, "--preview", APPROVAL)
    assert code == 0 and "added 0, changed 1, removed 0" in out
    assert apply(capsys, out.split("--reviewed ")[1].strip())[0] == 0
    assert machine.pair["removedCuratedIds"] == []


def test_pre_cutover_dry_run_and_default_selection_are_unchanged(machine, capsys, monkeypatch):
    profile = bootstrap_profile.REPO_ROOT / "data/profiles/demo"
    profile.mkdir(parents=True)
    (profile / "bootstrap.json").write_bytes(machine.source.read_bytes())
    calls = []

    def intercept(session, request, **kwargs):
        calls.append(request.method)
        assert request.url == f"{ORIGIN}/api/profiles/demo/targets"
        assert json.loads(request.body) == {"targets": [AFTER]}
        response = requests.Response()
        response.status_code = 200
        response._content = b'{"ok":true}'
        return response

    monkeypatch.setattr(requests.Session, "send", intercept)
    monkeypatch.setattr(sys, "argv", ["bootstrap_profile.py", "demo", "--dry-run"])
    assert bootstrap_profile.main() == 0
    assert calls == []
    assert "_v2_note" not in capsys.readouterr().out
    monkeypatch.setattr(sys, "argv", ["bootstrap_profile.py", "demo"])
    assert bootstrap_profile.main() == 0
    capsys.readouterr()
    assert calls == ["PUT"]


def test_approval_can_close_between_commit_and_acknowledgement(machine, capsys):
    review = preview(capsys)
    machine.fault = "closed"
    code, out = apply(capsys, review)
    assert code != 0
    assert "unverified" in out and "retry" in out
    assert machine.sent == ["GET", "PUT"]
    assert machine.pair["revision"] == 2


def test_preview_discloses_order_only_replacement(machine, capsys):
    machine.pair["targets"] = [BEFORE, AFTER]
    source = encode(dict(profile="demo", targets=[AFTER, BEFORE]))
    machine.source.write_bytes(source)
    machine.approval["sourceSHA256"] = digest(source)
    payload = json.loads(machine.body)
    payload["sourceSHA256"] = digest(source)
    payload["replacement"]["targets"] = [AFTER, BEFORE]
    machine.body = encode(payload)
    machine.approval["payloadSHA256"] = digest(machine.body)
    machine.save()
    code, out = run(capsys, "--preview", APPROVAL)
    assert code == 0
    assert "added 0, changed 0, removed 0" in out
    assert "Order changed" in out
    assert apply(capsys, out.split("--reviewed ")[1].strip())[0] == 0
    assert machine.pair["targets"] == [AFTER, BEFORE]


def test_preview_requires_an_independently_approved_body_digest(machine, capsys):
    machine.approval["payloadSHA256"] = "0" * 64
    machine.save()
    assert run(capsys, "--preview", APPROVAL)[0] != 0
    assert machine.sent == []
