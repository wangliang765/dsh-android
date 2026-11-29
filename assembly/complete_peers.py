#!/usr/bin/env python3
"""Complete a pnpm-deploy payload with peer packages npm would auto-install.

Walks every package.json under <payload>/node_modules, simulates Node resolution
of each declared peerDependency from the declaring directory, and copies any
missing peer from the harness workspace's node_modules (real files, junctions
materialized) into the payload top level so every dependent can resolve it.

Usage: python complete_peers.py <payload-dir> <harness-root>
Exit code 1 when some peer cannot be found in the workspace index.
"""
import json
import os
import shutil
import sys

INTERNAL_SCOPES = ("@deepseek-ai",)


def load_manifest(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None


def build_index(harness_root):
    """Map package name -> real source directory inside the harness install."""
    index = {}
    direct = os.path.join(harness_root, "node_modules")
    for scope in INTERNAL_SCOPES:
        scope_dir = os.path.join(direct, scope)
        if os.path.isdir(scope_dir):
            for name in os.listdir(scope_dir):
                candidate = os.path.join(scope_dir, name)
                if load_manifest(os.path.join(candidate, "package.json")):
                    index.setdefault(f"{scope}/{name}", candidate)
    pnpm = os.path.join(direct, ".pnpm")
    if os.path.isdir(pnpm):
        for entry in os.listdir(pnpm):
            store_node_modules = os.path.join(pnpm, entry, "node_modules")
            if not os.path.isdir(store_node_modules):
                continue
            for name in os.listdir(store_node_modules):
                candidate = os.path.join(store_node_modules, name)
                if name.startswith("@"):
                    # Scoped directory: descend one more level.
                    if not os.path.isdir(candidate):
                        continue
                    for sub in os.listdir(candidate):
                        sub_candidate = os.path.join(candidate, sub)
                        manifest = load_manifest(os.path.join(sub_candidate, "package.json"))
                        if manifest and manifest.get("name"):
                            index.setdefault(manifest["name"], sub_candidate)
                    continue
                manifest = load_manifest(os.path.join(candidate, "package.json"))
                if manifest and manifest.get("name"):
                    index.setdefault(manifest["name"], candidate)
    # Workspace source fallback: packages never installed anywhere (patch-only
    # entries like dsh-bash-local) resolve from their source tree, whose built
    # lib/ and dist/ artifacts ship alongside.
    #
    # The native launcher moved between upstream versions
    # (native/landlock-run/packages/* -> native/system/packages/*), so probe
    # every layout we have seen rather than pinning one.
    for relative in (
        os.path.join("packages", "*", "*"),
        os.path.join("vendor", "*", "*"),
        os.path.join("vendor", "*"),
        os.path.join("apps", "*"),
        os.path.join("native", "landlock-run", "packages", "*"),
        os.path.join("native", "system", "packages", "*"),
    ):
        import glob
        for candidate in glob.glob(os.path.join(harness_root, relative)):
            manifest = load_manifest(os.path.join(candidate, "package.json"))
            if manifest and manifest.get("name"):
                index.setdefault(manifest["name"], candidate)
    return index


#: Directory names that mark a DOCUMENTATION tree inside an installed package:
#: manifests below them are example projects, never install roots on device,
#: and their dependencies are legitimately absent from the install. Treating
#: those deps as REQUIRED made the fixpoint loop fail on
#: @earendil-works/pi-coding-agent's examples/extensions/* (0.2.x).
EXAMPLE_DIR_NAMES = frozenset({"examples", "example", "samples", "templates", "fixtures"})


def is_vendored_example(manifest_dir, top_node_modules):
    """True when manifest_dir sits inside an installed package's example tree."""
    rel = os.path.relpath(manifest_dir, top_node_modules)
    return any(part.lower() in EXAMPLE_DIR_NAMES for part in rel.split(os.sep)[:-1])


def copy_real(src, dst):
    # NOTE: do NOT ignore "src" — shipped JS packages legitimately keep runtime
    # code under src/ (koffi ships src/koffi/index.js).
    shutil.copytree(
        src, dst,
        ignore=shutil.ignore_patterns(".git", "node_modules", "*.tsbuildinfo"),
        dirs_exist_ok=True,
    )

def collect_optional_peers(top_node_modules):
    """Names any package in the tree declares as an OPTIONAL peer dependency.

    Peers declared `optional: true` in peerDependenciesMeta are legitimately
    absent (ws's bufferutil, vite's sass/less/terser, vitest's browser
    backends, mcp-sdk's json-schema...). Treating them as failures made this
    script exit 1 on a perfectly good payload — invisible while the caller
    ignored exit codes, fatal now that rebuild-payload.ps1 checks them.

    Recomputed on every pass: the fixpoint loop COPIES packages, and a newly
    copied declarer (vitest in pass 1) introduces optional peers that were not
    in the tree when the set was first built (seen in pass 2).
    """
    optional = set()
    for current, _directories, files in os.walk(top_node_modules):
        if "package.json" not in files:
            continue
        manifest = load_manifest(os.path.join(current, "package.json"))
        if not manifest:
            continue
        for name, meta in (manifest.get("peerDependenciesMeta") or {}).items():
            if isinstance(meta, dict) and meta.get("optional") is True:
                optional.add(name)
    return optional


def main():
    payload, harness_root = sys.argv[1], sys.argv[2]
    top_node_modules = os.path.join(payload, "node_modules")
    index = build_index(harness_root)

    pending = {}
    for current, _directories, files in os.walk(top_node_modules):
        if "package.json" not in files:
            continue
        if is_vendored_example(current, top_node_modules):
            continue
        manifest = load_manifest(os.path.join(current, "package.json"))
        if not manifest:
            continue
        peers = manifest.get("peerDependencies") or {}
        for peer in peers:
            if not peer.startswith(INTERNAL_SCOPES):
                continue
            # Node resolution from the declaring package upward.
            satisfied = False
            probe = current
            while True:
                candidate = os.path.join(probe, "node_modules", peer, "package.json")
                if os.path.isfile(candidate):
                    satisfied = True
                    break
                if os.path.dirname(probe) == probe:
                    break
                probe = os.path.dirname(probe)
                if os.path.normpath(probe) == os.path.normpath(payload):
                    candidate = os.path.join(probe, "node_modules", peer, "package.json")
                    if os.path.isfile(candidate):
                        satisfied = True
                    break
            if not satisfied:
                pending[peer] = index.get(peer)

    missing = sorted(name for name, src in pending.items() if src is None)
    for name, src in sorted(pending.items()):
        if src is None:
            continue
        dst = os.path.join(top_node_modules, *name.split("/"))
        if os.path.exists(dst):
            continue
        copy_real(src, dst)
        print(f"hoisted {name}")

    # Loader entries resolve internal package NAMES at runtime (cordis.yml rows),
    # including packages that are merely devDependencies of the CLI and therefore
    # absent from a --prod deploy. Hoist every internal package the workspace
    # knows about so bare-name resolution always succeeds.
    hoisted_all = 0
    for name, src in sorted(index.items()):
        if not name.startswith(INTERNAL_SCOPES):
            continue  # unscoped workspace tooling (lint plugins etc.) is not loader-resolvable
        dst = os.path.join(top_node_modules, *name.split("/"))
        if os.path.exists(os.path.join(dst, "package.json")):
            continue
        copy_real(src, dst)
        hoisted_all += 1
    print(f"hoisted {hoisted_all} additional internal packages for name resolution")

    # Fixpoint pass: every package physically present under node_modules (deploy
    # output, hoisted sources) declares runtime deps; materialize any that are
    # missing from the pnpm store index so bare imports always resolve.
    for _pass in range(6):
        optional_peers = collect_optional_peers(top_node_modules)
        needed = {}
        for current, _directories, files in os.walk(top_node_modules):
            if "package.json" not in files:
                continue
            if is_vendored_example(current, top_node_modules):
                continue
            manifest = load_manifest(os.path.join(current, "package.json"))
            if not manifest:
                continue
            for section in ("dependencies", "peerDependencies"):
                for dep in (manifest.get(section) or {}):
                    if dep.startswith("node:"):
                        continue
                    if section == "peerDependencies" and dep in optional_peers:
                        continue  # absence is legitimate; declarer marked it optional
                    dst = os.path.join(top_node_modules, *dep.split("/"))
                    if not os.path.isfile(os.path.join(dst, "package.json")) and dep not in needed:
                        needed[dep] = index.get(dep)
        missing = sorted(name for name, src in needed.items() if src is None)
        copied = 0
        for name, src in sorted(needed.items()):
            if src is None:
                continue
            copy_real(src, os.path.join(top_node_modules, *name.split("/")))
            copied += 1
        print(f"fixpoint pass {_pass}: copied {copied}, missing {missing or 'none'}")
        if copied == 0:
            break

    if missing:
        # Unresolved REQUIRED dependency: a bare import would fail at runtime.
        print(f"peers satisfied this pass; UNRESOLVED REQUIRED deps: {missing}")
        sys.exit(1)
    print("peers satisfied this pass "
          f"({len(optional_peers)} optional peer name(s) honoured as absent-when-missing)")


if __name__ == "__main__":
    main()
