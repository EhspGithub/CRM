package com.nasimrahayi.clinic;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import androidx.core.content.FileProvider;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import javax.net.ssl.HttpsURLConnection;

final class UpdateInstaller {
    private static final String DOWNLOAD = "https://github.com/EhspGithub/CRM-Nasim-Download/releases/download/";
    private static final int MAX_BYTES = 128 * 1024 * 1024;

    // GET_SIGNATURES also works on the oldest supported devices (API 24).
    @SuppressWarnings("deprecation")
    static Uri download(Context context, String version, String digest) throws Exception {
        if (version == null || !version.matches("[0-9]{1,6}(\\.[0-9]{1,6}){2}") ||
                digest == null || !digest.matches("sha256:[0-9a-f]{64}")) throw new SecurityException();
        String name = "NasimRahayi-Android-v" + version + ".apk";
        File dir = new File(context.getCacheDir(), "updates");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException();
        File temp = File.createTempFile("update-", ".apk", dir);
        try {
            HttpsURLConnection connection = (HttpsURLConnection) new URL(DOWNLOAD + "v" + version + "/" + name).openConnection();
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(30000);
            MessageDigest hash = MessageDigest.getInstance("SHA-256");
            try {
                if (connection.getResponseCode() != 200) throw new IOException();
                try (InputStream in = connection.getInputStream(); FileOutputStream out = new FileOutputStream(temp)) {
                    byte[] buffer = new byte[32768];
                    int total = 0;
                    int n;
                    while ((n = in.read(buffer)) != -1) {
                        total += n;
                        if (total > MAX_BYTES) throw new IOException();
                        hash.update(buffer, 0, n);
                        out.write(buffer, 0, n);
                    }
                }
            } finally {
                connection.disconnect();
            }
            StringBuilder actual = new StringBuilder("sha256:");
            for (byte b : hash.digest()) actual.append(String.format(java.util.Locale.ROOT, "%02x", b & 255));
            if (!digest.contentEquals(actual)) throw new SecurityException();
            PackageManager pm = context.getPackageManager();
            PackageInfo current = pm.getPackageInfo(context.getPackageName(), PackageManager.GET_SIGNATURES);
            PackageInfo next = pm.getPackageArchiveInfo(temp.getAbsolutePath(), PackageManager.GET_SIGNATURES);
            if (next == null || !current.packageName.equals(next.packageName) ||
                    next.versionCode <= current.versionCode || !version.equals(next.versionName) ||
                    next.signatures == null || next.signatures.length == 0 ||
                    !Arrays.equals(current.signatures, next.signatures)) throw new SecurityException();
            File apk = new File(dir, "nasim-update.apk");
            if (!temp.renameTo(apk)) throw new IOException();
            return FileProvider.getUriForFile(context, context.getPackageName() + ".updates", apk);
        } finally {
            if (temp.exists()) temp.delete();
        }
    }
}
