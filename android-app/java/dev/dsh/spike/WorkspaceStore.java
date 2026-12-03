package dev.dsh.spike;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * M6 SAF workspace: ONE directory grant the user picked through
 * ACTION_OPEN_DOCUMENT_TREE, persisted with takePersistableUriPermission.
 *
 * All access goes through DocumentsContract on the granted tree — no path
 * guessing, nothing outside the tree is reachable, and every operation answers
 * with a structured refusal when the grant is read-only, revoked, or the
 * provider is gone. A short opaque handle identifies the current grant so an
 * agent working from a stale description fails loudly instead of silently
 * reading a different directory.
 */
final class WorkspaceStore {
    private static final String PREFS = "workspace_grant";
    private static final String K_URI = "tree_uri";
    private static final String K_FLAGS = "grant_flags";
    private static final String K_NAME = "display_name";
    private static final String K_HANDLE = "handle";
    /** Hard cap on a single read; longer content is refused, not silently cut. */
    static final int READ_CAP = 2 * 1024 * 1024;

    private WorkspaceStore() {}

    /** Persists the grant the system returned; returns the model-facing envelope. */
    static JSONObject bind(Context context, Uri treeUri, int resultFlags) throws Exception {
        ContentResolver resolver = context.getContentResolver();
        int flags = resultFlags & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        if ((flags & Intent.FLAG_GRANT_READ_URI_PERMISSION) == 0) {
            flags |= Intent.FLAG_GRANT_READ_URI_PERMISSION;
        }
        resolver.takePersistableUriPermission(treeUri, flags);
        String name = displayName(context, treeUri);
        String handle = handleOf(treeUri);
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        prefs.edit()
            .putString(K_URI, treeUri.toString())
            .putInt(K_FLAGS, flags)
            .putString(K_NAME, name)
            .putString(K_HANDLE, handle)
            .apply();
        return new JSONObject()
            .put("picked", true)
            .put("handle", handle)
            .put("displayName", name)
            .put("writable", (flags & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0);
    }

    static boolean bound(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(K_URI, null) != null;
    }

    /** Display name of the bound directory, or null when none. */
    static String describe(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(K_NAME, null);
    }

    /** Opaque handle of the current grant ("" when none). */
    static String handle(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(K_HANDLE, "");
    }

    /** Whether the persisted grant includes write access. */
    static boolean writable(Context context) {
        return (context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getInt(K_FLAGS, 0) & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0;
    }

    /** Releases the persisted grant and forgets it. */
    static void release(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String uri = prefs.getString(K_URI, null);
        int flags = prefs.getInt(K_FLAGS, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (uri != null) {
            try {
                context.getContentResolver().releasePersistableUriPermission(Uri.parse(uri), flags);
            } catch (RuntimeException ignored) {
                // Already gone (system revoked it): forget it either way.
            }
        }
        prefs.edit().clear().apply();
    }

    private static final class Grant {
        final Uri treeUri;
        final String treeDocId;
        final int flags;
        final String handle;
        final String name;

        Grant(Uri treeUri, int flags, String handle, String name) {
            this.treeUri = treeUri;
            this.treeDocId = DocumentsContract.getTreeDocumentId(treeUri);
            this.flags = flags;
            this.handle = handle;
            this.name = name;
        }

        boolean writable() {
            return (flags & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0;
        }
    }

    private static Grant require(Context context, String handle) throws BridgeServer.Refusal {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String uri = prefs.getString(K_URI, null);
        if (uri == null) {
            throw new BridgeServer.Refusal("还没有工作区目录：先调用 android_workspace_pick 让用户选择一个目录。",
                "WORKSPACE_NONE");
        }
        String stored = prefs.getString(K_HANDLE, "");
        if (handle != null && !handle.trim().isEmpty() && !stored.equals(handle.trim())) {
            throw new BridgeServer.Refusal("目录句柄不匹配（目录可能已被重新选择）：先 android_workspace_list 看当前句柄，"
                + "或重新 android_workspace_pick。", "WORKSPACE_HANDLE_MISMATCH");
        }
        return new Grant(Uri.parse(uri), prefs.getInt(K_FLAGS, Intent.FLAG_GRANT_READ_URI_PERMISSION),
            stored, prefs.getString(K_NAME, ""));
    }

    static JSONObject list(Context context, String handle) throws Exception {
        Grant grant = require(context, handle);
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(grant.treeUri, grant.treeDocId);
        JSONArray entries = new JSONArray();
        try (Cursor cursor = context.getContentResolver().query(children, new String[]{
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            }, null, null, null)) {
            if (cursor == null) {
                throw new BridgeServer.Refusal("目录提供方不可用（可能已被卸载或离线）。", "WORKSPACE_PROVIDER_GONE");
            }
            while (cursor.moveToNext()) {
                entries.put(new JSONObject()
                    .put("name", string(cursor.getString(0)))
                    .put("mimeType", string(cursor.getString(1)))
                    .put("sizeBytes", cursor.isNull(2) ? 0L : cursor.getLong(2))
                    .put("lastModified", cursor.isNull(3) ? 0L : cursor.getLong(3))
                    .put("directory", DocumentsContract.Document.MIME_TYPE_DIR.equals(cursor.getString(1))));
            }
        } catch (SecurityException revoked) {
            throw revoked();
        }
        return new JSONObject()
            .put("handle", grant.handle)
            .put("displayName", grant.name)
            .put("writable", grant.writable())
            .put("count", entries.length())
            .put("entries", entries);
    }

    static JSONObject read(Context context, String handle, String name, int maxBytes) throws Exception {
        if (name == null || name.trim().isEmpty()) {
            throw new BridgeServer.Refusal("name is required（要读取的文件名，与列表中的 name 一致）。", "BAD_ARGS");
        }
        Grant grant = require(context, handle);
        Child child = findChild(context, grant, name.trim(), true);
        if (child.directory) {
            throw new BridgeServer.Refusal(name + " 是目录，不是文件。", "WORKSPACE_IS_DIR");
        }
        if (child.size > maxBytes) {
            throw new BridgeServer.Refusal("文件 " + child.size + " 字节，超过读取上限 " + maxBytes + " 字节。",
                "WORKSPACE_TOO_LARGE");
        }
        byte[] bytes;
        try (InputStream in = context.getContentResolver().openInputStream(child.uri)) {
            if (in == null) throw new BridgeServer.Refusal("提供方无法打开该文件。", "WORKSPACE_PROVIDER_GONE");
            bytes = readCapped(in, maxBytes);
        } catch (SecurityException revoked) {
            throw revoked();
        }
        String text = new String(bytes, StandardCharsets.UTF_8);
        return new JSONObject()
            .put("name", child.name)
            .put("mimeType", child.mimeType)
            .put("sizeBytes", bytes.length)
            .put("text", text);
    }

    static JSONObject write(Context context, String handle, String name, String text, boolean overwrite) throws Exception {
        if (name == null || name.trim().isEmpty()) {
            throw new BridgeServer.Refusal("name is required（要新建的文件名）。", "BAD_ARGS");
        }
        String clean = name.trim();
        if (clean.contains("/") || clean.contains("\\")) {
            throw new BridgeServer.Refusal("name 只能是文件名，不能包含路径分隔符（首版只支持目录根层）。", "BAD_ARGS");
        }
        Grant grant = require(context, handle);
        if (!grant.writable()) {
            throw new BridgeServer.Refusal("目录授权是只读的：请用户重新选择目录并允许修改。", "WORKSPACE_READ_ONLY");
        }
        Child existing = findChildOrNull(context, grant, clean);
        ContentResolver resolver = context.getContentResolver();
        Uri target;
        boolean overwrote = false;
        if (existing != null) {
            if (existing.directory) {
                throw new BridgeServer.Refusal(clean + " 是目录，不能用写入覆盖。", "WORKSPACE_IS_DIR");
            }
            if (!overwrite) {
                throw new BridgeServer.Refusal("同名文件已存在：" + clean + "。确认要覆盖时传 overwrite:true。",
                    "WORKSPACE_FILE_EXISTS");
            }
            target = existing.uri;
            overwrote = true;
        } else {
            Uri parent = DocumentsContract.buildDocumentUriUsingTree(grant.treeUri, grant.treeDocId);
            try {
                target = DocumentsContract.createDocument(resolver, parent, "text/plain", clean);
            } catch (SecurityException revoked) {
                throw revoked();
            }
            if (target == null) {
                throw new BridgeServer.Refusal("目录提供方拒绝了新建文件。", "WORKSPACE_WRITE_FAILED");
            }
        }
        byte[] bytes = text == null ? new byte[0] : text.getBytes(StandardCharsets.UTF_8);
        try (OutputStream out = resolver.openOutputStream(target, "wt")) {
            if (out == null) throw new BridgeServer.Refusal("提供方无法打开写入流。", "WORKSPACE_WRITE_FAILED");
            out.write(bytes);
            out.flush();
        } catch (SecurityException revoked) {
            throw revoked();
        }
        return new JSONObject()
            .put("written", true)
            .put("name", clean)
            .put("sizeBytes", bytes.length)
            .put("overwritten", overwrote);
    }

    private static final class Child {
        final String name;
        final String mimeType;
        final long size;
        final Uri uri;
        final boolean directory;

        Child(String name, String mimeType, long size, Uri uri) {
            this.name = name;
            this.mimeType = mimeType;
            this.size = size;
            this.uri = uri;
            this.directory = DocumentsContract.Document.MIME_TYPE_DIR.equals(mimeType);
        }
    }

    private static Child findChildOrNull(Context context, Grant grant, String name) throws BridgeServer.Refusal {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(grant.treeUri, grant.treeDocId);
        Child found = null;
        try (Cursor cursor = context.getContentResolver().query(children, new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
            }, null, null, null)) {
            if (cursor == null) {
                throw new BridgeServer.Refusal("目录提供方不可用（可能已被卸载或离线）。", "WORKSPACE_PROVIDER_GONE");
            }
            while (cursor.moveToNext()) {
                if (!name.equals(cursor.getString(1))) continue;
                if (found != null) {
                    throw new BridgeServer.Refusal("目录里有多个同名条目：" + name + "，无法确定目标。", "WORKSPACE_AMBIGUOUS");
                }
                Uri uri = DocumentsContract.buildDocumentUriUsingTree(grant.treeUri, cursor.getString(0));
                found = new Child(cursor.getString(1), cursor.getString(2), cursor.isNull(3) ? 0L : cursor.getLong(3), uri);
            }
        } catch (SecurityException revoked) {
            throw revoked();
        }
        return found;
    }

    private static Child findChild(Context context, Grant grant, String name, boolean required) throws BridgeServer.Refusal {
        Child child = findChildOrNull(context, grant, name);
        if (child == null) {
            throw new BridgeServer.Refusal("目录里没有名为 " + name + " 的文件（先用 android_workspace_list 查看）。",
                "WORKSPACE_NOT_FOUND");
        }
        return child;
    }

    private static byte[] readCapped(InputStream in, int cap) throws java.io.IOException, BridgeServer.Refusal {
        ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(cap, 64 * 1024));
        byte[] buffer = new byte[16 * 1024];
        int total = 0;
        int read;
        while ((read = in.read(buffer)) >= 0) {
            total += read;
            if (total > cap) {
                throw new BridgeServer.Refusal("文件超过读取上限 " + cap + " 字节。", "WORKSPACE_TOO_LARGE");
            }
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }

    private static BridgeServer.Refusal revoked() {
        return new BridgeServer.Refusal("目录授权已失效（被系统或用户撤销）：重新 android_workspace_pick。",
            "WORKSPACE_REVOKED");
    }

    private static String displayName(Context context, Uri treeUri) {
        try (Cursor cursor = context.getContentResolver().query(
                DocumentsContract.buildDocumentUriUsingTree(treeUri, DocumentsContract.getTreeDocumentId(treeUri)),
                new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.trim().isEmpty()) return name;
            }
        } catch (RuntimeException ignored) {
            // Fall back to the URI's last segment below.
        }
        String last = treeUri.getLastPathSegment();
        return last == null ? treeUri.toString() : last;
    }

    private static String handleOf(Uri uri) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(uri.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder();
            for (int i = 0; i < 6; i++) out.append(String.format("%02x", digest[i]));
            return out.toString();
        } catch (Exception unsupported) {
            return Integer.toHexString(uri.toString().hashCode());
        }
    }

    private static String string(String value) {
        return value == null ? "" : value;
    }
}
