package com.nasimrahayi.clinic;

import android.annotation.SuppressLint;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.util.Base64;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewClientCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;

import org.json.JSONObject;

/**
 * Android wrapper: shows index.html from dist/ (the whole clinic app, bundled as assets) in a WebView,
 * backed by a local WAL-mode SQLite database (nasim-rahayi.db) in the app's private storage.
 * File import, file export, printing and SQLite storage are bridged to Android.
 */
public class MainActivity extends ComponentActivity {
    private static final String ORIGIN = "https://" + WebViewAssetLoader.DEFAULT_DOMAIN;
    private static final String START_URL = ORIGIN + "/assets/index.html";

    private WebView webView;
    private SqliteStore sqliteStore;
    private WebViewAssetLoader assetLoader;
    private String bridgeScript;
    private ValueCallback<Uri[]> pendingFileCallback;
    private byte[] pendingSaveBytes;
    private long lastBackPress;
    private BackupFolder backups;
    private final java.util.concurrent.ExecutorService backupWorker =
            java.util.concurrent.Executors.newSingleThreadExecutor();
    private int pendingFolderRequest;
    private final ActivityResultLauncher<Intent> folderPicker = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(), result -> {
                int id = pendingFolderRequest;
                pendingFolderRequest = 0;
                Intent intent = result.getData();
                if (id == 0) return;
                if (result.getResultCode() != RESULT_OK || intent == null || intent.getData() == null) {
                    backupResult(id, null, null);
                    return;
                }
                backupWorker.execute(() -> {
                    try {
                        backupResult(id, backups.remember(intent.getData(), intent.getFlags()), null);
                    } catch (Exception e) {
                        backupResult(id, null, "دسترسی پایدار به پوشه ممکن نیست. یک زیرپوشه در اسناد گوشی انتخاب کنید.");
                    }
                });
            });
    private final java.util.concurrent.atomic.AtomicBoolean installing = new java.util.concurrent.atomic.AtomicBoolean();

    private final ActivityResultLauncher<Intent> openFileLauncher = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(), result -> {
                if (pendingFileCallback == null) return;
                pendingFileCallback.onReceiveValue(
                        WebChromeClient.FileChooserParams.parseResult(result.getResultCode(), result.getData()));
                pendingFileCallback = null;
            });

    private final ActivityResultLauncher<Intent> saveFileLauncher = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(), result -> {
                byte[] bytes = pendingSaveBytes;
                pendingSaveBytes = null;
                Uri uri = result.getData() != null ? result.getData().getData() : null;
                if (result.getResultCode() != RESULT_OK || uri == null || bytes == null) return;
                try (OutputStream out = getContentResolver().openOutputStream(uri, "wt")) {
                    if (out == null) throw new IllegalStateException("no output stream");
                    out.write(bytes);
                    toast("فایل ذخیره شد.");
                } catch (Exception e) {
                    toast("ذخیره فایل ناموفق بود: " + e.getMessage());
                }
            });

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        backups = new BackupFolder(this);

        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF111D2C);
        webView = new WebView(this);
        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setTextZoom(100);

        assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();
        bridgeScript = readRaw(R.raw.android_bridge);

        sqliteStore = new SqliteStore(this);
        webView.addJavascriptInterface(new Bridge(), "NRAndroid");
        boolean documentStartScript = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT);
        if (documentStartScript) {
            WebViewCompat.addDocumentStartJavaScript(webView, bridgeScript, Collections.singleton(ORIGIN));
        }

        webView.setWebViewClient(new WebViewClientCompat() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (WebViewAssetLoader.DEFAULT_DOMAIN.equals(url.getHost())) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (Exception ignored) {
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (!documentStartScript) view.evaluateJavascript(bridgeScript, null);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pendingFileCallback != null) pendingFileCallback.onReceiveValue(null);
                pendingFileCallback = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try {
                    openFileLauncher.launch(intent);
                } catch (Exception e) {
                    pendingFileCallback = null;
                    callback.onReceiveValue(null);
                    return false;
                }
                return true;
            }
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                // First press closes open menus/modals (the page listens for Escape); a second press within 2 s exits.
                long now = SystemClock.elapsedRealtime();
                if (now - lastBackPress < 2000) {
                    finish();
                    return;
                }
                lastBackPress = now;
                webView.evaluateJavascript(
                        "document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));", null);
                toast("برای خروج دوباره دکمه بازگشت را بزنید.");
            }
        });

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(START_URL);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    @Override
    protected void onDestroy() {
        backupWorker.shutdown();
        if (webView != null) webView.destroy();
        if (sqliteStore != null) sqliteStore.close();
        super.onDestroy();
    }

    private void toast(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
    }

    private String readRaw(int id) {
        try (InputStream in = getResources().openRawResource(id)) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int n;
            while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
            return buf.toString(StandardCharsets.UTF_8.name());
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private void updateResult(String result) {
        installing.set(false);
        if (!isFinishing() && !isDestroyed()) {
            webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('nasim-update',{detail:"
                    + JSONObject.quote(result) + "}))", null);
        }
    }

    private void beginUpdate(String version, String digest) {
        if (!installing.compareAndSet(false, true)) return;
        if (android.os.Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            try {
                startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())));
                updateResult("permission");
            } catch (Exception e) {
                updateResult("failed");
            }
            return;
        }
        new Thread(() -> {
            try {
                Uri uri = UpdateInstaller.download(this, version, digest);
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW)
                                .setDataAndType(uri, "application/vnd.android.package-archive")
                                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
                        updateResult("opened");
                    } catch (Exception e) {
                        updateResult("failed");
                    }
                });
            } catch (SecurityException e) {
                runOnUiThread(() -> updateResult("invalid"));
            } catch (Exception e) {
                runOnUiThread(() -> updateResult("failed"));
            }
        }, "NasimUpdate").start();
    }

    private void backupResult(int id, String path, String error) {
        runOnUiThread(() -> {
            if (isDestroyed() || isFinishing()) return;
            String value = path == null ? "null" : JSONObject.quote(path);
            String failure = error == null ? "null" : JSONObject.quote(error);
            webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('nasim-backup-result',"
                    + "{detail:{id:" + id + ",path:" + value + ",error:" + failure + "}}))", null);
        });
    }

    /** Called from android_bridge.js (on a background thread). */
    private class Bridge {
        @JavascriptInterface
        public void chooseBackupFolder(int id) {
            runOnUiThread(() -> {
                if (pendingFolderRequest != 0) {
                    backupResult(id, null, "پنجرهٔ انتخاب پوشه باز است.");
                    return;
                }
                pendingFolderRequest = id;
                try {
                    folderPicker.launch(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                            .addFlags(BackupFolder.ACCESS | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                                    | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION));
                } catch (Exception e) {
                    pendingFolderRequest = 0;
                    backupResult(id, null, "انتخاب‌گر پوشهٔ اندروید باز نشد.");
                }
            });
        }

        @JavascriptInterface
        public void backupFolder(int id) {
            backupWorker.execute(() -> {
                try { backupResult(id, backups.current(), null); }
                catch (Exception e) { backupResult(id, null, null); }
            });
        }

        @JavascriptInterface
        public void writeAutoBackup(int id, String data) {
            backupWorker.execute(() -> {
                try {
                    backups.write(data);
                    backupResult(id, null, null);
                } catch (SecurityException e) {
                    backupResult(id, null, "دسترسی به پوشه قطع شده است. پوشهٔ پشتیبان را دوباره انتخاب کنید.");
                } catch (IllegalStateException e) {
                    backupResult(id, null, "empty".equals(e.getMessage())
                            ? "فهرست پرونده‌ها خالی است. برای حفظ پشتیبان قبلی، پوشه‌ای خالی انتخاب کنید."
                            : "پوشهٔ پشتیبان در دسترس نیست.");
                } catch (Exception e) {
                    backupResult(id, null, "ذخیرهٔ پشتیبان انجام نشد. فضای خالی و امکان نوشتن و تغییر نام فایل در پوشه را بررسی کنید.");
                }
            });
        }

        @JavascriptInterface
        public void installUpdate(String version, String digest) {
            runOnUiThread(() -> beginUpdate(version, digest));
        }

        @JavascriptInterface
        public void saveFile(String name, String mime, String base64) {
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            String type = mime == null ? "" : mime.split(";")[0].trim();
            runOnUiThread(() -> {
                pendingSaveBytes = bytes;
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType(type.isEmpty() ? "application/octet-stream" : type);
                intent.putExtra(Intent.EXTRA_TITLE, name);
                try {
                    saveFileLauncher.launch(intent);
                } catch (Exception e) {
                    pendingSaveBytes = null;
                    toast("ذخیره فایل ناموفق بود: " + e.getMessage());
                }
            });
        }

        @JavascriptInterface
        public void print(String title) {
            runOnUiThread(() -> {
                PrintManager pm = (PrintManager) getSystemService(PRINT_SERVICE);
                if (pm == null) return;
                pm.print(title, webView.createPrintDocumentAdapter(title), new PrintAttributes.Builder().build());
            });
        }

        private String okEnvelope(Object data) {
            try {
                JSONObject o = new JSONObject();
                o.put("ok", true);
                if (data != null) o.put("data", data);
                else o.put("data", JSONObject.NULL);
                return o.toString();
            } catch (Exception e) {
                return "{\"ok\":false,\"error\":\"JSON encode error\"}";
            }
        }

        private String errEnvelope(Exception e) {
            try {
                JSONObject o = new JSONObject();
                o.put("ok", false);
                o.put("error", e.getMessage() != null ? e.getMessage() : e.toString());
                return o.toString();
            } catch (Exception ignored) {
                return "{\"ok\":false,\"error\":\"SQLite error\"}";
            }
        }

        @JavascriptInterface
        public String dbInfo() {
            try {
                JSONObject info = new JSONObject();
                info.put("engine", "sqlite");
                info.put("path", sqliteStore.getDbPath());
                return okEnvelope(info);
            } catch (Exception e) {
                return errEnvelope(e);
            }
        }

        @JavascriptInterface
        public String dbGetMeta(String key) {
            try {
                return okEnvelope(sqliteStore.getMeta(key));
            } catch (Exception e) {
                return errEnvelope(e);
            }
        }

        @JavascriptInterface
        public String dbSetMeta(String key, String value) {
            try {
                sqliteStore.setMeta(key, value);
                return okEnvelope(true);
            } catch (Exception e) {
                return errEnvelope(e);
            }
        }

        @JavascriptInterface
        public String dbGetAll(String store) {
            try {
                return okEnvelope(sqliteStore.getAllJson(store));
            } catch (Exception e) {
                return errEnvelope(e);
            }
        }

        @JavascriptInterface
        public String dbPut(String store, String id, String data, long updatedAt) {
            try {
                sqliteStore.put(store, id, data, updatedAt);
                return okEnvelope(true);
            } catch (Exception e) {
                return errEnvelope(e);
            }
        }

        @JavascriptInterface
        public String dbPutAll(String store, String recordsJson) {
            try {
                sqliteStore.putAll(store, recordsJson);
                return okEnvelope(true);
            } catch (Exception e) {
                return errEnvelope(e);
            }
        }

        @JavascriptInterface
        public String dbReplaceAll(String mapJson) {
            try {
                sqliteStore.replaceAll(mapJson);
                return okEnvelope(true);
            } catch (Exception e) {
                return errEnvelope(e);
            }
        }

        @JavascriptInterface
        public String dbDelete(String store, String id) {
            try {
                sqliteStore.delete(store, id);
                return okEnvelope(true);
            } catch (Exception e) {
                return errEnvelope(e);
            }
        }

        @JavascriptInterface
        public String dbClear(String store) {
            try {
                sqliteStore.clear(store);
                return okEnvelope(true);
            } catch (Exception e) {
                return errEnvelope(e);
            }
        }

        @JavascriptInterface
        public String dbCounts() {
            try {
                return okEnvelope(sqliteStore.counts());
            } catch (Exception e) {
                return errEnvelope(e);
            }
        }
    }
}
