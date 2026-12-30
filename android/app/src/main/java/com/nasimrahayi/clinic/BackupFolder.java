package com.nasimrahayi.clinic;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.net.Uri;
import android.util.JsonReader;
import androidx.documentfile.provider.DocumentFile;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.json.JSONObject;

/** Only the system picker can supply a directory. Never accept a path from the page. */
final class BackupFolder {
    static final int ACCESS = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
    private static final String NAME = "nasim_rahayi_autosync.json";
    private final Context context;
    private final SharedPreferences prefs;

    BackupFolder(Context context) {
        this.context = context.getApplicationContext();
        prefs = this.context.getSharedPreferences("native_backup", Context.MODE_PRIVATE);
    }

    private DocumentFile accessible(Uri uri) {
        DocumentFile dir = DocumentFile.fromTreeUri(context, uri);
        return dir != null && dir.isDirectory() && dir.canRead() && dir.canWrite() ? dir : null;
    }

    private DocumentFile saved() {
        String selected = prefs.getString("tree", null);
        for (UriPermission grant : context.getContentResolver().getPersistedUriPermissions()) {
            if (grant.isReadPermission() && grant.isWritePermission() && grant.getUri().toString().equals(selected)) {
                return accessible(grant.getUri());
            }
        }
        return null;
    }

    String current() {
        DocumentFile dir = saved();
        return dir == null ? null : label(dir);
    }

    private String label(DocumentFile dir) {
        String name = dir.getName();
        return name == null ? "پوشهٔ انتخاب‌شده" : name;
    }

    String remember(Uri uri, int flags) throws IOException {
        if ((flags & ACCESS) != ACCESS) throw new SecurityException();
        String previous = prefs.getString("tree", null);
        context.getContentResolver().takePersistableUriPermission(uri, ACCESS);
        DocumentFile dir = accessible(uri);
        if (dir == null || !prefs.edit().putString("tree", uri.toString()).commit()) {
            if (!uri.toString().equals(previous)) release(uri);
            throw new IOException();
        }
        if (previous != null && !previous.equals(uri.toString())) release(Uri.parse(previous));
        return label(dir);
    }

    private void release(Uri uri) {
        try { context.getContentResolver().releasePersistableUriPermission(uri, ACCESS); }
        catch (SecurityException ignored) { /* already revoked */ }
    }

    // A provider may silently truncate a write or return a different filename.
    private void verify(DocumentFile file, byte[] bytes) throws IOException {
        try (InputStream in = context.getContentResolver().openInputStream(file.getUri())) {
            if (in == null) throw new IOException();
            byte[] buffer = new byte[32768];
            int offset = 0;
            int count;
            while ((count = in.read(buffer)) != -1) {
                if (offset + count > bytes.length) throw new IOException();
                for (int i = 0; i < count; i++) {
                    if (buffer[i] != bytes[offset++]) throw new IOException();
                }
            }
            if (offset != bytes.length) throw new IOException();
        }
    }

    private boolean previousWasEmpty(DocumentFile file) {
        try (InputStream stream = context.getContentResolver().openInputStream(file.getUri())) {
            if (stream == null) return false;
            try (JsonReader json = new JsonReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                json.beginObject();
                while (json.hasNext()) {
                    if ("patients".equals(json.nextName())) {
                        json.beginArray();
                        return !json.hasNext();
                    }
                    json.skipValue();
                }
            }
        } catch (Exception ignored) { /* keep unreadable backups */ }
        return false;
    }

    void write(String data) throws Exception {
        DocumentFile dir = saved();
        if (dir == null) throw new SecurityException();
        JSONObject snapshot = new JSONObject(data);
        if (snapshot.optJSONArray("patients") == null || snapshot.optJSONArray("visits") == null ||
                snapshot.optJSONObject("settings") == null) throw new org.json.JSONException("Incomplete backup");
        DocumentFile old = dir.findFile(NAME);
        if (old != null && snapshot.getJSONArray("patients").length() == 0 && !previousWasEmpty(old)) {
            throw new IllegalStateException("empty");
        }
        String id = UUID.randomUUID().toString();
        DocumentFile temp = dir.createFile("application/json", "nasim-pending-" + id + ".json");
        if (temp == null) throw new IOException();
        boolean installed = false;
        boolean moved = false;
        try {
            byte[] bytes = data.getBytes(StandardCharsets.UTF_8);
            try (OutputStream out = context.getContentResolver().openOutputStream(temp.getUri(), "w")) {
                if (out == null) throw new IOException();
                out.write(bytes);
            }
            verify(temp, bytes);
            if (old != null) {
                if (!old.isFile() || !old.renameTo("nasim-previous-" + id + ".json")) throw new IOException();
                moved = true;
            }
            if (!temp.renameTo(NAME) || !NAME.equals(temp.getName())) throw new IOException();
            installed = true;
        } finally {
            if (!installed) {
                temp.delete();
                if (moved) old.renameTo(NAME);
            }
        }
        if (moved) old.delete();
    }
}
