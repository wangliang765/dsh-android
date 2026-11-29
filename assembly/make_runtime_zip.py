#!/usr/bin/env python3
"""Zip the deployed consumer payload into the APK asset archive.

pnpm 11's `deploy --legacy` produces an ISOLATED layout: top-level packages are
junctions into a node_modules/.pnpm virtual store, whose per-package sibling
dirs carry each consumer's OWN dependency versions. The device has no symlinks
from a plain zip walk, and collapsing everything into real top-level files
breaks multi-version resolution (an old lru-cache hoisted over the copy
hosted-git-info@9 needs → "LRUCache is not a constructor" at boot).

So the zip preserves the layout exactly:

- every REAL file is stored once, under its payload-relative real path (the
  walk does NOT descend through symlinks — their targets are walked at their
  own real locations inside .pnpm);
- every symlink/junction is recorded in a `links.txt` manifest as
  `LINK\t<link-path>\t<target-entry-path>` (both payload-relative, forward
  slashes); DshService recreates them as POSIX symlinks after extraction,
  which makes on-device resolution identical to the PC payload's;
- links whose target lies OUTSIDE the payload (pnpm `overrides: link:vendor/…`
  resolve into the workspace tree, e.g. @deepseek-ai/cosmokit) have nothing
  in-tree to point at, so their target tree is materialized INTO the zip under
  the link's path as real files.

Usage: python make_runtime_zip.py <payload-dir> <out-zip> <file=entry-name>...
"""
import os
import sys
import zipfile


def walk_payload(root):
    """Yield (abs-path, entry-path) for every real file, plus ('LINK', ...) rows.

    Entry paths are payload-relative with forward slashes. Targets of in-tree
    links map to the first walked entry path of their realpath; out-of-tree
    targets are walked inline and materialized under the link's entry path.
    """
    deferred_links = []
    emitted = set()
    visited = set()
    dir_real_to_path = {}
    stack = [root]
    while stack:
        current = stack.pop()
        real = os.path.realpath(current)
        if real in visited:
            continue
        visited.add(real)
        dir_real_to_path[real] = os.path.relpath(current, root).replace(os.sep, "/")
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            path = entry.path
            if entry.is_symlink():
                deferred_links.append((path, os.path.realpath(path)))
                # Not descended: the target's real location is walked (or the
                # link is dangling/external and handled below).
                continue
            if entry.is_dir():
                stack.append(path)
                continue
            rel = os.path.relpath(path, root).replace(os.sep, "/")
            if rel in emitted:
                continue
            emitted.add(rel)
            yield path, rel

    for link_path, target_real in deferred_links:
        link_rel = os.path.relpath(link_path, root).replace(os.sep, "/")
        target_rel = dir_real_to_path.get(target_real)
        if target_rel is not None:
            yield "LINK", f"LINK\t{link_rel}\t{target_rel}"
            continue
        # Dangling and out-of-tree links are not in dir_real_to_path. A target
        # that does not exist at all ships nothing; an external target
        # (workspace link:) is materialized under the link's path.
        if not os.path.isdir(target_real):
            continue
        yield from _materialize_external(target_real, root, link_rel)


def _materialize_external(target_real, root, link_rel):
    """Emit an out-of-tree link target as real files under link_rel.

    Nested symlinks are SKIPPED entirely: workspace `link:` targets (vendor
    packages) carry junctions into the workspace's own node_modules, which do
    not exist on device and would pull the whole workspace store into the zip.
    Their runtime dependencies resolve through the payload's own tree instead
    (the walk-up to hoisted top-level copies), so the packages ship as plain
    real files.
    """
    stack = [(target_real, "")]
    while stack:
        current, rel_prefix = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            if entry.is_symlink():
                continue
            entry_rel = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
            path = entry.path
            if entry.is_dir():
                stack.append((path, entry_rel))
                continue
            yield path, f"{link_rel}/{entry_rel}"


def main():
    payload_dir, out_zip = sys.argv[1], sys.argv[2]
    extras = []
    for pair in sys.argv[3:]:
        path, entry = pair.split("=", 1)
        extras.append((path, entry))
    written = 0
    links = []
    # Merge machine-generated user-plugin insert rows into the shipped
    # android.patch.yml without mutating the repo-tracked source file.
    generated = os.path.join(os.path.dirname(os.path.abspath(__file__)), "generated", "user-plugins.patch.yml")
    merged_patch = None
    if os.path.isfile(generated):
        with open(generated, encoding="utf-8") as handle:
            fragment = handle.read()
        for path, entry in extras:
            if entry == "android.patch.yml":
                with open(path, encoding="utf-8") as handle:
                    merged_patch = handle.read().rstrip("\n") + "\n\n" + fragment
                break
    with zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as target:
        for item in walk_payload(payload_dir):
            if isinstance(item, tuple) and item[0] == "LINK":
                links.append(item[1])
                continue
            full, rel = item
            target.write(full, rel)
            written += 1
        # links.txt: one line per junction, `LINK\t<link-path>\t<target-path>`.
        links.sort()
        target.writestr(zipfile.ZipInfo("links.txt"), "".join(line + "\n" for line in links))
        written += 1
        for path, entry in extras:
            if entry == "android.patch.yml" and merged_patch is not None:
                target.writestr(zipfile.ZipInfo(entry), merged_patch)
            else:
                target.write(path, entry)
            written += 1
    size = os.path.getsize(out_zip)
    print(f"{out_zip}: {written} entries ({len(links)} link row(s)), {size / (1 << 20):.0f} MB")


if __name__ == "__main__":
    main()
