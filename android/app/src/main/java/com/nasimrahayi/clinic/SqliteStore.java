package com.nasimrahayi.clinic;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.database.sqlite.SQLiteStatement;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;

/**
 * Local WAL-mode SQLite database for the Android app (nasim-rahayi.db).
 * Mirrors the exact schema and atomic transaction guarantees of the Windows (Tauri) SQLite store.
 */
final class SqliteStore extends SQLiteOpenHelper {
    private static final String DATABASE_NAME = "nasim-rahayi.db";
    private static final int DATABASE_VERSION = 1;

    private static final Set<String> ALLOWED_STORES = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
            "patients",
            "visits",
            "contactLogs",
            "insuranceHistory",
            "auditLogs",
            "backupHistory",
            "patientReviews",
            "mergeConflictLog",
            "opiumMembers",
            "opiumPlans",
            "opiumDeliveries",
            "opiumPeriods",
            "settings",
            "staff"
    )));

    private final String dbPath;

    SqliteStore(Context context) {
        super(context.getApplicationContext(), DATABASE_NAME, null, DATABASE_VERSION);
        this.dbPath = context.getApplicationContext().getDatabasePath(DATABASE_NAME).getAbsolutePath();
    }

    String getDbPath() {
        return dbPath;
    }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        super.onConfigure(db);
        db.enableWriteAheadLogging();
    }

    @Override
    public void onOpen(SQLiteDatabase db) {
        super.onOpen(db);
        if (!db.isReadOnly()) {
            execPragma(db, "PRAGMA synchronous = NORMAL");
            execPragma(db, "PRAGMA temp_store = MEMORY");
            execPragma(db, "PRAGMA busy_timeout = 5000");
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_records_store_updated ON records (store, updated_at)");
        }
    }

    private static void execPragma(SQLiteDatabase db, String sql) {
        try (Cursor c = db.rawQuery(sql, null)) {
            c.moveToFirst();
        }
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL(
                "CREATE TABLE IF NOT EXISTS records ("
                        + "store TEXT NOT NULL,"
                        + "id TEXT NOT NULL,"
                        + "data TEXT NOT NULL,"
                        + "updated_at INTEGER NOT NULL DEFAULT 0,"
                        + "PRIMARY KEY (store, id))"
        );
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_records_store_updated ON records (store, updated_at)");
        db.execSQL(
                "CREATE TABLE IF NOT EXISTS meta ("
                        + "key TEXT PRIMARY KEY,"
                        + "value TEXT NOT NULL)"
        );
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        // Schema v1; future migrations will be added here without dropping user data.
    }

    private static void validateStore(String store) {
        if (store == null || !ALLOWED_STORES.contains(store)) {
            throw new IllegalArgumentException("Unknown store: " + store);
        }
    }

    synchronized String getMeta(String key) {
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor c = db.rawQuery("SELECT value FROM meta WHERE key = ?", new String[]{key})) {
            return c.moveToFirst() ? c.getString(0) : null;
        }
    }

    synchronized void setMeta(String key, String value) {
        SQLiteDatabase db = getWritableDatabase();
        db.execSQL("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", new Object[]{key, value});
    }

    synchronized String getAllJson(String store) {
        validateStore(store);
        SQLiteDatabase db = getReadableDatabase();
        StringBuilder sb = new StringBuilder();
        sb.append('[');
        try (Cursor c = db.rawQuery(
                "SELECT data FROM records WHERE store = ? ORDER BY rowid ASC",
                new String[]{store})) {
            boolean first = true;
            while (c.moveToNext()) {
                if (!first) sb.append(',');
                sb.append(c.getString(0));
                first = false;
            }
        }
        sb.append(']');
        return sb.toString();
    }

    synchronized void put(String store, String id, String data, long updatedAt) {
        validateStore(store);
        SQLiteDatabase db = getWritableDatabase();
        db.execSQL(
                "INSERT OR REPLACE INTO records (store, id, data, updated_at) VALUES (?, ?, ?, ?)",
                new Object[]{store, id, data, updatedAt}
        );
    }

    synchronized void putAll(String store, String recordsJson) throws Exception {
        validateStore(store);
        JSONArray arr = new JSONArray(recordsJson == null || recordsJson.isEmpty() ? "[]" : recordsJson);
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        SQLiteStatement ins = null;
        try {
            db.execSQL("DELETE FROM records WHERE store = ?", new Object[]{store});
            ins = db.compileStatement(
                    "INSERT OR REPLACE INTO records (store, id, data, updated_at) VALUES (?, ?, ?, ?)");
            for (int i = 0; i < arr.length(); i++) {
                JSONObject item = arr.getJSONObject(i);
                ins.clearBindings();
                ins.bindString(1, store);
                ins.bindString(2, item.getString("id"));
                ins.bindString(3, item.getString("data"));
                ins.bindLong(4, item.optLong("updatedAt", 0L));
                ins.executeInsert();
            }
            db.setTransactionSuccessful();
        } finally {
            if (ins != null) ins.close();
            db.endTransaction();
        }
    }

    synchronized void replaceAll(String mapJson) throws Exception {
        JSONObject map = new JSONObject(mapJson == null || mapJson.isEmpty() ? "{}" : mapJson);
        Iterator<String> validateIt = map.keys();
        while (validateIt.hasNext()) {
            validateStore(validateIt.next());
        }

        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        SQLiteStatement del = null;
        SQLiteStatement ins = null;
        try {
            del = db.compileStatement("DELETE FROM records WHERE store = ?");
            ins = db.compileStatement(
                    "INSERT OR REPLACE INTO records (store, id, data, updated_at) VALUES (?, ?, ?, ?)");
            Iterator<String> it = map.keys();
            while (it.hasNext()) {
                String store = it.next();
                del.clearBindings();
                del.bindString(1, store);
                del.executeUpdateDelete();

                JSONArray arr = map.optJSONArray(store);
                if (arr == null) continue;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject item = arr.getJSONObject(i);
                    ins.clearBindings();
                    ins.bindString(1, store);
                    ins.bindString(2, item.getString("id"));
                    ins.bindString(3, item.getString("data"));
                    ins.bindLong(4, item.optLong("updatedAt", 0L));
                    ins.executeInsert();
                }
            }
            db.setTransactionSuccessful();
        } finally {
            if (del != null) del.close();
            if (ins != null) ins.close();
            db.endTransaction();
        }
    }

    synchronized void delete(String store, String id) {
        validateStore(store);
        SQLiteDatabase db = getWritableDatabase();
        db.execSQL("DELETE FROM records WHERE store = ? AND id = ?", new Object[]{store, id});
    }

    synchronized void clear(String store) {
        validateStore(store);
        SQLiteDatabase db = getWritableDatabase();
        db.execSQL("DELETE FROM records WHERE store = ?", new Object[]{store});
    }

    synchronized JSONObject counts() throws Exception {
        SQLiteDatabase db = getReadableDatabase();
        JSONObject out = new JSONObject();
        for (String s : ALLOWED_STORES) {
            out.put(s, 0);
        }
        try (Cursor c = db.rawQuery("SELECT store, COUNT(*) FROM records GROUP BY store", null)) {
            while (c.moveToNext()) {
                String store = c.getString(0);
                if (ALLOWED_STORES.contains(store)) {
                    out.put(store, c.getLong(1));
                }
            }
        }
        return out;
    }
}
