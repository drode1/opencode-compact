#!/usr/bin/env python3
"""Publish every GitHub release to the Forgejo pull mirror. Only adds, never deletes."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://git.eremezov.ru/api/v1/repos/e.remezov/opencode-compact"
GITHUB = "drode1/opencode-compact"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def call(url, method="GET", payload=None, data=None, content_type="application/json"):
    headers = {"Authorization": "token " + os.environ["FORGEJO_TOKEN"]}
    if payload is not None:
        data = json.dumps(payload).encode()
    if data is not None:
        headers["Content-Type"] = content_type
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    attempts = 3 if method == "GET" else 1
    for attempt in range(attempts):
        try:
            with OPENER.open(request, timeout=60) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return 404, b""
            raise SystemExit(f"Forgejo {method} {url}: HTTP {error.code}")
        except OSError:
            if attempt == attempts - 1:
                raise
            time.sleep(5)


def forgejo(path, method="GET", payload=None):
    status, raw = call(API + path, method, payload)
    return status, json.loads(raw) if raw else None


def gh(*args):
    for _ in range(3):
        result = subprocess.run(["gh", *args], capture_output=True)
        if result.returncode == 0:
            return result.stdout
        time.sleep(5)
    raise SystemExit(f"gh {args[0]} {args[1]} failed: {result.stderr.decode()[:300]}")


def github(path):
    return json.loads(gh("api", f"repos/{GITHUB}/{path}"))


def wait_for_tag(tag):
    """The mirror must already hold the tag, or Forgejo would create its own."""
    expected = github(f"commits/{tag}")["sha"]
    for attempt in range(24):
        status, found = forgejo(f"/tags/{tag}")
        if status == 200:
            if found["commit"]["sha"] != expected:
                raise SystemExit(
                    f"{tag}: Forgejo and GitHub tags point to different commits"
                )
            return
        if attempt == 0:
            forgejo("/mirror-sync", "POST")
        time.sleep(5)
    raise SystemExit(f"{tag}: the tag did not reach the Forgejo mirror")


def sync(release, folder):
    tag = release["tag_name"]
    wait_for_tag(tag)
    wanted = {
        "tag_name": tag,
        "name": release["name"] or tag,
        "body": release["body"] or "",
        "prerelease": release["prerelease"],
    }
    status, target = forgejo(f"/releases/tags/{tag}")
    if status == 404:
        _, target = forgejo("/releases", "POST", wanted)
        print(f"{tag}: release created")
    elif not target["body"] and wanted["body"]:
        _, target = forgejo(f"/releases/{target['id']}", "PATCH", wanted)
    elif (target["name"], target["body"]) != (wanted["name"], wanted["body"]):
        print(f"::warning::{tag}: title or notes differ, left unchanged")

    existing = {asset["name"]: asset for asset in target.get("assets") or []}
    for asset in release["assets"]:
        name = asset["name"]
        gh(
            "release",
            "download",
            tag,
            "-R",
            GITHUB,
            "-D",
            folder,
            "-p",
            name,
            "--clobber",
        )
        with open(os.path.join(folder, name), "rb") as handle:
            content = handle.read()
        digest = hashlib.sha256(content).hexdigest()
        if name in existing:
            status, remote = call(existing[name]["browser_download_url"])
            if status != 200 or hashlib.sha256(remote).hexdigest() != digest:
                raise SystemExit(f"{tag}: Forgejo asset {name} differs from GitHub")
            print(f"{tag}: {name} matches sha256={digest}")
            continue
        boundary = "asset-" + digest[:32]
        body = (
            (
                f'--{boundary}\r\nContent-Disposition: form-data; name="attachment"; filename="{name}"\r\n'
                "Content-Type: application/octet-stream\r\n\r\n"
            ).encode()
            + content
            + f"\r\n--{boundary}--\r\n".encode()
        )
        query = urllib.parse.urlencode({"name": name})
        call(
            f"{API}/releases/{target['id']}/assets?{query}",
            "POST",
            data=body,
            content_type=f"multipart/form-data; boundary={boundary}",
        )
        print(f"{tag}: {name} uploaded sha256={digest}")


def main():
    if not os.environ.get("FORGEJO_TOKEN"):
        raise SystemExit(
            "The FORGEJO_TOKEN secret is not set: releases are not copied to Forgejo"
        )
    releases = [item for item in github("releases?per_page=100") if not item["draft"]]
    for release in reversed(releases):
        with tempfile.TemporaryDirectory() as folder:
            sync(release, folder)
    print(f"Synced releases: {len(releases)}")


if __name__ == "__main__":
    sys.exit(main())
