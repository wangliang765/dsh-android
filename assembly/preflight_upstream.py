#!/usr/bin/env python3
"""Upstream-bump drift preflight for dsh-android.

Answers one question BEFORE a 30-60 minute rebuild: *what will break?*

Two phases, deliberately separable because they have very different costs:

  Phase A (git only, seconds)  -- structural assumptions against a target ref:
      required package paths, bundle row ids, agent-preset layout, package-tree
      depth (the copy loop silently misses deeper nesting), engines range,
      ripgrep wiring, session-format versions, sharp lazy-require contract.

  Phase B (payload tree, seconds) -- every text anchor of androidize_payload.py
      checked at once against the DEPLOYED payload. androidize itself is
      fail-loud, so it stops at the FIRST drifted anchor; this reports ALL of
      them in one pass, plus loader-row resolvability for android.patch.yml.

Usage:
  # fast structural sweep against a ref (no build needed)
  python assembly/preflight_upstream.py --ref dsh-v0.1.5-rc.2

  # anchor sweep against a deployed payload (run after pnpm deploy, before androidize)
  python assembly/preflight_upstream.py --payload assembly/payload/dsh

  # both
  python assembly/preflight_upstream.py --ref dsh-v0.1.5-rc.2 --payload assembly/payload/dsh

Exit code: 0 = no drift, 1 = drift found, 2 = usage/环境 error.

Design note: this script intentionally carries its OWN copy of the anchor
literals rather than importing them from androidize_payload.py, because that
file keeps them inline inside each patch function. Divergence between the two
is itself a failure mode, so --selfcheck (on by default) verifies that every
anchor line still appears in androidize_payload.py's source.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(HERE)
DEFAULT_UPSTREAM = os.environ.get("DSH_UPSTREAM", r"E:\code\deepseek-harness")
ANDROIDIZE = os.path.join(HERE, "androidize_payload.py")
PATCH_YML = os.path.join(REPO_ROOT, "patches", "android.patch.yml")
GENERATED_YML = os.path.join(HERE, "generated", "user-plugins.patch.yml")

OK, DRIFT, FAIL, INFO = "OK", "DRIFT", "FAIL", "INFO"
_results: list[tuple[str, str, str]] = []


def record(status: str, area: str, detail: str) -> None:
    _results.append((status, area, detail))


def git(repo: str, *args: str) -> tuple[int, str]:
    proc = subprocess.run(
        ["git", "-C", repo, *args],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    return proc.returncode, (proc.stdout or "").strip()


def git_show(repo: str, ref: str, path: str) -> str | None:
    code, out = git(repo, "show", f"{ref}:{path}")
    return out if code == 0 else None


def git_files(repo: str, ref: str) -> list[str]:
    code, out = git(repo, "ls-tree", "-r", "--name-only", ref)
    return out.splitlines() if code == 0 else []


# --------------------------------------------------------------------------
# Phase A -- structural checks (git only)
# --------------------------------------------------------------------------

#: Directories each build step hardcodes. Missing here = the step silently
#: produces an incomplete payload (worktree copy, landlock entry, bundles).
REQUIRED_PATHS = [
    "package.json",
    "apps/cli/package.json",
    "packages/bundle/base/cordis.patch.yml",
    "packages/bundle/web-app/cordis.patch.yml",
    # Preset layout history: <= 0.1.x shipped presets as *.cordis.yml inside
    # dsh-agent-presets; 0.2.x ships preset compositions as *.patch.yml bundle
    # patch files inside the web-app bundle (preset packages are code-only).
    "packages/bundle/web-app/presets/minimal.patch.yml",
    "packages/shell/bash-local/package.json",
]

#: Paths the build chain touches but tolerates missing (guarded by Test-Path /
#: isdir). Reported for awareness only -- a MISSING entry here is expected once
#: upstream retires the package, and must NOT gate a rebuild.
OPTIONAL_PATHS = [
    "native/landlock-run/packages/entry/package.json",
]

#: Row ids referenced by patches/android.patch.yml, and the bundle patch that
#: must still declare them. A vanished id means the overlay silently does
#: nothing (or fails loud at load), so it is checked by file content.
REQUIRED_ROWS = [
    ("packages/bundle/base/cordis.patch.yml", "bash-sandbox"),
    ("packages/bundle/base/cordis.patch.yml", "sandbox"),
    ("packages/bundle/base/cordis.patch.yml", "permission"),
    ("packages/bundle/web-app/cordis.patch.yml", "directory-picker"),
]

#: Packages the android overlay mounts by name.
REQUIRED_PACKAGE_NAMES = {
    "packages/shell/bash-local/package.json": "@deepseek-ai/dsh-bash-local",
}


def phase_a(repo: str, ref: str) -> None:
    code, head = git(repo, "rev-parse", "--verify", f"{ref}^{{commit}}")
    if code != 0:
        record(FAIL, "phaseA", f"ref not found: {ref}")
        return
    record(INFO, "phaseA", f"target {ref} = {head[:12]}")

    files = set(git_files(repo, ref))
    if not files:
        record(FAIL, "phaseA", "ls-tree returned nothing; is this a git repo?")
        return

    # A1 -- required paths
    for path in REQUIRED_PATHS:
        if path in files:
            record(OK, "A1 paths", path)
        else:
            record(DRIFT, "A1 paths", f"MISSING {path}")
    for path in OPTIONAL_PATHS:
        if path not in files:
            record(INFO, "A1 paths", f"optional path absent (build tolerates it): {path}")

    # A2 -- bundle row ids
    for path, row in REQUIRED_ROWS:
        content = git_show(repo, ref, path)
        if content is None:
            record(DRIFT, "A2 rows", f"{path} unreadable")
        elif re.search(rf"^\s*-?\s*id:\s*{re.escape(row)}\s*$", content, re.M):
            record(OK, "A2 rows", f"{row} in {os.path.basename(os.path.dirname(path))}")
        else:
            record(DRIFT, "A2 rows", f"row id '{row}' NOT in {path}")

    # A3 -- package names the overlay mounts
    for path, expect in REQUIRED_PACKAGE_NAMES.items():
        content = git_show(repo, ref, path)
        if content is None:
            record(DRIFT, "A3 names", f"{path} unreadable")
            continue
        try:
            name = json.loads(content).get("name")
        except ValueError:
            record(DRIFT, "A3 names", f"{path} not valid JSON")
            continue
        if name == expect:
            record(OK, "A3 names", f"{path} -> {name}")
        else:
            record(DRIFT, "A3 names", f"{path} declares '{name}', overlay expects '{expect}'")

    # A4 -- agent presets: where do *.cordis.yml presets live now?
    # Preset compositions: either layout the patcher handles.
    # - <= 0.1.x: *.cordis.yml under a presets/ directory
    # - 0.2.x:    *.patch.yml bundle patch files under packages/bundle/web-app/presets/
    preset_files = [f for f in files
                    if (f.endswith(".cordis.yml") or f.endswith(".patch.yml"))
                    and "/presets/" in f and not f.startswith("snapshots/")]
    system_presets = sorted({os.path.dirname(f) for f in preset_files
                             if "/tests/" not in f and "/fixtures/" not in f})
    if system_presets:
        record(INFO, "A4 presets", f"{len(system_presets)} shipped preset dirs, e.g. {system_presets[0]}")
        record(INFO, "A4 presets", f"names: {', '.join(os.path.basename(d) for d in system_presets)}")
    else:
        record(DRIFT, "A4 presets", "no shipped */presets/* preset composition files found -- "
                                     "preset_roots() walk path needs re-derivation")

    # A5 -- package tree depth. rebuild-payload.ps1 copies packages/<group>/<pkg>
    # ENTIRE directories and stage_worktree.py walks workspace members at depth 3;
    # a WORKSPACE member deeper than packages/<group>/<pkg> would be silently
    # skipped by the staging walk. Interior package.json files inside a member
    # (e.g. 0.2.x agent-preset's skills/dsh-doc/templates/*/package.json) are just
    # files of that member: copied whole, packed by the member's `files` field.
    # The membership contract lives in pnpm-workspace.yaml's globs, so a depth
    # drift is a GLOB change, not a stray nested package.json.
    workspace_yaml = git_show(repo, ref, "pnpm-workspace.yaml") or ""
    deep_globs = []
    for line in workspace_yaml.splitlines():
        m = re.match(r"\s*-\s*(.+?)\s*(?:#.*)?$", line)
        if not m:
            continue
        glob = m.group(1).strip().strip('"\'')
        if glob.startswith("packages/"):
            # Depth below the packages/ root: packages/*/* is the healthy
            # two-level member layout; anything deeper (or an open /** sweep)
            # could place a workspace member beyond the staging walk.
            tail = [p for p in glob[len("packages/"):].split("/") if p]
            if glob.endswith("/**") or len(tail) > 2:
                deep_globs.append(glob)
    deep_members = []
    for f in files:
        if not f.endswith("/package.json"):
            continue
        rel = f[len("packages/"):-len("/package.json")] if f.startswith("packages/") else None
        if rel is None or "/tests/" in f or "/fixtures/" in f or "/examples/" in f or "/node_modules/" in f:
            continue
        if len(rel.split("/")) > 2:
            deep_members.append(rel)
    if deep_globs:
        record(DRIFT, "A5 depth", f"pnpm-workspace globs reach deeper than packages/<group>/<pkg>: "
                                  f"{', '.join(deep_globs)} -- stage_worktree.py discover() walk needs "
                                  f"re-derivation (deep package.jsons seen: {', '.join(sorted(deep_members)[:5]) or 'none'})")
    elif deep_members:
        record(INFO, "A5 depth", f"{len(deep_members)} interior package.json(s) inside members (not workspace "
                                 f"members; copied whole by the tree copy): {', '.join(sorted(deep_members)[:5])}")
    else:
        record(OK, "A5 depth", "workspace globs keep every member at packages/<group>/<pkg>")

    # A6 -- engines vs the termux Node runtime (24.18.0)
    root_pkg = git_show(repo, ref, "package.json")
    if root_pkg:
        try:
            data = json.loads(root_pkg)
        except ValueError:
            data = {}
        node_range = (data.get("engines") or {}).get("node")
        version = data.get("version")
        record(INFO, "A6 engines", f"version={version} node={node_range}")
        if node_range and "24" not in node_range and ">=2" not in node_range:
            record(DRIFT, "A6 engines", f"node range '{node_range}' may exclude the shipped Node 24.18.0")
        else:
            record(OK, "A6 engines", "shipped Node 24.18.0 satisfies the declared range")

    # A7 -- ripgrep: install_ripgrep rewrites @vscode/ripgrep/lib/index.js
    rg_files = [f for f in files if "ripgrep" in f and f.endswith("package.json")]
    if rg_files:
        record(INFO, "A7 ripgrep", f"@vscode/ripgrep present ({len(rg_files)} manifest(s)); "
                                   f"pinned binary in patcher = 15.2.0")
    else:
        record(INFO, "A7 ripgrep", "no @vscode/ripgrep manifest in-tree (may be a transitive dep)")

    # A8 -- session format migrations: on-device sessions may need migration
    fmt = sorted(f for f in files if re.search(r"packages/session/session-format-v\d+-to-v\d+/package\.json$", f))
    if fmt:
        record(INFO, "A8 sessionfmt", f"{len(fmt)} migration package(s) present: "
                                      f"{', '.join(os.path.basename(os.path.dirname(f)) for f in fmt)}")
        record(INFO, "A8 sessionfmt", "verify on-device sessions created by the OLD port still open after upgrade")
    else:
        record(OK, "A8 sessionfmt", "no released session-format migrations in tree")

    # A9 -- sharp loading contract: the shim intercepts whatever 'sharp'
    # resolves to from attachment-local. That holds as long as sharp stays an
    # EXTERNAL dependency (deployed as its own package the shim replaces);
    # it breaks only if the lib bundles sharp inline (no node_modules lookup).
    # createLazyRequire (0.2.x) is a plain caller-relative require and is fine.
    att_manifest = git_show(repo, ref, "packages/attachment/attachment-local/package.json")
    sharp_dep = False
    if att_manifest:
        try:
            att = json.loads(att_manifest)
            sharp_dep = isinstance((att.get("dependencies") or {}).get("sharp"), str)
        except ValueError:
            pass
    sharp_src = git_show(repo, ref, "packages/attachment/attachment-local/src/sharp.ts")
    if sharp_dep:
        record(OK, "A9 sharp", "sharp stays an external dependency of attachment-local; "
                               "the shim package keeps intercepting resolution")
    elif sharp_src:
        record(DRIFT, "A9 sharp", "attachment-local no longer declares sharp as a dependency "
                                  "(bundled inline?) -- the shim can no longer intercept")

    # A10 -- user-plugin resolution leg. install_user_plugins registers port
    # plugins in the @deepseek-ai/dsh manifest dependencies; boot must walk
    # that manifest's dependency graph to make packages loader-visible.
    profile_src = git_show(repo, ref, "packages/boot/app-boot/src/profile.ts")
    if profile_src and ("collectInstallationScopePackages" in profile_src
                        or "profileDependencyNames" in profile_src):
        record(OK, "A10 plugins", "installation-scope dependency BFS still reads the dsh manifest "
                                  "(manifest-deps trick in install_user_plugins() stays valid)")
    elif profile_src and "healProfilesModuleFallback" in profile_src:
        record(OK, "A10 plugins", "healProfilesModuleFallback still present")
    elif profile_src:
        record(DRIFT, "A10 plugins", "installation-scope BFS not found in app-boot/src/profile.ts -- "
                                     "the manifest-deps trick in install_user_plugins() needs "
                                     "re-derivation for the new resolution mechanism")
    else:
        record(INFO, "A10 plugins", "packages/boot/app-boot/src/profile.ts not in tree (moved?)")

    # A11 -- first-party plugin-manager. The port's dsh-plugin-toggle (a web UI
    # for hot-toggling loader entries) existed because upstream had no plugin
    # manager; since it shipped one (plus the Plugins page), the toggle has
    # been retired from plugins/ and is no longer mounted.
    if any(f.startswith("packages/boot/plugin-manager/") for f in files):
        record(INFO, "A11 pmgr", "first-party plugin-manager present; dsh-plugin-toggle retired (covered upstream)")


# --------------------------------------------------------------------------
# Phase B -- text anchors against the deployed payload
# --------------------------------------------------------------------------

def _p(path: str) -> str:
    return os.path.join(*path.split("/"))


#: (patch function name, payload-relative target, [(label, literal), ...])
#: The first target found on disk wins, so pnpm layouts are handled by listing
#: candidates in preference order.
#:
#: IMPORTANT: a literal here describes a shape the patcher KNOWS HOW TO HANDLE,
#: so "no match" means the patcher would fail loud. Where the patcher tolerates
#: several upstream shapes, list an anchor per shape and treat ANY match as OK --
#: see SHAPE_TOLERANT below.
ANCHOR_GROUPS: list[tuple[str, list[str], list[tuple[str, str]]]] = [
    (
        "patch_session_link_fallback",
        [
            "node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js",
            "node_modules/.pnpm/@deepseek-ai+dsh-session-persistence-jsonl@*/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js",
        ],
        [
            ("publish block",
             "\t\tlet linked = false;\n"
             "\t\ttry {\n"
             "\t\t\tawait link(tmp, finalPath);\n"
             "\t\t\tlinked = true;\n"
             "\t\t} finally {\n"
             "\t\t\t/* v8 ignore next -- link failure is the TOCTOU/IO race guarded above; not reachable in test */\n"
             "\t\t\tif (!linked) await rm(tmp, { force: true });\n"
             "\t\t}\n"),
        ],
    ),
    (
        "patch_fs_local_write_link_fallback",
        [
            "node_modules/.pnpm/@deepseek-ai+dsh-fs-local@*/node_modules/@deepseek-ai/dsh-fs-local/lib/index.js",
            "node_modules/@deepseek-ai/dsh-fs-local/lib/index.js",
        ],
        [
            ("writeFileAtomic createIfAbsent (legacy)",
             "\t\tif (createIfAbsent !== void 0) try {\n"
             "\t\t\tawait linkFile(tempPath, absolutePath);\n"
             "\t\t} catch (error) {\n"
             "\t\t\tawait throwGuardedCreateFailure(error, absolutePath, createIfAbsent.displayPath, inspectPublicationTarget);\n"
             "\t\t}\n"),
            # 0.2.x inlined the option read into the condition and renamed the
            # guard's display-path argument to the surrounding local.
            ("writeFileAtomic createIfAbsent (options, 0.2.x)",
             "\t\tif (options.createIfAbsent) try {\n"
             "\t\t\tawait linkFile(tempPath, absolutePath);\n"
             "\t\t} catch (error) {\n"
             "\t\t\tawait throwGuardedCreateFailure(error, absolutePath, displayPath, inspectPublicationTarget);\n"
             "\t\t}\n"),
        ],
    ),
    (
        "patch_attachment_webp_fallback",
        ["node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js"],
        [
            # rc.2+ single-helper shape
            ("encode head (webp, rc.2+)",
             '\tconst { data, info } = await (mediaType === "image/webp" ? pipeline.webp({'),
            # pre-rc.2 two-helper shape
            ("encode head (pipeline, legacy)",
             '\tconst { data, info } = await (mediaType === "image/png" ? pipeline.png({'),
            ("encode head (image, legacy)",
             '\tconst { data, info } = await (mediaType === "image/png" ? image.png({'),
        ],
    ),
    (
        "patch_attachment_android_io",
        ["node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js"],
        [
            ("ancestor-fsync walk (legacy)",
             '\twhile (level !== stop) {\n'
             '\t\tconst parent = dirname(level);\n'
             '\t\tawait syncDirectory(parent);\n'),
            ("ancestor-fsync walk (rc.2+ loop)",
             '\t\tfor (let level = parent; level !== stop; level = dirname(level)) {\n'
             '\t\t\tawait syncDirectory(level);\n'),
            ("link->rename publish (legacy)",
             '\t\ttry {\n'
             '\t\t\tawait link(temporary, target);\n'
             '\t\t} catch (error) {\n'
             '\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */\n'
             '\t\t\tif (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;\n'),
            ("link->rename publish (rc.2+)",
             '\t\ttry {\n'
             '\t\t\tawait link(staged.path, target);\n'
             '\t\t} catch (error) {\n'
             '\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */\n'
             '\t\t\tif (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;\n'),
            ("cleanup unlink (legacy)",
             '\t\tawait syncDirectory(join(root, "objects"));\n'
             '\t\tawait unlink(temporary);\n'),
            ("cleanup unlink (rc.2+)",
             '\t\tawait unlink(staged.path);\n'),
        ],
    ),
]

#: Anchors where the patcher accepts SEVERAL upstream shapes. For these a group
#: passes when AT LEAST ONE anchor matches (a per-shape requirement would report
#: drift on every upstream version that uses only one of the shapes).
#:
#: Values are the minimum number of anchors that must match. The attachment IO
#: patch needs all three of its concerns, but each is satisfied by one of two
#: shapes, so it is validated by _REQUIRED_CONCERNS below instead.
SHAPE_TOLERANT = {
    "patch_attachment_webp_fallback": 1,
    # 0.2.x changed the createIfAbsent condition shape; either form patches.
    "patch_fs_local_write_link_fallback": 1,
}

#: For shape-tolerant groups: label prefixes forming distinct concerns, each of
#: which must be satisfied by at least one matching anchor.
REQUIRED_CONCERNS = {
    "patch_attachment_android_io": ["ancestor-fsync", "link->rename", "cleanup unlink"],
}

#: Idempotency markers: present = the patch was already applied, so a missing
#: anchor is expected and NOT drift.
ALREADY_MARKERS = {
    "patch_session_link_fallback": "ANDROID LINK FALLBACK",
    "patch_fs_local_write_link_fallback": "ANDROID LINK FALLBACK",
    "patch_attachment_webp_fallback": "SHIM_NO_WEBP",
    "patch_attachment_android_io": "ANDROID-IO-PATCH",
}


def _resolve_target(payload: str, candidates: list[str]) -> str | None:
    import glob
    for cand in candidates:
        if "*" in cand:
            hits = sorted(glob.glob(_p(os.path.join(payload, cand))))
            if hits:
                return hits[-1]
        else:
            full = _p(os.path.join(payload, cand))
            if os.path.isfile(full):
                return full
    return None


def phase_b(payload: str) -> None:
    if not os.path.isdir(payload):
        record(FAIL, "phaseB", f"payload dir not found: {payload}")
        return
    record(INFO, "phaseB", f"payload {payload}")

    for func, candidates, anchors in ANCHOR_GROUPS:
        target = _resolve_target(payload, candidates)
        if target is None:
            record(DRIFT, f"B {func}", "target file NOT FOUND (package renamed or no longer deployed?)")
            continue
        with open(target, encoding="utf-8", errors="replace") as handle:
            src = handle.read()
        if ALREADY_MARKERS[func] in src:
            record(OK, f"B {func}", "already applied (idempotency marker present)")
            continue
        matches = [label for label, literal in anchors if literal in src]
        missing = [label for label, _literal in anchors if _literal not in src]

        # Shape-tolerant groups: several anchors describe ALTERNATIVE upstream
        # shapes, so one match satisfies the group.
        if func in REQUIRED_CONCERNS:
            satisfied, unsatisfied = [], []
            for concern in REQUIRED_CONCERNS[func]:
                hit = [label for label in matches if label.startswith(concern)]
                (satisfied if hit else unsatisfied).append(concern)
            if unsatisfied:
                record(DRIFT, f"B {func}",
                       f"concern(s) unmatched: {', '.join(unsatisfied)} (matched: {', '.join(satisfied) or 'none'})")
            else:
                record(OK, f"B {func}", f"all {len(satisfied)} concern(s) matched: {', '.join(satisfied)}")
            continue

        minimum = SHAPE_TOLERANT.get(func)
        if minimum is not None:
            if len(matches) >= minimum:
                record(OK, f"B {func}", f"{len(matches)} known shape(s) matched: {', '.join(matches)}")
            else:
                record(DRIFT, f"B {func}", f"no known shape matched (tried: {', '.join(l for l, _ in anchors)})")
            continue

        if missing:
            record(DRIFT, f"B {func}", f"{len(missing)}/{len(anchors)} anchor(s) drifted: {', '.join(missing)}")
        else:
            record(OK, f"B {func}", f"all {len(anchors)} anchor(s) match")

    _phase_b_patch_rows(payload)


def _parse_patch_rows(path: str) -> list[tuple[str, str]]:
    """Extract (id, name) pairs from every `- insert:` block.

    Parsed as YAML (the rows carry nested contracts, e.g. the toggle's
    `inject: loader: {await: true}`, which regex slicing mis-handles). A parse
    failure is reported as drift rather than silently yielding no rows, because
    "no rows" and "unparseable file" have opposite meanings here.
    """
    if not os.path.isfile(path):
        return []
    try:
        import yaml
    except ImportError:
        record(DRIFT, "B rows", "pyyaml unavailable; cannot validate overlay rows")
        return []
    try:
        with open(path, encoding="utf-8") as handle:
            document = yaml.safe_load(handle)
    except Exception as error:  # noqa: BLE001 - any parse failure is drift
        record(DRIFT, "B rows", f"{os.path.basename(path)} is not valid YAML: {error}")
        return []
    if not isinstance(document, list):
        return []
    rows: list[tuple[str, str]] = []
    for block in document:
        if not isinstance(block, dict) or not isinstance(block.get("insert"), list):
            continue
        for row in block["insert"]:
            if not isinstance(row, dict):
                continue
            row_id, name = row.get("id"), row.get("name")
            if isinstance(row_id, str) and isinstance(name, str):
                rows.append((row_id, name))
    return rows


def _name_installed(payload: str, name: str) -> bool:
    return os.path.isdir(_p(os.path.join(payload, "node_modules", *name.split("/"))))


def _phase_b_patch_rows(payload: str) -> None:
    """Every `- insert:` row in the shipped patch must resolve inside the payload.

    This is the check that catches an overlay row pointing at a plugin the
    assembly no longer copies -- the failure mode that only shows up as a boot
    error on the device.
    """
    rows = _parse_patch_rows(PATCH_YML) + _parse_patch_rows(GENERATED_YML)
    if not rows:
        record(INFO, "B rows", "no insert rows found in android.patch.yml")
        return
    unresolved = []
    for row_id, name in rows:
        if _name_installed(payload, name):
            record(OK, "B rows", f"{row_id} -> {name}")
        else:
            unresolved.append(f"{row_id} -> {name}")
    if unresolved:
        record(DRIFT, "B rows",
               f"{len(unresolved)} mounted row(s) NOT resolvable in payload: {'; '.join(unresolved)}")


# --------------------------------------------------------------------------
# selfcheck -- anchor table vs the patcher's own literals
# --------------------------------------------------------------------------

def selfcheck() -> None:
    """Verify every anchor literal still appears in androidize_payload.py.

    Anchors are stored there as escaped single-line Python literals (often
    concatenated across lines), so the whole anchor is rarely contiguous.
    Checking each line's escaped form catches a patcher edit that would leave
    this table silently stale.

    Shape-tolerant groups legitimately reference shapes the re-derived patcher
    detects via `in src` membership tests; those literals ARE present in the
    patcher, so the same line-level check applies to them.
    """
    if not os.path.isfile(ANDROIDIZE):
        record(FAIL, "selfcheck", f"patcher not found: {ANDROIDIZE}")
        return
    with open(ANDROIDIZE, encoding="utf-8", errors="replace") as handle:
        patcher = handle.read()

    stale: list[str] = []
    for func, _candidates, anchors in ANCHOR_GROUPS:
        for label, literal in anchors:
            for line in literal.split("\n"):
                if not line:
                    continue
                escaped = line.replace("\t", "\\t").replace('"', '\\"')
                # The patcher writes literals with either quote style; compare
                # the escape-encoded payload only.
                if escaped not in patcher and line.replace("\t", "\\t") not in patcher:
                    stale.append(f"{func}:{label}")
                    break
    if stale:
        record(DRIFT, "selfcheck",
               f"{len(stale)} anchor line(s) not found in androidize_payload.py -- "
               f"table may be stale: {', '.join(stale[:5])}")
    else:
        record(OK, "selfcheck", "every anchor line still present in androidize_payload.py")


# --------------------------------------------------------------------------

def main() -> int:
    global DEFAULT_UPSTREAM  # noqa: PLW0603
    parser = argparse.ArgumentParser(description="dsh-android upstream-bump drift preflight")
    parser.add_argument("--ref", help="target git ref in the upstream checkout (e.g. dsh-v0.1.5-rc.2)")
    parser.add_argument("--repo", default=DEFAULT_UPSTREAM, help=f"upstream checkout (default {DEFAULT_UPSTREAM})")
    parser.add_argument("--payload", help="deployed payload dir (e.g. assembly/payload/dsh)")
    parser.add_argument("--no-selfcheck", action="store_true", help="skip anchor-table/patcher consistency check")
    args = parser.parse_args()

    if not args.ref and not args.payload:
        parser.error("pass --ref and/or --payload (or both)")
        return 2

    if not args.no_selfcheck:
        selfcheck()
    if args.ref:
        phase_a(args.repo, args.ref)
    if args.payload:
        phase_b(os.path.abspath(args.payload))

    width = max(len(area) for _s, area, _d in _results) if _results else 0
    print()
    for status, area, detail in _results:
        print(f"[{status:5}] {area:<{width}}  {detail}")

    drifts = [r for r in _results if r[0] == DRIFT]
    fails = [r for r in _results if r[0] == FAIL]
    print()
    print(f"summary: {len(drifts)} drift, {len(fails)} fatal, "
          f"{len([r for r in _results if r[0] == OK])} ok, "
          f"{len([r for r in _results if r[0] == INFO])} info")
    if fails:
        return 2
    return 1 if drifts else 0


if __name__ == "__main__":
    sys.exit(main())
