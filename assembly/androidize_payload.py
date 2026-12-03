#!/usr/bin/env python3
"""Android-ize a deployed payload in place before zipping.

Currently: force-disable every pty-backed row inside the shipped agent presets
— node-pty ships glibc native bindings that cannot load under Android's bionic
libc, and the preset roster eagerly imports all shipped presets at boot.

Layout history: through 0.1.x the presets were *.cordis.yml files inside the
dsh-agent-presets package; since 0.2.x they are preset-composition patch files
(*.patch.yml) shipped inside the web-app bundle and applied by the loader as
part of the bundle's ordered patch list. preset_roots() covers both shapes.
"""
import json
import os
import re
import sys


# Row names whose backing implementation cannot exist on Android. Two families:
#
# PTY family — allocates through node-pty (glibc/musl bindings, no bionic):
#   the terminal packages, plus the persistent shell tools, which drive
#   ctx.terminals.spawn (the same pty backend).
# PTC family — waits on the ptcRuntime service, which only exists when the
#   sandbox service does (0.2.x ptc-runtime mounts `sandbox`, and Android has
#   no kernel runner, so ptc-runtime is disabled in android.patch.yml):
#   workflow-ptc provides the workflowEngine the workflow tool consumes; the
#   PTC tool executor waits on ptcRuntime directly. A preset session whose
#   composition leaves any of these waiting fails agent-preset validation and
#   the preset is unusable in the picker, so the sweep pins them off.
# A plain `dsh-tool-bash` row spawns a pipe subprocess and must stay enabled
# (bash-local owns it).
TERMINAL_FAMILY_PREFIXES = (
    "@deepseek-ai/dsh-terminal",
    "@deepseek-ai/dsh-tool-bash-persistent",
    "@deepseek-ai/dsh-tool-pwsh-persistent",
    "@deepseek-ai/dsh-workflow-ptc",
    "@deepseek-ai/dsh-tool-workflow",
    "@deepseek-ai/dsh-tool-executor-ptc",
)


def _row_name(line):
    """The package name of a loader row's `name:` line, or None."""
    stripped = line.strip()
    if not stripped.startswith("name:"):
        return None
    return stripped[len("name:"):].strip().strip("'\"")


def is_terminal_row(line):
    name = _row_name(line)
    return bool(name) and any(name.startswith(prefix) for prefix in TERMINAL_FAMILY_PREFIXES)


def _count_enabled_terminal_rows(content):
    """Rows that would be ENABLED on Android: no disabled line following, or a
    disabled line that is not plain `true` (e.g. a win32-gated !!js expression
    evaluates false under `process.platform === 'android'`)."""
    lines = content.splitlines()
    enabled = 0
    for index, line in enumerate(lines):
        if not is_terminal_row(line):
            continue
        following = lines[index + 1].strip() if index + 1 < len(lines) else ""
        if not following.startswith("disabled:") or following == "disabled:":
            enabled += 1
        elif not re.match(r"^disabled:\s*true\s*(#.*)?$", following):
            enabled += 1
    return enabled


def disable_terminal_rows(path):
    """Force every pty-backed row off, keeping exactly one `disabled:` line.

    Replacement must CONSUME the original disabled line: leaving both the
    inserted `disabled: true` and the platform-gated expression produces a
    duplicated YAML mapping key, which the loader reports as a failed overlay
    parse and then SKIPS THE WHOLE BUNDLE silently (no fail-loud). Stray
    disabled lines left by an earlier buggy pass are collapsed the same way.
    """
    with open(path, encoding="utf-8") as handle:
        lines = handle.readlines()
    out = []
    changed = 0
    index = 0
    while index < len(lines):
        line = lines[index]
        if is_terminal_row(line):
            indent = line[: len(line) - len(line.lstrip())]
            following = lines[index + 1].rstrip("\n") if index + 1 < len(lines) else ""
            has_disabled = following.strip().startswith("disabled:")
            already_true = bool(has_disabled and re.match(r"^disabled:\s*true\s*(#.*)?$", following.strip()))
            out.append(line)
            if has_disabled:
                out.append(lines[index + 1])
                index += 2
            else:
                out.append(f"{indent}disabled: true  # android: pty/ptc backend unavailable\n")
                changed += 1
                index += 1
            # A platform-gated expression (rc.5 ships win32 gates) may evaluate
            # ENABLED on Android, so pin the row off unconditionally; drop the
            # replaced line plus any further stray disabled lines.
            if has_disabled and not already_true:
                out[-1] = f"{indent}disabled: true  # android: pty allocation unsupported (was: {following.strip()})\n"
                changed += 1
            while index < len(lines) and lines[index].strip().startswith("disabled:"):
                index += 1
                changed += 1
            continue
        out.append(line)
        index += 1
    if changed:
        with open(path, "w", encoding="utf-8", newline="\n") as handle:
            handle.writelines(out)
    return changed


def assert_terminal_rows_disabled(payload, used_roots, disabled, presets_seen):
    """Fail loud when the terminal-row sweep finds nothing to act on.

    node-pty cannot load under bionic: leaving a terminal row enabled crashes the
    preset roster at boot. This sweep is the only thing preventing that, so a
    silent zero (presets moved, layout renamed, or every row pre-disabled) is
    indistinguishable from success and must not pass as one.

    The check is deliberately on the SWEEP's reach, not on a row count: a future
    upstream that ships no terminal rows at all is fine and reports as such.
    """
    if not presets_seen or not used_roots:
        searched = "\n  ".join(preset_roots(payload))
        raise SystemExit(
            "disable_terminal_rows found NO preset files in any known root — the payload "
            "preset layout changed and node-pty rows would stay enabled.\n"
            "Searched:\n  %s\n"
            "Re-derive preset_roots() for the new layout." % searched
        )
    if disabled == 0:
        # Distinguish "already patched" from "no terminal rows upstream" by
        # re-scanning every used root for rows present but still enabled.
        still_enabled = 0
        for root, _count in used_roots:
            for path in _iter_preset_files(root):
                with open(path, encoding="utf-8") as handle:
                    content = handle.read()
                still_enabled += _count_enabled_terminal_rows(content)
        if still_enabled:
            raise SystemExit(
                "disable_terminal_rows left %d enabled pty-backed row(s) across %d preset file(s); "
                "the row shape drifted (indentation or key order)." % (still_enabled, presets_seen)
            )
        print("terminal sweep: no enabled pty-backed rows in this payload (upstream ships none)")
        return
    print(f"terminal sweep: {disabled} row(s) disabled across {presets_seen} preset file(s)")


def install_node_pty_stub(payload):
    """Replace node-pty with a lazy-throwing stub.

    dsh-subprocess-local imports node-pty statically but calls it only inside
    spawnTerminal; every other code path (pipe spawn, collect readers,
    tree-scoped termination) is pure node:child_process. The stub lets the
    module load under Android while keeping terminal allocation fail-loud.
    """
    target = os.path.join(payload, "node_modules", "node-pty")
    os.makedirs(target, exist_ok=True)
    with open(os.path.join(target, "package.json"), "w", encoding="utf-8", newline="\n") as handle:
        json.dump({
            "name": "node-pty",
            "version": "0.0.0-android-stub",
            "description": "Android assembly stub: terminal allocation throws; unused on this host",
            "main": "index.js",
        }, handle)
    with open(os.path.join(target, "index.js"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(
            "'use strict'\n"
            "// Android assembly stub (see docs/m1-notes.md): the real node-pty\n"
            "// native binding targets glibc/musl and cannot load under bionic.\n"
            "// Consumers on this host never reach these calls.\n"
            "module.exports = new Proxy({}, {\n"
            "  get() {\n"
            "    return function unavailable() {\n"
            "      throw new Error('node-pty stub: pty allocation is unsupported on Android')\n"
            "    }\n"
            "  },\n"
            "})\n"
        )
    print("installed node-pty android stub")


def install_native_stub(payload, name, version_note):
    """Install a stub package over a native-dependent module.

    For sharp, install a pure-JS metadata parser instead of a throw-everything
    Proxy — read_image calls sharp().metadata() on every invocation, so a
    throw-only stub turns the tool into a 100%-failure bug. The shim parses
    JPEG/PNG/WebP/GIF headers to provide format/width/height/alpha/orientation,
    which is enough for read_image's pass-through fast path. Pipeline
    operations that need real pixel data (resize/re-encode) still fail loud.
    """
    target = os.path.join(payload, "node_modules", name)
    os.makedirs(target, exist_ok=True)

    if name == "sharp":
        _install_sharp_js_shim(target)
        return

    with open(os.path.join(target, "package.json"), "w", encoding="utf-8", newline="\n") as handle:
        json.dump({
            "name": name,
            "version": f"0.0.0-{version_note}",
            "description": f"Android assembly stub: {name} native bindings are unavailable; calls throw",
            "main": "index.js",
        }, handle)
    with open(os.path.join(target, "index.js"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(
            "'use strict'\n"
            f"// Android assembly stub (see docs/m1-notes.md): real {name} native\n"
            "// bindings target glibc/musl and cannot load under bionic.\n"
            "module.exports = new Proxy({}, {\n"
            "  get() {\n"
            "    return function unavailable() {\n"
            f"      throw new Error('{name} stub: native-backed API is unsupported on Android')\n"
            "    }\n"
            "  },\n"
            "})\n"
        )
    print(f"installed {name} android stub")


def _install_sharp_js_shim(target):
    """Install the full pure-JS sharp replacement from assembly/sharp-shim/.

    v2 shim implements real pixel operations on top of three vendored
    zero-dependency libraries (jpeg-js decode/encode, pngjs, omggif):
    metadata(), raw().toBuffer(), resize(fit:'inside'), rotate() EXIF orient,
    .jpeg()/.png() re-encode. WebP stays header-only and fails loud with a
    SHIM_NO_WEBP* code, which patch_attachment_webp_fallback() converts into
    an oversized candidate so the caller's fallback loops skip it cleanly.
    """
    shim_src = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sharp-shim")
    index_src = os.path.join(shim_src, "index.js")
    vendor_src = os.path.join(shim_src, "vendor")
    if not (os.path.isfile(index_src) and os.path.isdir(vendor_src)):
        raise RuntimeError(
            "sharp-shim sources missing: expected %s (run once: "
            "npm install jpeg-js pngjs omggif in assembly/sharp-shim/vendor)" % index_src
        )
    import shutil as _shutil
    # Fresh target: no stale files from previous shim generations.
    if os.path.isdir(target):
        _shutil.rmtree(target)
    os.makedirs(target)
    with open(os.path.join(target, "package.json"), "w", encoding="utf-8", newline="\n") as handle:
        json.dump({
            "name": "sharp",
            "version": "0.34.5-android-js-shim2",
            "description": "Android pure-JS sharp shim v2: jpeg-js/pngjs/omggif-backed decode, resize, re-encode; WebP header-only",
            "main": "index.js",
        }, handle)
    _shutil.copyfile(index_src, os.path.join(target, "index.js"))
    _shutil.copytree(vendor_src, os.path.join(target, "vendor"))
    print("installed sharp android pure-JS shim v2 (jpeg/png pixel pipeline)")


def patch_attachment_webp_fallback(payload):
    """Teach dsh-attachment-local to skip unencodable WebP candidates.

    The shim cannot encode WebP, so any WebP rung of the quality ladder throws
    SHIM_NO_WEBP*. Upstream's encodeFirstWithinLimit treats a thrown candidate
    as fatal — it aborts the whole ladder instead of falling through to the
    next format or the shrink loop. This patch makes a SHIM_NO_WEBP* failure
    yield an always-oversized candidate instead: byte comparisons treat it as
    "does not fit", preserving the caller's normal fallback and shrink-to-fit
    behaviour. Real sharp output is unaffected (it never throws those codes).

    TWO SHAPES are supported, because upstream restructured this code:

    - rc.2+ : a single `encode(pipeline, mediaType, quality)` helper in
      lib/index.js whose body is one conditional expression. One call site, so
      one replacement.
    - rc.1- : the same logic inlined twice as `encode()` helpers distinguished
      by a `pipeline` / `image` local (the old `head_a` / `head_b` forms).

    Detection is by shape, not by version string, so a future rename of the
    helper does not resurrect the drift. Failure to match either shape is
    fail-loud.
    """
    rel = os.path.join("node_modules", "@deepseek-ai", "dsh-attachment-local", "lib", "index.js")
    path = os.path.join(payload, rel)
    with open(path, "r", encoding="utf-8", newline="") as handle:
        src = handle.read()
    if "SHIM_NO_WEBP" in src:
        print("attachment-local webp fallback already patched")
        return

    # --- Shape B (rc.2+): single helper, single call site. -----------------
    # Body looks like:
    #   async function encode(pipeline, mediaType, quality) {
    #     const { data, info } = await (mediaType === "image/webp" ? pipeline.webp({
    #       ...
    #     }) : pipeline.jpeg({ quality })).toBuffer({ resolveWithObject: true });
    new_head = '\tconst { data, info } = await (mediaType === "image/webp" ? pipeline.webp({'
    new_tail = (')).toBuffer({ resolveWithObject: true });\n'
                '\treturn {\n'
                '\t\tdata: new Uint8Array(data),')
    if new_head in src and new_tail in src:
        wrapped_head = ('\tlet data, info;\n'
                        '\ttry {\n'
                        '\t\t({ data, info } = await (mediaType === "image/webp" ? pipeline.webp({')
        wrapped_tail = (')).toBuffer({ resolveWithObject: true }));\n'
                        '\t} catch (error) {\n'
                        '\t\tif (error && typeof error.code === "string" && error.code.indexOf("SHIM_NO_WEBP") === 0) '
                        'return { data: { byteLength: Number.MAX_SAFE_INTEGER }, mediaType, width: 0, height: 0 };\n'
                        '\t\tthrow error;\n'
                        '\t}\n'
                        '\treturn {\n'
                        '\t\tdata: new Uint8Array(data),')
        if src.count(new_tail) != 1:
            raise RuntimeError(
                "attachment-local rc.2 encode() tail appears %d times (expected 1) — re-derive this patch"
                % src.count(new_tail)
            )
        src = src.replace(new_head, wrapped_head, 1).replace(new_tail, wrapped_tail, 1)
        with open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(src)
        print("patched attachment-local encode() -> SHIM_NO_WEBP becomes oversized candidate")
        return

    # --- Shape A (pre-rc.2): two inlined helpers. --------------------------
    head_a = '\tconst { data, info } = await (mediaType === "image/png" ? pipeline.png({'
    head_b = '\tconst { data, info } = await (mediaType === "image/png" ? image.png({'
    head_new = ('\tlet data, info;\n'
                '\ttry {\n'
                '\t\t({ data, info } = await (mediaType === "image/png" ? ')
    tail_old = (')).toBuffer({ resolveWithObject: true });\n'
                '\treturn {\n'
                '\t\tdata: new Uint8Array(data),')
    tail_new = (')).toBuffer({ resolveWithObject: true }));\n'
                '\t} catch (error) {\n'
                '\t\tif (error && typeof error.code === "string" && error.code.indexOf("SHIM_NO_WEBP") === 0) '
                'return { data: { byteLength: Number.MAX_SAFE_INTEGER }, mediaType, width: 0, height: 0 };\n'
                '\t\tthrow error;\n'
                '\t}\n'
                '\treturn {\n'
                '\t\tdata: new Uint8Array(data),')

    count = src.count(tail_old)
    if count == 2 and head_a in src and head_b in src:
        src = src.replace(head_a, head_new + 'pipeline.png({')
        src = src.replace(head_b, head_new + 'image.png({')
        src = src.replace(tail_old, tail_new)
        with open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(src)
        print("patched attachment-local encode() x2 (legacy shape) -> oversized candidate")
        return

    raise RuntimeError(
        "attachment-local encode() shape drifted: no known shape matched "
        "(rc.2 heads=%d tail=%d; legacy heads=%d/%d tails=%d) — re-derive this patch"
        % (src.count(new_head), src.count(new_tail), src.count(head_a), src.count(head_b), count)
    )


def patch_attachment_android_io(payload):
    """Fix two Android-fatal filesystem assumptions in dsh-attachment-local.

    1. ensureDurableDirectory walks from the storage directory up to the
       filesystem root fsyncing every ancestor. On Android the walk crosses
       /data/data (realpath /data/user/0), which app domains cannot open ->
       EACCES on the very first attachment commit. Ancestor syncs outside the
       app sandbox are impossible here, so make them best-effort: ignore
       EACCES/EPERM, propagate anything else.
    2. commitPreparedImageFile publishes objects via hardlink(2). This OEM ROM
       denies link(2) inside app data dirs (same SELinux restriction already
       handled for session-jsonl and fs-local). Fall back to rename(2), which
       is allowed, keeping the EEXIST digest-verification semantics: content
       addressing means a renamed object carries identical bytes.
    """
    rel = os.path.join("node_modules", "@deepseek-ai", "dsh-attachment-local", "lib", "index.js")
    path = os.path.join(payload, rel)
    with open(path, "r", encoding="utf-8", newline="") as handle:
        src = handle.read()

    applied = []

    # --- (1) ancestor fsync walk ------------------------------------------
    # The walk shape survived rc.2 verbatim; only its position in the file
    # moved (it now lives in publishStagedObject).
    walk_old = (
        '\twhile (level !== stop) {\n'
        '\t\tconst parent = dirname(level);\n'
        '\t\tawait syncDirectory(parent);\n'
    )
    walk_new = (
        '\twhile (level !== stop) {\n'
        '\t\tconst parent = dirname(level);\n'
        '\t\t// ANDROID-IO-PATCH: ancestors above the app sandbox cannot be opened;\n'
        '\t\t// treat EACCES/EPERM ancestor syncs as best-effort instead of fatal.\n'
        '\t\tawait syncDirectory(parent).catch((error) => {\n'
        '\t\t\tif (!(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM"))) throw error;\n'
        '\t\t});\n'
    )
    if walk_old in src:
        src = src.replace(walk_old, walk_new)
        applied.append("ancestor-fsync")
    elif 'for (let level = parent; level !== stop; level = dirname(level)) {\n\t\tawait syncDirectory(level);' in src:
        # rc.2+ form: the same ancestor walk expressed as a for-loop whose body
        # syncs `level` itself rather than its parent.
        loop_old = (
            '\t\tfor (let level = parent; level !== stop; level = dirname(level)) {\n'
            '\t\t\tawait syncDirectory(level);\n'
        )
        loop_new = (
            '\t\tfor (let level = parent; level !== stop; level = dirname(level)) {\n'
            '\t\t\t// ANDROID-IO-PATCH: ancestors above the app sandbox cannot be opened;\n'
            '\t\t\t// treat EACCES/EPERM ancestor syncs as best-effort instead of fatal.\n'
            '\t\t\tawait syncDirectory(level).catch((error) => {\n'
            '\t\t\t\tif (!(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM"))) throw error;\n'
            '\t\t\t});\n'
        )
        src = src.replace(loop_old, loop_new)
        applied.append("ancestor-fsync(rc2-loop)")

    # --- (2) link(2) publish -> rename(2) fallback -------------------------
    # Two shapes: the old inlined `temporary` local, and rc.2's
    # `staged.path` + `staged.sha256` form inside publishStagedObject.
    link_old = (
        '\t\ttry {\n'
        '\t\t\tawait link(temporary, target);\n'
        '\t\t} catch (error) {\n'
        '\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */\n'
        '\t\t\tif (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;\n'
        '\t\t\tif (digest$1(new Uint8Array(await readFile(target))) !== sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");\n'
        '\t\t}\n'
    )
    link_old_rc2 = (
        '\t\ttry {\n'
        '\t\t\tawait link(staged.path, target);\n'
        '\t\t} catch (error) {\n'
        '\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */\n'
        '\t\t\tif (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;\n'
        '\t\t\tif (await digestFile(target) !== staged.sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");\n'
        '\t\t}\n'
    )

    def build_link_new(src_expr, digest_expr):
        return (
            '\t\ttry {\n'
            '\t\t\tawait link(%s, target);\n'
            '\t\t} catch (error) {\n'
            '\t\t\t// ANDROID-IO-PATCH: this kernel denies link(2) inside app data dirs.\n'
            '\t\t\tconst errorCode = error instanceof Error && "code" in error ? error.code : void 0;\n'
            '\t\t\tif (errorCode === "EEXIST") {\n'
            '\t\t\t\tif (%s) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");\n'
            '\t\t\t} else if (errorCode === "EPERM" || errorCode === "EACCES" || errorCode === "EXDEV" || errorCode === "ENOSYS" || errorCode === "EINVAL") {\n'
            '\t\t\t\ttry {\n'
            '\t\t\t\t\tawait rename(%s, target);\n'
            '\t\t\t\t} catch (renameError) {\n'
            '\t\t\t\t\tif (!(renameError instanceof Error && "code" in renameError && renameError.code === "EEXIST")) throw renameError;\n'
            '\t\t\t\t}\n'
            '\t\t\t\tif (%s) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");\n'
            '\t\t\t} else {\n'
            '\t\t\t\tthrow error;\n'
            '\t\t\t}\n'
            '\t\t}\n'
        ) % (src_expr, digest_expr, src_expr, digest_expr)

    old_digest = 'digest$1(new Uint8Array(await readFile(target))) !== sha256'
    if link_old_rc2 in src:
        src = src.replace(
            link_old_rc2,
            build_link_new('staged.path', 'await digestFile(target) !== staged.sha256'),
        )
        applied.append("link-rename(rc2)")
    elif link_old in src:
        src = src.replace(link_old, build_link_new('temporary', old_digest))
        applied.append("link-rename")

    # --- (2b) alias publish: link(source, target) -> copy fallback ---------
    # publishImmutableAlias publishes a content-addressed object under an
    # alias path. Same link(2) denial as (2), but the fallback must COPY, not
    # rename: `source` is the canonical objects/<sha> entry, and renaming it
    # away would break every later lookup by digest. copyFile keeps both
    # paths, and the existing digest verification still guards the result.
    alias_probe = "\t\t\tawait link(source, target);\n"
    # The patched block keeps the original `await link(source, target);` line
    # (the link attempt stays; only the catch body changes), so the probe
    # alone cannot distinguish patched from unpatched — the marker can.
    if "ANDROID-IO-PATCH (alias)" in src:
        pass  # alias fallback already applied
    elif alias_probe in src:
        alias_old = (
            "\t\ttry {\n"
            "\t\t\tawait link(source, target);\n"
            "\t\t} catch (error) {\n"
            "\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */\n"
            "\t\t\tif (!(error instanceof Error && \"code\" in error && error.code === \"EEXIST\")) throw error;\n"
            "\t\t\tif (await digestFile(target) !== sha256) throw new AttachmentError(\"Stored attachment failed integrity verification.\", \"ATTACHMENT_CORRUPT\");\n"
            "\t\t}\n"
        )
        alias_new = (
            "\t\ttry {\n"
            "\t\t\tawait link(source, target);\n"
            "\t\t} catch (error) {\n"
            "\t\t\t// ANDROID-IO-PATCH (alias): this kernel denies link(2) inside app data dirs.\n"
            "\t\t\t// `source` is the canonical content-addressed object, so the fallback must\n"
            "\t\t\t// COPY, not rename: a rename would move the object out from under its\n"
            "\t\t\t// digest path and break later alias requests.\n"
            "\t\t\tconst aliasErrorCode = error instanceof Error && \"code\" in error ? error.code : void 0;\n"
            "\t\t\tif (aliasErrorCode === \"EEXIST\") {\n"
            "\t\t\t\tif (await digestFile(target) !== sha256) throw new AttachmentError(\"Stored attachment failed integrity verification.\", \"ATTACHMENT_CORRUPT\");\n"
            "\t\t\t} else if (aliasErrorCode === \"EPERM\" || aliasErrorCode === \"EACCES\" || aliasErrorCode === \"EXDEV\" || aliasErrorCode === \"ENOSYS\" || aliasErrorCode === \"EINVAL\") {\n"
            "\t\t\t\tawait copyFile(source, target);\n"
            "\t\t\t\tif (await digestFile(target) !== sha256) throw new AttachmentError(\"Stored attachment failed integrity verification.\", \"ATTACHMENT_CORRUPT\");\n"
            "\t\t\t} else {\n"
            "\t\t\t\tthrow error;\n"
            "\t\t\t}\n"
            "\t\t}\n"
        )
        if alias_old not in src:
            raise RuntimeError(
                "attachment-local alias publish (link(source, target)) shape drifted — "
                "re-derive the alias-copy fallback in patch_attachment_android_io"
            )
        src = src.replace(alias_old, alias_new)
        applied.append("alias-copy")

    # --- (3) tolerate ENOENT from the post-publish staging cleanup ---------
    # The rename fallback consumes the staging file, so the unconditional
    # cleanup unlink in the success path hits ENOENT and would misreport an
    # already-successful publish as ATTACHMENT_WRITE_FAILED.
    #
    # rc.2 simplified this to a bare `await unlink(staged.path);` right after
    # the link attempt (the old form was preceded by an objects-dir sync).
    unlink_old = (
        '\t\tawait syncDirectory(join(root, "objects"));\n'
        '\t\tawait unlink(temporary);\n'
    )
    unlink_old_rc2 = '\t\tawait unlink(staged.path);\n'
    unlink_new = (
        '\t\t// ANDROID-IO-PATCH: the rename fallback already consumed the staging\n'
        '\t\t// file; a missing temp object means the publish itself succeeded.\n'
        '\t\tawait unlink(%s).catch((cleanupError) => {\n'
        '\t\t\tif (!(cleanupError instanceof Error && "code" in cleanupError && cleanupError.code === "ENOENT")) throw cleanupError;\n'
        '\t\t});\n'
    )
    if unlink_old in src:
        src = src.replace(unlink_old, ('\t\tawait syncDirectory(join(root, "objects"));\n' + unlink_new) % 'temporary')
        applied.append("cleanup-unlink")
    elif unlink_old_rc2 in src:
        src = src.replace(unlink_old_rc2, unlink_new % 'staged.path')
        applied.append("cleanup-unlink(rc2)")

    if not applied:
        print("attachment-local android io already fully patched")
        return

    # (2)/(2b) need rename()/copyFile() imported; add what the bundle lacks.
    wanted_imports = []
    if any(a.startswith("link-rename") for a in applied):
        wanted_imports.append("rename")
    if "alias-copy" in applied:
        wanted_imports.append("copyFile")
    if wanted_imports:
        src, added = _ensure_named_imports(src, "node:fs/promises", wanted_imports)
        if added:
            print("attachment-local io: added imports %s" % ", ".join(added))

    # Require the full set: a partial application means the file is in a shape
    # this patch does not understand, which must not pass silently. The alias
    # concern joins the set only when upstream still ships the alias publish
    # site (probe above); its disappearance is a layout change, not a miss.
    expected = {a.split("(")[0] for a in applied}
    required = {"ancestor-fsync", "link-rename", "cleanup-unlink"}
    if "alias-copy" in expected:
        required.add("alias-copy")
    if expected != required:
        raise RuntimeError(
            "attachment-local io patch applied only %s (expected %s) — "
            "re-derive this patch for the new shape"
            % (", ".join(sorted(applied)), ", ".join(sorted(required)))
        )

    with open(path, "w", encoding="utf-8", newline="") as handle:
        handle.write(src)
    print("patched attachment-local io: " + ", ".join(applied))


def patch_node_addon_system_flock(payload):
    """Stub @deepseek-ai/node-addon-system's flock entry for Android.

    The session write lease (dsh-session-persistence-jsonl) arbitrates
    cross-process write ownership of a session directory with a non-blocking
    flock(2) taken through this native entry, which upstream ships only for
    glibc/musl linux and darwin — and the JS loader rejects every other
    platform before even trying (`flock is not supported on android-arm64`),
    killing every session write.

    Upstream itself ships the precedent for a no-op: the browser worker stubs
    this exact entry to immediate success because it is single-process ("the
    in-process write claim already excludes every writer"). The Android host
    runs exactly one node process per DSH_HOME, so cross-process exclusion is
    vacuous there too; the stub mirrors that rationale, keeps linux/darwin on
    the real binding (the PC smoke still exercises it), and fails loud if the
    module shape drifts.
    """
    import shutil as _shutil

    marker = "// ANDROID FLOCK STUB"
    original = (
        "function loadBinding() {\n"
        "    if (binding)\n"
        "        return binding;\n"
        "    const { platform, arch } = process;\n"
        "    if (platform !== 'linux' && platform !== 'darwin') {\n"
    )
    replacement = (
        "function loadBinding() {\n"
        "    if (binding)\n"
        "        return binding;\n"
        "    const { platform, arch } = process;\n"
        "    " + marker + ": bionic has no glibc/musl binding to load, and the\n"
        "    // Android host is single-process (one node per DSH_HOME), so\n"
        "    // cross-process exclusion is vacuous — mirror upstream's own\n"
        "    // browser-worker stub (immediate acquisition, errno 0).\n"
        "    if (platform === 'android') {\n"
        "        binding = { tryLock(_fd, resolve) { resolve(0); } };\n"
        "        return binding;\n"
        "    }\n"
        "    if (platform !== 'linux' && platform !== 'darwin') {\n"
    )
    patched = 0
    nm_root = os.path.join(payload, "node_modules")
    for dirpath, dirs, files in os.walk(nm_root):
        if os.path.basename(dirpath) != "lib":
            continue
        if os.path.basename(os.path.dirname(dirpath)) != "node-addon-system":
            continue
        candidate = os.path.join(dirpath, "flock.js")
        if not os.path.isfile(candidate):
            continue
        with open(candidate, encoding="utf-8") as handle:
            src = handle.read()
        if marker in src:
            patched += 1
            continue
        if original not in src:
            raise SystemExit(
                "node-addon-system flock.js shape drifted; update "
                "patch_node_addon_system_flock (" + candidate + ")"
            )
        src = src.replace(original, replacement)
        with open(candidate, "w", encoding="utf-8", newline="") as handle:
            handle.write(src)
        patched += 1
    if not patched:
        raise SystemExit(
            "no @deepseek-ai/node-addon-system flock.js found in the payload — "
            "the session lease cannot be patched; update patch_node_addon_system_flock"
        )
    print(f"patched {patched} node-addon-system flock.js copy(ies) -> android single-process stub")


def patch_app_boot_require_builtin(payload):
    """Make app-boot's internalModules() work without the native addon.

    0.2.x's profile-resolution interception reaches Node's internal module
    loader exclusively through the `node-addon-require-builtin` native addon,
    which upstream ships only for darwin/linux/win32 — there is no
    android-arm64 build, so boot dies at MODULE_NOT_FOUND inside app-boot.

    The Android launcher starts Node with --expose-internals (it has since M1,
    for cordis-plugin-loader's own requireInternal), which makes every internal
    id requirable directly. Patch internalModules() to the same two-step
    strategy hmr and the loader already use: direct require under
    --expose-internals, native addon otherwise (PC keeps the addon path, so
    the PC smoke still exercises the stock shape).
    """
    rel = os.path.join("node_modules", "@deepseek-ai", "dsh-app-boot", "lib", "index.js")
    path = os.path.join(payload, rel)
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    marker = "ANDROID-REQUIRE-BUILTIN-PATCH"
    if marker in src:
        print("app-boot require-builtin already patched")
        return

    original = (
        "function internalModules() {\n"
        "\tconst addon = createRequire(import.meta.url)(\"node-addon-require-builtin\");\n"
        "\tconst esmModule = addon.requireBuiltin(\"internal/modules/esm/loader\");\n"
    )
    replacement = (
        "function internalModules() {\n"
        "\t// " + marker + ": the require-builtin native addon has no android-arm64\n"
        "\t// build. The Android launcher starts Node with --expose-internals, which\n"
        "\t// makes internal ids requirable directly — the same two-step strategy\n"
        "\t// cordis-plugin-loader.requireInternal and dsh-hmr already use.\n"
        "\tconst requireInternalModule = (id) => {\n"
        "\t\tconst require = createRequire(import.meta.url);\n"
        "\t\tif (process.execArgv.includes(\"--expose-internals\")) try {\n"
        "\t\t\treturn require(id);\n"
        "\t\t} catch {}\n"
        "\t\treturn require(\"node-addon-require-builtin\").requireBuiltin(id);\n"
        "\t};\n"
        "\tconst esmModule = requireInternalModule(\"internal/modules/esm/loader\");\n"
    )
    if original not in src:
        raise SystemExit(
            "app-boot internalModules() shape drifted; update patch_app_boot_require_builtin"
        )
    src = src.replace(original, replacement)
    # The remaining addon call sites route through the same helper.
    for internal_id in (
        "internal/modules/cjs/loader",
        "internal/modules/helpers",
        "internal/modules/esm/utils",
        "internal/modules/esm/resolve",
    ):
        probe = f"addon.requireBuiltin(\"{internal_id}\")"
        if probe not in src:
            raise SystemExit(
                f"app-boot requireBuiltin call for {internal_id} drifted; "
                "update patch_app_boot_require_builtin"
            )
        src = src.replace(probe, f"requireInternalModule(\"{internal_id}\")")
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(src)
    print("patched app-boot internalModules() -> expose-internals first, addon fallback")


def install_koffi_stub(payload):
    """Replace koffi with an Android-safe stub that satisfies descriptor consumers.

    koffi's prebuilt bindings target glibc/musl and cannot init under bionic, so
    the package is replaced wholesale. What the stub must satisfy has grown
    across upstream versions:

    - rc.2 : `dsh-subprocess-local` evaluates `koffi.pointer("void")` at module
      scope. Descriptor factories must therefore be callable at import time.
    - 0.1.5-rc.2 : `dsh-win32-process` builds pointer/struct descriptors at module
      scope AND asserts their computed ABI sizes (`STARTUPINFOW.size === 104`,
      `PROCESS_INFORMATION.size === 24`), throwing on mismatch. That module is
      imported STATICALLY and unconditionally by `dsh-subprocess-local`, so a
      token-returning stub kills loader entry `subprocess` at boot on EVERY
      non-Windows host, Android included.

    So descriptors are now objects carrying a computed `size`, using the Win64
    ABI rules koffi follows (pointer = 8 bytes, naturally aligned; struct padded
    to its largest member's alignment). Real FFI still cannot work here: load()
    and open() throw fail-loud, and every reachable Android path is pure-node
    /proc code that never touches them.

    The size table is deliberately explicit rather than a general ABI solver:
    it must produce the documented sizes for the descriptors upstream actually
    builds, and an unknown type raises on use instead of silently guessing.
    """
    target = os.path.join(payload, "node_modules", "koffi")
    os.makedirs(target, exist_ok=True)
    with open(os.path.join(target, "package.json"), "w", encoding="utf-8", newline="\n") as handle:
        json.dump({
            "name": "koffi",
            "version": "0.0.0-android-stub",
            "description": "Android assembly stub: ABI-sized inert descriptors; load()/open() throw",
            "main": "index.js",
        }, handle)
    with open(os.path.join(target, "index.js"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(
            "'use strict'\n"
            "// Android assembly stub (see docs/patches.md): koffi's prebuilt bindings\n"
            "// target glibc/musl and cannot init under bionic. Descriptors must still\n"
            "// answer sizeOf(...) because dsh-win32-process asserts Win64 ABI sizes at\n"
            "// module scope; that module is imported statically by dsh-subprocess-local.\n"
            "const PTR = 8\n"
            "// Primitive sizes under the Win64 ABI (LLP64): pointers and 64-bit ints are\n"
            "// 8 bytes; long is 4 bytes (unlike LP64), which the struct layouts rely on.\n"
            "const PRIMITIVE = {\n"
            "  void: 0, bool: 1, char: 1, uchar: 1, int8: 1, uint8: 1,\n"
            "  short: 2, ushort: 2, int16: 2, uint16: 2, char16: 2, str16: PTR,\n"
            "  int: 4, uint: 4, int32: 4, uint32: 4, long: 4, ulong: 4,\n"
            "  int64: 8, uint64: 8, float: 4, double: 8,\n"
            "  intptr: PTR, uintptr: PTR, size_t: PTR, str: PTR, string: PTR,\n"
            "}\n"
            "const ALIGN = { 8: 8, 4: 4, 2: 2, 1: 1, 0: 1 }\n"
            "function unavailable() {\n"
            "  throw new Error('koffi stub: native FFI is unsupported on Android')\n"
            "}\n"
            "/** An inert type descriptor. `size` is what layout guards compare. */\n"
            "function descriptor(kind, size) {\n"
            "  const d = { __koffiAndroidStub: true, kind, size, alignment: ALIGN[size] || 1 }\n"
            "  d.toString = () => kind\n"
            "  d.sizeof = () => size\n"
            "  return d\n"
            "}\n"
            "function sizeOfType(spec) {\n"
            "  if (spec && typeof spec === 'object') {\n"
            "    if (typeof spec.size === 'number') return spec.size\n"
            "    return PTR  // unknown object treated as a pointer-sized handle\n"
            "  }\n"
            "  if (typeof spec === 'string') {\n"
            "    if (spec in PRIMITIVE) return PRIMITIVE[spec]\n"
            "    const m = /^(.+?)(\\d+)$/.exec(spec)\n"
            "    if (m && m[1] in PRIMITIVE) return PRIMITIVE[m[1]] * Number(m[2])\n"
            "    if (spec.endsWith('*') || spec.endsWith(']')) return PTR\n"
            "    return PTR\n"
            "  }\n"
            "  return PTR\n"
            "}\n"
            "/** Compute a struct's size with natural alignment + tail padding. */\n"
            "function structSize(members) {\n"
            "  let offset = 0, maxAlign = 1\n"
            "  for (const key of Object.keys(members)) {\n"
            "    const size = sizeOfType(members[key])\n"
            "    const align = size > 8 ? 8 : (ALIGN[size] || 1)\n"
            "    if (align > maxAlign) maxAlign = align\n"
            "    if (align > 1) offset = Math.ceil(offset / align) * align\n"
            "    offset += size\n"
            "  }\n"
            "  if (maxAlign > 1) offset = Math.ceil(offset / maxAlign) * maxAlign\n"
            "  return offset\n"
            "}\n"
            "const api = {\n"
            "  load: unavailable,\n"
            "  open: unavailable,\n"
            "  version: '0.0.0-android-stub',\n"
            "  instances: [],\n"
            "  pointer: (spec) => descriptor('pointer<' + String(spec) + '>', PTR),\n"
            "  alias: (name, spec) => descriptor(String(name), sizeOfType(spec)),\n"
            "  struct: (name, members) => descriptor('struct ' + String(name), structSize(members || {})),\n"
            "  array: (spec, length) => descriptor('array', sizeOfType(spec) * Number(length || 1)),\n"
            "  enum: () => descriptor('enum', 4),\n"
            "  union: (name, members) => {\n"
            "    let largest = 0\n"
            "    for (const key of Object.keys(members || {})) {\n"
            "      const size = sizeOfType(members[key])\n"
            "      if (size > largest) largest = size\n"
            "    }\n"
            "    return descriptor('union ' + String(name), largest)\n"
            "  },\n"
            "  sizeof: (spec) => sizeOfType(spec),\n"
            "  sizeOf: (spec) => sizeOfType(spec),\n"
            "  alignof: (spec) => descriptor('align', sizeOfType(spec)).alignment,\n"
            "  alignOf: (spec) => descriptor('align', sizeOfType(spec)).alignment,\n"
            "  decode: (spec, value) => value,\n"
            "  encode: (spec, value) => value,\n"
            "}\n"
            "module.exports = new Proxy(api, {\n"
            "  get(target, prop) {\n"
            "    if (prop in target) return target[prop]\n"
            "    if (typeof prop === 'symbol') return undefined\n"
            "    // Any other koffi entry point is inert: return a descriptor factory so\n"
            "    // module-scope descriptor construction never throws.\n"
            "    return (...args) => descriptor(String(prop), args.length > 1 ? PTR : PTR)\n"
            "  },\n"
            "})\n"
        )
    print("installed koffi android stub (ABI-sized descriptors)")


def _ensure_named_imports(source, module, names):
    """Add `names` to an existing ESM named import from `module`.

    Tolerant by design: it parses the specifier list instead of matching a
    fixed string, so upstream adding/removing imported names (which is exactly
    how rc.2 broke the old anchor by inserting `lstat`) no longer drifts this
    patch. Only the *mechanism* the patch depends on is asserted: a named
    import from `module` must exist at all.

    Returns (new_source, added_names). Raises SystemExit when the module has no
    named import to extend, because the patch cannot work without it.
    """
    import re as _re

    pattern = _re.compile(
        r'import\s*\{([^}]*)\}\s*from\s*["\']' + _re.escape(module) + r'["\'];'
    )
    match = pattern.search(source)
    if match is None:
        raise SystemExit(
            "no named import from %r found; this patch needs it and cannot proceed"
            % module
        )
    existing = [name.strip() for name in match.group(1).split(",") if name.strip()]
    added = [name for name in names if name not in existing]
    if not added:
        return source, []
    merged = sorted(set(existing) | set(added))
    replacement = "import { %s } from %s;" % (", ".join(merged), match.group(0).split("from", 1)[1].strip().rstrip(";"))
    return source[:match.start()] + replacement + source[match.end():], added


def patch_session_link_fallback(payload):
    """Add a rename() fallback to the JSONL session publisher's link() publish.

    Hardened OEM ROMs (MIUI/HyperOS SELinux) deny hardlink creation inside
    app-private data dirs UNCONDITIONALLY — EACCES whether or not the
    destination exists — which kills every session materialization. When
    link() fails with EACCES/EPERM, publish via rename() instead: rename(2)
    replaces an existing destination, and on the single-process mobile host
    the lease holder is the only writer, so publishing the newer generation
    over a previous publish is exactly the intended outcome. The multi-writer
    TOCTOU guarantee the source deliberately keeps on desktop is given up.

    0.2.x deploys materialize this package BOTH as the top-level hoisted dir
    and as a real copy inside the .pnpm store; the import may resolve through
    either, so every real copy is patched (symlinked duplicates dedupe by
    realpath and are written once).
    """
    old_guard = "if ((code === 'EACCES' || code === 'EPERM') && !existsSync(finalPath)) {"
    new_guard = "if (code === 'EACCES' || code === 'EPERM') {"
    original_block = (
        "\t\tlet linked = false;\n"
        "\t\ttry {\n"
        "\t\t\tawait link(tmp, finalPath);\n"
        "\t\t\tlinked = true;\n"
        "\t\t} finally {\n"
        "\t\t\t/* v8 ignore next -- link failure is the TOCTOU/IO race guarded above; not reachable in test */\n"
        "\t\t\tif (!linked) await rm(tmp, { force: true });\n"
        "\t\t}\n"
    )
    patched_block = (
        "\t\tlet linked = false;\n"
        "\t\ttry {\n"
        "\t\t\t// ANDROID LINK FALLBACK: hardened OEM ROMs deny hardlink(2) in\n"
        "\t\t\t// app data dirs UNCONDITIONALLY — EACCES regardless of whether\n"
        "\t\t\t// the destination exists — so the fallback renames on EACCES/\n"
        "\t\t\t// EPERM even then. rename(2) replaces an existing destination,\n"
        "\t\t\t// which on the single-process mobile host (the lease holder is\n"
        "\t\t\t// the only writer) publishes exactly the newer generation.\n"
        "\t\t\ttry {\n"
        "\t\t\t\tawait link(tmp, finalPath);\n"
        "\t\t\t\tlinked = true;\n"
        "\t\t\t} catch (linkError) {\n"
        "\t\t\t\tconst code = linkError && linkError.code;\n"
        "\t\t\t\tif (code === 'EACCES' || code === 'EPERM') {\n"
        "\t\t\t\t\tawait rename(tmp, finalPath);\n"
        "\t\t\t\t\tlinked = true;\n"
        "\t\t\t\t} else {\n"
        "\t\t\t\t\tthrow linkError;\n"
        "\t\t\t\t}\n"
        "\t\t\t}\n"
        "\t\t} finally {\n"
        "\t\t\tif (!linked) await rm(tmp, { force: true });\n"
        "\t\t}\n"
    )

    targets = []
    seen_real = set()
    nm_root = os.path.join(payload, "node_modules")
    for dirpath, dirs, files in os.walk(nm_root):
        # os.walk does not follow symlinked directories by default, so pnpm's
        # junction entries are not double-visited; each REAL copy is seen once.
        if os.path.basename(dirpath) != "dsh-session-persistence-jsonl":
            continue
        if os.path.basename(os.path.dirname(dirpath)) != "@deepseek-ai":
            continue
        candidate = os.path.join(dirpath, "lib", "index.js")
        if not os.path.isfile(candidate):
            continue
        real = os.path.realpath(candidate)
        if real in seen_real:
            continue
        seen_real.add(real)
        targets.append(candidate)
    if not targets:
        raise SystemExit(
            "no dsh-session-persistence-jsonl lib/index.js in the payload — "
            "cannot patch the session link fallback"
        )

    for path in targets:
        rel = os.path.relpath(path, payload)
        with open(path, encoding="utf-8") as handle:
            source = handle.read()
        if "ANDROID LINK FALLBACK" in source:
            # Upgrade path: the first-generation fallback rethrew EACCES when
            # the destination already existed (`&& !existsSync(finalPath)`),
            # but this ROM class denies link(2) unconditionally, so a
            # same-session retry (dest present from the first publish)
            # surfaced the raw EACCES.
            if old_guard in source:
                source = source.replace(old_guard, new_guard)
                with open(path, "w", encoding="utf-8", newline="\n") as handle:
                    handle.write(source)
                print(f"session link fallback upgraded (rename on EACCES even when dest exists): {rel}")
            else:
                print(f"session link fallback already patched: {rel}")
            continue
        source, added = _ensure_named_imports(source, "node:fs/promises", ["rename"])
        source, _ = _ensure_named_imports(source, "node:fs", ["existsSync"])
        if original_block not in source:
            raise SystemExit(
                f"session-persistence-jsonl publish block drifted ({rel}); "
                "update patch_session_link_fallback"
            )
        source = source.replace(original_block, patched_block)
        with open(path, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(source)
        print(f"patched session link->rename fallback: {rel}")


def patch_fs_local_write_link_fallback(payload):
    """Add a rename() fallback to dsh-fs-local's writeFileAtomic createIfAbsent path.

    The write tool creates new files via hard-link(2) (temp → target), which
    hardened OEM ROMs (realme/MIUI SELinux) deny with EACCES inside app-private
    data dirs. Overwriting existing files uses rename(2) and works fine — which
    is why edit succeeds while write fails. When link fails with EACCES/EPERM,
    fall back to rename(); other errors keep flowing to the original guard.
    """
    # Locate the fs-local lib inside .pnpm (hash varies per build).
    pnpm_root = os.path.join(payload, "node_modules", ".pnpm")
    target_rel = os.path.join("node_modules", "@deepseek-ai", "dsh-fs-local", "lib", "index.js")
    source_path = None
    if os.path.isdir(pnpm_root):
        for entry in os.listdir(pnpm_root):
            if entry.startswith("@deepseek-ai+dsh-fs-local@"):
                candidate = os.path.join(pnpm_root, entry, target_rel)
                if os.path.isfile(candidate):
                    source_path = candidate
                    break
    if source_path is None:
        # Fallback: direct hoisted layout.
        candidate = os.path.join(payload, target_rel)
        if os.path.isfile(candidate):
            source_path = candidate
    if source_path is None:
        raise SystemExit("dsh-fs-local lib/index.js not found; cannot apply write link fallback")

    with open(source_path, encoding="utf-8") as handle:
        source = handle.read()

    marker = "ANDROID LINK FALLBACK"
    if marker in source:
        print("fs-local write link fallback already patched")
        return

    original_block = (
        "\t\tif (createIfAbsent !== void 0) try {\n"
        "\t\t\tawait linkFile(tempPath, absolutePath);\n"
        "\t\t} catch (error) {\n"
        "\t\t\tawait throwGuardedCreateFailure(error, absolutePath, createIfAbsent.displayPath, inspectPublicationTarget);\n"
        "\t\t}\n"
    )
    # 0.2.x inlined the option read into the condition; the guard call is
    # unchanged. Either shape is the same code to patch.
    original_block_options = (
        "\t\tif (options.createIfAbsent) try {\n"
        "\t\t\tawait linkFile(tempPath, absolutePath);\n"
        "\t\t} catch (error) {\n"
        "\t\t\tawait throwGuardedCreateFailure(error, absolutePath, displayPath, inspectPublicationTarget);\n"
        "\t\t}\n"
    )
    patched_block = (
        "\t\tif (options.createIfAbsent) try {\n"
        "\t\t\tawait linkFile(tempPath, absolutePath);\n"
        "\t\t} catch (linkError) {\n"
        "\t\t\t// ANDROID LINK FALLBACK: hardened OEM ROMs deny hardlink(2)\n"
        "\t\t\t// inside app-private data dirs; publish via rename instead.\n"
        "\t\t\tif (linkError && (linkError.code === 'EACCES' || linkError.code === 'EPERM'))\n"
        "\t\t\t\tawait rename(tempPath, absolutePath);\n"
        "\t\t\telse\n"
        "\t\t\t\tawait throwGuardedCreateFailure(linkError, absolutePath, displayPath, inspectPublicationTarget);\n"
        "\t\t}\n"
    )
    patched_block_legacy = patched_block.replace(
        "if (options.createIfAbsent) try {",
        "if (createIfAbsent !== void 0) try {",
    ).replace(
        "absolutePath, displayPath, inspectPublicationTarget);\n",
        "absolutePath, createIfAbsent.displayPath, inspectPublicationTarget);\n",
    )
    if original_block_options in source:
        source = source.replace(original_block_options, patched_block)
    elif original_block in source:
        source = source.replace(original_block, patched_block_legacy)
    else:
        raise SystemExit("fs-local writeFileAtomic block drifted; update patch_fs_local_write_link_fallback")
    with open(source_path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(source)
    print("patched fs-local write link->rename fallback")


def install_ripgrep(payload):
    """Install a static arm64 ripgrep binary where @vscode/ripgrep expects it.

    glob/grep tools delegate to @vscode/ripgrep which resolves
    `@vscode/ripgrep-linux-arm64/bin/rg` as an optional dependency — never
    installed because the deploy runs on Windows. A musl static binary works
    under bionic without any .so dependency.
    """
    import urllib.request
    import tarfile
    import tempfile
    import shutil as _shutil

    rg_version = "15.2.0"
    url = ("https://github.com/BurntSushi/ripgrep/releases/download/"
           f"{rg_version}/ripgrep-{rg_version}-aarch64-unknown-linux-musl.tar.gz")
    # process.platform on Android is 'android', NOT 'linux'. @vscode/ripgrep
    # resolves `@vscode/ripgrep-${process.platform}-${arch}/bin/rg` via
    # require.resolve — which follows pnpm's real-path layout and fails to
    # find a top-level install. Instead of fighting module resolution,
    # rewrite @vscode/ripgrep/lib/index.js to export a direct file URL.
    platform_pkg = os.path.join(payload, "node_modules", "@vscode", "ripgrep-android-arm64", "bin")
    rg_target = os.path.join(platform_pkg, "rg")
    if not (os.path.isfile(rg_target) and os.path.getsize(rg_target) > 1000000):
        os.makedirs(platform_pkg, exist_ok=True)
        tmpdir = tempfile.mkdtemp(prefix="dsh-rg-")
        try:
            tgz_path = os.path.join(tmpdir, "rg.tgz")
            print(f"downloading ripgrep {rg_version} arm64-musl...")
            urllib.request.urlretrieve(url, tgz_path)
            with tarfile.open(tgz_path, "r:gz") as tar:
                member = f"ripgrep-{rg_version}-aarch64-unknown-linux-musl/rg"
                tar.extract(member, tmpdir)
            extracted = os.path.join(tmpdir, f"ripgrep-{rg_version}-aarch64-unknown-linux-musl", "rg")
            _shutil.copy2(extracted, rg_target)
            os.chmod(rg_target, 0o755)
            print(f"installed ripgrep -> {rg_target} ({os.path.getsize(rg_target)} bytes)")
        except Exception as e:
            print(f"WARN: ripgrep install failed ({e}); glob/grep will not work until fixed")
        finally:
            _shutil.rmtree(tmpdir, ignore_errors=True)
    else:
        print("ripgrep binary already installed")
    # Rewrite @vscode/ripgrep/lib/index.js to export an ABSOLUTE path.
    # CRITICAL: targetSdk>=29 W^X blocks exec() from app-writable data dirs.
    # The only exec-permitted location is nativeLibraryDir; DshService creates
    # a symlink files/bin/rg -> nativeLibraryDir/librg.so and prepends
    # files/bin to PATH. So we point rgPath at the SYMLINK, not the payload.
    stub_content = (
        "const rgPath = '/data/data/dev.dsh.spike/files/bin/rg';\n"
        "export { rgPath };\n"
    )
    patched_count = 0
    nm_root = os.path.join(payload, "node_modules")
    for dirpath, dirs, files in os.walk(nm_root):
        dirs[:] = [d for d in dirs if d != '.bin']
        if os.path.basename(dirpath) != 'lib':
            continue
        parent = os.path.basename(os.path.dirname(dirpath))
        grandparent = os.path.basename(os.path.dirname(os.path.dirname(dirpath)))
        # Match @vscode/ripgrep/lib/ or .pnpm/@vscode+ripgrep@*/node_modules/@vscode/ripgrep/lib/
        if not (parent == 'ripgrep' and 'vscode' in (grandparent + dirpath).lower()):
            continue
        candidate = os.path.join(dirpath, 'index.js')
        if not os.path.isfile(candidate):
            continue
        # ALWAYS overwrite: the stub is deterministic and tiny.
        with open(candidate, 'w', encoding='utf-8', newline='\n') as hf:
            hf.write(stub_content)
        patched_count += 1
    print(f"patched {patched_count} @vscode/ripgrep copies -> direct rgPath")


def discover_external_plugins():
    """Find user plugin packages outside the upstream repo.

    Scans the configured roots (default E:\\code top level) for directories
    whose package.json declares a name under the @dsh-external scope — the
    user's out-of-tree cordis plugin convention. Returns [(dir, fullName)].
    """
    import json as _json
    import glob as _glob
    roots = os.environ.get("DSH_ANDROID_PLUGIN_ROOTS", r"E:\code")
    found = []
    seen = set()
    for root in roots.split(os.pathsep):
        if not os.path.isdir(root):
            continue
        for pkg_dir in _glob.glob(os.path.join(root, "*",)):
            if not os.path.isdir(pkg_dir) or pkg_dir in seen:
                continue
            manifest_path = os.path.join(pkg_dir, "package.json")
            if not os.path.isfile(manifest_path):
                continue
            try:
                with open(manifest_path, encoding="utf-8") as handle:
                    name = _json.load(handle).get("name")
            except (OSError, ValueError):
                continue
            if isinstance(name, str) and name.startswith("@dsh-external/"):
                found.append((pkg_dir, name))
                seen.add(pkg_dir)
    return sorted(found, key=lambda item: item[1])


#: Deployment-critical row config the PORT owns, keyed by package name. A
#: plugin may ship its own cordis.patch.yml, but these keys must be present in
#: the emitted row regardless — they encode a property of the APK deployment,
#: not of the plugin. Overrides are merged over whatever the plugin declares and
#: asserted afterwards, so a plugin edit cannot silently drop them.
#:
#: stateFile: prompt-loader persists its preset state in $DSH_HOME. An APK
#: update re-extracts runtime.zip over the payload tree, so a state file left
#: inside the payload would be wiped on every upgrade.
PORT_ROW_OVERRIDES = {
    "@dsh-external/dsh-prompt-loader": {
        "stateFile": "/data/data/dev.dsh.spike/files/.dsh/prompt-loader-state.json",
    },
}


def external_plugin_patch_fragment(plugins):
    """Emit the loader insert rows for every port-owned plugin.

    Written next to this script as generated/user-plugins.patch.yml;
    make_runtime_zip.py merges it into the android.patch.yml zip entry so the
    repo-tracked patch file never carries machine-generated rows.

    Single source of truth for a row's SHAPE: the plugin's OWN
    `cordis.patch.yml`, parsed when present. A plugin that ships an inject
    contract (the toggle needs `loader: {await: true}` and `webServer`)
    therefore declares its own mount, instead of the contract being duplicated
    in Python AND in the hand-written overlay — the duplication that produced
    the orphaned-row bug this replaces.

    PORT_ROW_OVERRIDES are then merged on top (deployment-critical keys) and
    verified present, so inlining a plugin's own file can never silently drop
    config the APK deployment depends on.
    """
    import yaml

    sections = []
    row_count = 0
    for pkg_dir, _short, name in plugins:
        rows = _insert_rows_from(os.path.join(pkg_dir, "cordis.patch.yml"))
        how = "from its cordis.patch.yml"
        if not rows:
            rows = [{"id": name.split("/")[-1], "name": name}]
            how = "generated minimal row"

        # Merge port-owned overrides over the plugin's declared config.
        overrides = PORT_ROW_OVERRIDES.get(name, {})
        for row in rows:
            if row.get("name") != name:
                continue
            if overrides:
                config = row.get("config")
                if not isinstance(config, dict):
                    config = {}
                    row["config"] = config
                config.update(overrides)

        # Assert the overrides actually landed: inlining must never drop them.
        for key, value in overrides.items():
            if not any(
                isinstance(row.get("config"), dict) and row["config"].get(key) == value
                for row in rows
            ):
                raise SystemExit(
                    f"port row override {key!r} missing from the emitted row for {name}; "
                    f"the plugin's cordis.patch.yml shape defeated the merge"
                )

        sections.append((name, rows, how))
        row_count += len(rows)

    header = [
        "# GENERATED by androidize_payload.external_plugin_patch_fragment — do not edit;",
        "# source of truth: <repo>/plugins/* and dirs under DSH_ANDROID_PLUGIN_ROOTS",
        "# with @dsh-external/* names. Each plugin's own cordis.patch.yml supplies the",
        "# row, with port-owned deployment config merged on top (PORT_ROW_OVERRIDES).",
    ]
    body = []
    for name, rows, how in sections:
        body.append(f"# --- {name} ({how})")
        body.append(yaml.safe_dump([{"insert": rows}], allow_unicode=True,
                                   sort_keys=False, default_flow_style=False).rstrip("\n"))
        body.append("")
    out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "generated")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "user-plugins.patch.yml")
    with open(out_path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(header) + "\n" + "\n".join(body).rstrip("\n") + "\n")
    print(f"wrote {out_path} ({row_count} insert rows from {len(sections)} plugin(s))")
    return out_path


def _insert_rows_from(path):
    """Return the list of loader rows in a plugin's cordis.patch.yml, or [].

    Parsed rather than string-sliced so nested contracts (`inject: loader:
    {await: true}`) and port-owned config merges are handled structurally.
    Untrusted/advanced YAML tags are not expected in a plugin's own patch file;
    a parse failure is reported instead of silently emitting a rowless mount.
    """
    import yaml

    if not os.path.isfile(path):
        return []
    with open(path, encoding="utf-8") as handle:
        try:
            document = yaml.safe_load(handle)
        except yaml.YAMLError as error:
            raise SystemExit(f"cannot parse {path}: {error}")
    if not isinstance(document, list):
        return []
    rows = []
    for block in document:
        if isinstance(block, dict) and isinstance(block.get("insert"), list):
            rows.extend(row for row in block["insert"] if isinstance(row, dict))
    return rows


def mark_payload_private(payload):
    """Keep the launcher manifest, only marking it private.

    The launcher (payload/package.json) IS the @deepseek-ai/dsh manifest pnpm
    deploy wrote. Since 0.2.x the runtime resolution's installation-scope
    dependency walk (app-boot collectInstallationScopePackages) roots at
    lib/bin.js -> ../package.json and makes every listed dependency
    loader-visible — the manifest's dependency list IS the closure. The old
    bare stub (`dsh-android-payload`, no dependencies) emptied that closure:
    port-plugin loader rows then failed at boot with ERR_MODULE_NOT_FOUND.
    """
    path = os.path.join(payload, "package.json")
    with open(path, encoding="utf-8") as handle:
        manifest = json.load(handle)
    if not isinstance(manifest.get("dependencies"), dict) or not manifest["dependencies"]:
        raise SystemExit(
            f"launcher manifest {path} carries no dependencies — the runtime "
            "resolution closure (0.2.x) would be empty. pnpm deploy must write "
            "the @deepseek-ai/dsh manifest here; do not replace it with a stub."
        )
    if manifest.get("private") is not True:
        manifest["private"] = True
        with open(path, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(manifest, handle, indent=2)
            handle.write("\n")
        print("launcher manifest marked private (dependencies kept for the resolution closure)")
    else:
        print("launcher manifest already private")


def install_user_plugins(payload):
    """Copy port-owned plugins into the payload's node_modules AND make them
    resolvable.

    SOURCE OF TRUTH: <repo>/plugins/ — the port's own directory, checked into
    the dsh-android repo. Plugins used to be sourced from
    <upstream>/packages/plugin/, which made every upstream bump a silent
    breakage risk: upstream deleted that directory, and the two plugins living
    there were git-excluded (untracked) files inside the upstream worktree, so
    neither git nor the build noticed when they changed or vanished. Sourcing
    from the port repo removes upstream from the ownership chain entirely.

    Additionally the @dsh-external/* convention is still honoured:
    discover_external_plugins() picks up out-of-tree plugin packages from
    DSH_ANDROID_PLUGIN_ROOTS (default E:\\code).

    Copying alone is not enough for the plugins to take effect: boot-time
    healProfilesModuleFallback() symlinks every package in the
    @deepseek-ai/dsh dependency closure into $DSH_HOME/profiles/node_modules
    (the flat fallback the loader resolves through from the profile
    directory). Plugins outside that closure never get links, so their loader
    rows cannot resolve. Fix: append each plugin name to
    node_modules/@deepseek-ai/dsh/package.json dependencies — a post-deploy
    manifest edit the closure walk then picks up. The mounting leg is the
    generated `- insert:` fragment (see external_plugin_patch_fragment).

    Fail-loud contract: a source directory that exists but declares an
    unusable package name, or a copied plugin whose loader row cannot resolve,
    aborts the build. Silent omission is what let the orphaned-row bug ship.
    """
    repo_plugins = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "plugins")
    repo_plugins = os.path.abspath(repo_plugins)

    sources = []
    if os.path.isdir(repo_plugins):
        for name in sorted(os.listdir(repo_plugins)):
            pkg_dir = os.path.join(repo_plugins, name)
            pkg_json = os.path.join(pkg_dir, "package.json")
            if not os.path.isfile(pkg_json):
                continue
            with open(pkg_json, encoding="utf-8") as handle:
                pkg_name = json.load(handle).get("name")
            if not isinstance(pkg_name, str) or "/" not in pkg_name:
                raise SystemExit(
                    f"port plugin {name} declares unusable package name {pkg_name!r}; "
                    f"expected a scoped name such as @dsh-external/{name}"
                )
            if not pkg_name.startswith("@dsh-external/"):
                raise SystemExit(
                    f"port plugin {name} declares {pkg_name!r}; port-owned plugins must use the "
                    f"@dsh-external/ scope so they can never collide with an upstream package"
                )
            sources.append((pkg_dir, name, pkg_name))
    else:
        raise SystemExit(f"port plugin directory missing: {repo_plugins}")

    for pkg_dir, full_name in discover_external_plugins():
        if any(name == full_name for _dir, _short, name in sources):
            # The port's own plugins/ copy is canonical; an out-of-tree working
            # copy of the same package (sibling dev repo) must not override it,
            # or a rebuild silently ships whatever the working copy holds.
            print(f"skipping out-of-tree duplicate {full_name} (provided by plugins/)")
            continue
        sources.append((pkg_dir, full_name.split("/")[-1], full_name))

    if not sources:
        raise SystemExit(
            f"no user plugins found under {repo_plugins} or DSH_ANDROID_PLUGIN_ROOTS; "
            f"the payload would ship an overlay whose mount rows cannot resolve"
        )

    nm = os.path.join(payload, "node_modules")
    import shutil as _shutil
    copied = []
    for src_dir, _short, pkg_name in sources:
        dst = os.path.join(nm, *pkg_name.split("/"))
        if os.path.exists(dst):
            _shutil.rmtree(dst)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        _shutil.copytree(
            src_dir, dst,
            ignore=_shutil.ignore_patterns("node_modules", ".git", ".vite*", "tests", "*.spec.*"),
        )
        copied.append(pkg_name)
        print(f"copied user plugin {pkg_name} -> {dst}")
        vendor_missing_runtime_deps(src_dir, nm, pkg_name)

    # Prune RETIRED plugins: install_user_plugins overwrites the plugins it
    # copies but never removed the ones a previous build had put in place, so
    # a retired plugin kept shipping (stale node_modules copy + a launcher
    # manifest dependency that no longer matches any source). dsh-plugin-toggle
    # is the live example — its removal left both behind.
    ext_root = os.path.join(nm, "@dsh-external")
    # `copied` holds full scoped names; the node_modules dirs use the short form.
    full_names = set(copied)
    short_names = {full_name.split("/")[-1] for full_name in copied}
    if os.path.isdir(ext_root):
        for name in sorted(os.listdir(ext_root)):
            if name not in short_names:
                _shutil.rmtree(os.path.join(ext_root, name))
                print(f"pruned retired port plugin @dsh-external/{name}")

    # Register every copied plugin in the LAUNCHER manifest — the root of the
    # runtime resolution's installation-scope dependency walk since 0.2.x
    # (app-boot collectInstallationScopePackages reads lib/bin.js ->
    # ../package.json). Until 0.1.x the walk ran from the dsh package's own
    # manifest inside node_modules, so the registration targeted that copy;
    # the launcher anchor is what makes the rows loader-visible now.
    app_manifest_path = os.path.join(payload, "package.json")
    with open(app_manifest_path, encoding="utf-8") as handle:
        manifest = json.load(handle)
    deps = manifest.setdefault("dependencies", {})
    changed = False
    for name in copied:
        if deps.get(name) != "*":
            deps[name] = "*"
            changed = True
    for name in sorted(list(deps)):
        if name.startswith("@dsh-external/") and name not in full_names:
            del deps[name]
            changed = True
            print(f"unregistered retired port plugin from launcher manifest: {name}")
    if changed:
        with open(app_manifest_path, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(manifest, handle, indent=2)
            handle.write("\n")
        print(f"registered user plugins into launcher manifest dependencies: {', '.join(sorted(copied))}")

    # Mounting leg. Every copied plugin gets an insert row, and the row set is
    # verified against the payload so an overlay pointing at a package the
    # assembly did not actually copy fails the build instead of the device boot.
    external = [(src_dir, _short, pkg_name) for src_dir, _short, pkg_name in sources]
    external_plugin_patch_fragment(external)
    assert_mount_rows_resolvable(payload)


def assert_mount_rows_resolvable(payload):
    """Fail loud when a PORT-OWNED overlay row names a package not in the payload.

    This is the check that would have caught the orphaned
    `dsh-plugin-toggle` / `dsh-vision-bridge` rows: the overlay mounted bare
    names that the assembly had stopped copying, and nothing noticed until the
    device failed to boot. Both patch layers are inspected (the generated
    fragment and the repo-tracked hand-written overlay).

    Scope: only rows naming an @dsh-external/* package are validated. Rows that
    mount an upstream bundle package (e.g. @deepseek-ai/dsh-bash-local) are
    fulfilled by pnpm deploy, which this function runs BEFORE in the pipeline —
    at this point they are legitimately absent, and the upstream bundle would
    fail loud on its own if the package were truly missing. Port-owned plugins
    are exactly the ones whose absence used to pass silently.
    """
    import re as _re

    patch_files = [
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "generated", "user-plugins.patch.yml"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "patches", "android.patch.yml"),
    ]

    def parse_rows(path):
        rows = []
        if not os.path.isfile(path):
            return rows
        with open(path, encoding="utf-8") as handle:
            lines = handle.readlines()
        in_insert = False
        current_id = None
        for raw in lines:
            stripped = raw.strip()
            if not stripped or stripped.startswith("#"):
                continue
            if _re.match(r"^-\s*insert:\s*$", stripped):
                in_insert = True
                current_id = None
                continue
            if _re.match(r"^-\s*\w", stripped) and not stripped.startswith("- id:"):
                in_insert = False
                continue
            if not in_insert:
                continue
            m = _re.match(r"^-\s*id:\s*(\S+)\s*$", stripped)
            if m:
                current_id = m.group(1)
                continue
            m = _re.match(r"^name:\s*['\"]?([^'\"]+?)['\"]?\s*$", stripped)
            if m and current_id:
                rows.append((current_id, m.group(1)))
                current_id = None
        return rows

    unresolved = []
    checked = 0
    skipped = 0
    for path in patch_files:
        for row_id, name in parse_rows(path):
            if not name.startswith("@dsh-external/"):
                skipped += 1
                continue
            checked += 1
            installed = os.path.isdir(os.path.join(payload, "node_modules", *name.split("/")))
            if not installed:
                unresolved.append(f"{row_id} -> {name} (in {os.path.basename(path)})")
    if unresolved:
        raise SystemExit(
            "android overlay mounts %d unresolvable port-plugin loader row(s) — "
            "these would fail at boot:\n  %s\n"
            "Either copy the package in install_user_plugins() or drop the row."
            % (len(unresolved), "\n  ".join(unresolved))
        )
    print(f"mount rows verified: {checked} port-plugin row(s) resolve "
          f"({skipped} upstream-bundle row(s) deferred to pnpm deploy)")


def vendor_missing_runtime_deps(src_dir, payload_nm, pkg_name):
    """Copy plugin-local node_modules entries the payload root lacks.

    Out-of-tree plugins resolve their own deps from their dev node_modules on
    PC (e.g. unscoped `schemastery`, while the payload only ships the vendored
    `@deepseek-ai/schemastery`). Names ALREADY present in the payload root are
    skipped so newer payload versions never get shadowed by stale plugin pins;
    pnpm symlinked entries are materialized by copytree's default behaviour.
    """
    import shutil as _shutil
    local_nm = os.path.join(src_dir, "node_modules")
    if not os.path.isdir(local_nm):
        return
    vendored = []
    for entry in os.listdir(local_nm):
        if entry in (".bin", "@types") or entry.startswith("."):
            continue
        src = os.path.join(local_nm, entry)
        dst = os.path.join(payload_nm, entry)
        if os.path.lexists(dst):
            continue
        if os.path.isdir(src):
            _shutil.rmtree(dst, ignore_errors=True)
            try:
                # Drop the entry's own nested node_modules: those hold pnpm
                # junctions Windows cannot materialize, and every real runtime
                # dep resolves by parent-walk from the payload root instead.
                _shutil.copytree(
                    src, dst,
                    ignore=_shutil.ignore_patterns("node_modules", ".git", ".vite*", "tests", "*.spec.*"),
                )
            except (_shutil.Error, OSError) as error:
                _shutil.rmtree(dst, ignore_errors=True)
                print(f"skip vendoring {entry} for {pkg_name}: {str(error).splitlines()[0][:120]}")
                continue
        else:
            _shutil.copy2(src, dst)
        vendored.append(entry)
    if vendored:
        print(f"vendored runtime deps for {pkg_name}: {', '.join(sorted(vendored))}")


def assert_plugin_imports_resolvable(payload):
    """Fail loud when a port plugin imports a name its dependency no longer exports.

    A plugin whose `import { x } from '@deepseek-ai/dsh-y'` names a removed
    export does not fail until ESM instantiation at boot — and it takes the
    WHOLE tree down, not just itself ("The requested module ... does not provide
    an export named ..."). That is exactly how rc.2 broke dsh-vision-bridge:
    `@deepseek-ai/dsh-settings` was slimmed from a section-installer API to just
    SettingsProvider/redactSecrets/errors.

    This check statically compares every named import a port plugin makes from an
    in-payload package against that package's real export list, so the mismatch
    is a build error instead of a device boot failure.
    """
    import re as _re

    nm = os.path.join(payload, "node_modules")
    plugins_root = os.path.join(nm, "@dsh-external")
    if not os.path.isdir(plugins_root):
        return

    checked = 0
    problems = []
    for pkg in sorted(os.listdir(plugins_root)):
        pkg_dir = os.path.join(plugins_root, pkg)
        if not os.path.isdir(pkg_dir):
            continue
        manifest_path = os.path.join(pkg_dir, "package.json")
        if not os.path.isfile(manifest_path):
            continue
        with open(manifest_path, encoding="utf-8") as handle:
            manifest = json.load(handle)
        entry_rel = manifest.get("main") or "index.js"
        entry = os.path.join(pkg_dir, entry_rel.lstrip("./"))
        if not os.path.isfile(entry):
            continue
        with open(entry, encoding="utf-8") as handle:
            source = handle.read()

        # Only external (non-relative, non-node:) imports can be checked here.
        for match in _re.finditer(
            r'import\s*\{([^}]*)\}\s*from\s*["\']([^"\']+)["\']', source
        ):
            names = [n.strip().split(" as ")[0].strip() for n in match.group(1).split(",") if n.strip()]
            spec = match.group(2)
            if spec.startswith(".") or spec.startswith("node:") or not names:
                continue
            dep_dir = os.path.join(nm, *spec.split("/"))
            dep_manifest = os.path.join(dep_dir, "package.json")
            if not os.path.isfile(dep_manifest):
                continue  # not shipped here; a different layer owns it
            # Resolve the dependency's real entry and read its export names.
            with open(dep_manifest, encoding="utf-8") as handle:
                dep = json.load(handle)
            dep_entry_rel = dep.get("main") or "index.js"
            dep_entry = os.path.join(dep_dir, dep_entry_rel.lstrip("./"))
            if not os.path.isfile(dep_entry):
                continue
            with open(dep_entry, encoding="utf-8") as handle:
                dep_src = handle.read()
            exported = set()
            for em in _re.finditer(
                r'export\s*\{([^}]*)\}', dep_src
            ):
                for item in em.group(1).split(","):
                    item = item.strip()
                    if not item:
                        continue
                    exported.add(item.split(" as ")[-1].strip())
            for em in _re.finditer(
                r'export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)', dep_src
            ):
                exported.add(em.group(1))
            if "export default" in dep_src:
                exported.add("default")
            if not exported:
                continue  # opaque bundle (re-export only); nothing to compare

            checked += 1
            for n in names:
                if n not in exported:
                    problems.append(
                        f"{pkg}: imports {{{n}}} from {spec}, which does not export it"
                    )

    if problems:
        raise SystemExit(
            "port plugin import(s) do not resolve against the payload — these fail at "
            "ESM instantiation and take the whole boot down:\n  " + "\n  ".join(problems)
        )
    print(f"plugin imports verified: {checked} named import(s) resolve against the payload")


def install_user_agent_presets(payload):
    """Stage the user's agent presets (router-standard, router-spec, …) from
    the PC harness home into payload/config/user-agent-presets/.

    DshService mirrors this directory to $DSH_HOME/.agent-presets after each
    runtime extraction; DSH discovers presets as first-level directories.
    """
    import shutil as _shutil
    src_root = os.path.join(os.path.expanduser("~"), ".dsh", ".agent-presets")
    if not os.path.isdir(src_root):
        print(f"WARN: agent preset source not found: {src_root}")
        return
    dst_root = os.path.join(payload, "config", "user-agent-presets")
    os.makedirs(dst_root, exist_ok=True)
    count = 0
    for name in os.listdir(src_root):
        src = os.path.join(src_root, name)
        if not os.path.isdir(src) or name.startswith("."):
            continue
        dst = os.path.join(dst_root, name)
        if os.path.exists(dst):
            _shutil.rmtree(dst)
        _shutil.copytree(src, dst)
        count += 1
        print(f"staged user agent preset {name}")
    if count:
        print(f"staged {count} user agent presets -> config/user-agent-presets")


def preset_roots(payload):
    """Every directory that can hold shipped agent presets, in priority order.

    The preset layout moved twice upstream:

    - OLD (<= 0.1.4): the CLI mounted a config tree into the payload at
      `config/agent-presets/` (materialized by the build, shipped in runtime.zip).
    - 0.1.5: presets lived INSIDE the `@deepseek-ai/dsh-agent-presets` package
      (`presets/`, *.cordis.yml).
    - NEW (0.2.x): preset compositions are loader patch files (*.patch.yml)
      shipped inside the web-app bundle (`dsh.bundle.patch` applies them in
      order: standard, ptc, minimal, cordis). The preset packages
      (`dsh-agent-preset`, `dsh-agent-preset-registry`) are code-only now.

    Returning every known shape means one sweep covers any layout, and the
    fail-loud assertion in assert_terminal_rows_disabled() still catches the
    case where none exists. Also locates user presets under
    `config/user-agent-presets`.
    """
    return [
        os.path.join(payload, "node_modules", "@deepseek-ai", "dsh-web-app", "presets"),
        os.path.join(payload, "config", "agent-presets"),
        os.path.join(payload, "config", "presets"),
        os.path.join(payload, "node_modules", "@deepseek-ai", "dsh-agent-presets", "presets"),
        os.path.join(payload, "node_modules", "@deepseek-ai", "dsh-agent-presets", "dist", "presets"),
    ]


def _iter_preset_files(root):
    for current, _dirs, files in os.walk(root):
        for name in files:
            if name.endswith(".cordis.yml") or name.endswith(".patch.yml"):
                yield os.path.join(current, name)


def main():
    payload = sys.argv[1]

    # Sweep every known preset root; report which one carried the presets so a
    # future layout move is visible in the build log rather than silent.
    total = 0
    presets_seen = 0
    used_roots = []
    for root in preset_roots(payload):
        if not os.path.isdir(root):
            continue
        root_files = list(_iter_preset_files(root))
        if not root_files:
            continue
        used_roots.append((root, len(root_files)))
        presets_seen += len(root_files)
        for path in root_files:
            total += disable_terminal_rows(path)
    for root, count in used_roots:
        print(f"preset root: {root} ({count} file(s))")
    assert_terminal_rows_disabled(payload, used_roots, total, presets_seen)
    install_node_pty_stub(payload)
    install_native_stub(payload, "sharp", "android-stub")
    # Upstream rc.2 made dsh-subprocess-local statically import koffi for its
    # Win32 process-tree inspector (windows-inspector.js). See
    # install_koffi_stub for why a plain lazy-throw stub is not enough here.
    install_koffi_stub(payload)
    patch_session_link_fallback(payload)
    patch_fs_local_write_link_fallback(payload)
    # The JS shim cannot encode WebP; keep attachment-local's candidate loops
    # alive when a WebP attempt fails loud.
    patch_attachment_webp_fallback(payload)
    # Attachment publication walks to / and hardlinks: both fatal under the
    # Android app sandbox (see function doc).
    patch_attachment_android_io(payload)
    install_ripgrep(payload)
    # The launcher manifest must keep its dependency closure (0.2.x resolution
    # roots there); do this before install_user_plugins edits the same file.
    mark_payload_private(payload)
    install_user_plugins(payload)
    # 0.2.x profile resolution needs Node internals; the native addon has no
    # android build, but the launcher runs with --expose-internals.
    patch_app_boot_require_builtin(payload)
    # The session lease's flock entry rejects platform=android outright and
    # session writes die; stub it single-process like upstream's browser worker.
    patch_node_addon_system_flock(payload)
    # A port plugin importing a removed upstream export kills the entire boot at
    # ESM instantiation, so verify the import contract at build time.
    assert_plugin_imports_resolvable(payload)
    install_user_agent_presets(payload)


if __name__ == "__main__":
    main()
