package com.listespdr.app;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import androidx.core.content.FileProvider;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

public class MainActivity extends Activity {
    private static final String HOST = "https://appassets.androidplatform.net/";
    private static final int REQ_CAMERA = 1, REQ_GALLERY = 2, REQ_FILE = 3, REQ_SAVE = 4, REQ_PERM_CAMERA = 10;

    private WebView web;
    private ValueCallback<Uri[]> pendingCallback;
    private Uri cameraUri;
    private String pendingSave;
    private byte[] pendingBytes;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(Color.parseColor("#2a2c30"));
        getWindow().setNavigationBarColor(Color.parseColor("#2a2c30"));
        getWindow().setBackgroundDrawable(new ColorDrawable(Color.parseColor("#202226")));

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#202226"));
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setMediaPlaybackRequiresUserGesture(true);

        web.addJavascriptInterface(new Bridge(), "Android");

        // Sert les fichiers de assets/ sous https://pdr.local/ (origine stable pour IndexedDB)
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                String url = req.getUrl().toString();
                if (!url.startsWith(HOST)) return null;
                String path = url.substring(HOST.length());
                int q = path.indexOf('?');
                if (q >= 0) path = path.substring(0, q);
                if (path.isEmpty()) path = "index.html";
                // Photos AnyList : téléchargées par l'application (pas de blocage CORS)
                if (path.startsWith("anylist-photo/")) {
                    String id = path.substring("anylist-photo/".length()).replace(".jpg", "");
                    if (!id.matches("[0-9a-fA-F]{16,64}")) return new WebResourceResponse("text/plain", "utf-8", 400, "Bad Request", null, null);
                    try {
                        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL("https://photos.anylist.com/" + id + ".jpg").openConnection();
                        c.setConnectTimeout(15000);
                        c.setReadTimeout(30000);
                        int code = c.getResponseCode();
                        if (code != 200) return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, null);
                        java.util.Map<String, String> h = new java.util.HashMap<>();
                        h.put("Access-Control-Allow-Origin", "*");
                        return new WebResourceResponse("image/jpeg", null, 200, "OK", h, c.getInputStream());
                    } catch (Exception e) {
                        return new WebResourceResponse("text/plain", "utf-8", 504, "Gateway Timeout", null, null);
                    }
                }
                try {
                    InputStream in = getAssets().open(path);
                    String mime = path.endsWith(".html") ? "text/html"
                            : path.endsWith(".js") ? "application/javascript"
                            : path.endsWith(".css") ? "text/css"
                            : path.endsWith(".png") ? "image/png" : "application/octet-stream";
                    return new WebResourceResponse(mime, "utf-8", in);
                } catch (Exception e) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, null);
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                return !req.getUrl().toString().startsWith(HOST);
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (pendingCallback != null) pendingCallback.onReceiveValue(null);
                pendingCallback = cb;
                String[] types = params.getAcceptTypes();
                boolean image = false;
                if (types != null) for (String t : types) if (t != null && t.startsWith("image")) image = true;
                if (image && params.isCaptureEnabled()) startCamera();
                else if (image) startGallery();
                else startFilePicker();
                return true;
            }
        });

        if (state != null) {
            web.restoreState(state);
            String cu = state.getString("cameraUri");
            if (cu != null) cameraUri = Uri.parse(cu);
        } else {
            web.loadUrl(HOST + "index.html");
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
        if (cameraUri != null) out.putString("cameraUri", cameraUri.toString());
    }

    // ---------- appareil photo ----------
    private void startCamera() {
        // Le manifeste ne déclare pas CAMERA : l'appareil photo du téléphone peut donc être lancé sans autorisation.
        launchCamera();
    }

    private void launchCamera() {
        try {
            File dir = new File(getCacheDir(), "photos");
            if (!dir.exists()) dir.mkdirs();
            File[] old = dir.listFiles();
            if (old != null) for (File f : old) f.delete();
            String name = "photo_" + System.currentTimeMillis() + ".jpg";
            File out = new File(dir, name);
            out.createNewFile();
            cameraUri = FileProvider.getUriForFile(this, getPackageName() + ".files", out);

            Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            i.putExtra(MediaStore.EXTRA_OUTPUT, cameraUri);
            i.setClipData(ClipData.newRawUri("photo", cameraUri));
            i.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(i, REQ_CAMERA);
        } catch (ActivityNotFoundException e) {
            toast("Aucune application appareil photo trouvée");
            finishChooser(null);
        } catch (Exception e) {
            toast("Erreur appareil photo : " + e.getMessage());
            finishChooser(null);
        }
    }

    private void startGallery() {
        Intent i = new Intent(Intent.ACTION_GET_CONTENT);
        i.setType("image/*");
        i.addCategory(Intent.CATEGORY_OPENABLE);
        try {
            startActivityForResult(Intent.createChooser(i, "Choisir une photo"), REQ_GALLERY);
        } catch (Exception e) {
            toast("Aucune galerie trouvée");
            finishChooser(null);
        }
    }

    private void startFilePicker() {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("*/*");
        try {
            startActivityForResult(i, REQ_FILE);
        } catch (Exception e) {
            toast("Impossible d'ouvrir le sélecteur de fichiers");
            finishChooser(null);
        }
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
        if (code == REQ_PERM_CAMERA) {
            if (res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) launchCamera();
            else {
                toast("Autorisez l'appareil photo dans les paramètres du téléphone");
                finishChooser(null);
            }
        }
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code == REQ_CAMERA) {
            File f = cameraUri == null ? null : new File(new File(getCacheDir(), "photos"), cameraUri.getLastPathSegment());
            if (result == RESULT_OK && f != null && f.length() > 0) finishChooser(new Uri[]{cameraUri});
            else finishChooser(null);
        } else if (code == REQ_GALLERY || code == REQ_FILE) {
            Uri u = (result == RESULT_OK && data != null) ? data.getData() : null;
            finishChooser(u == null ? null : new Uri[]{u});
        } else if (code == REQ_SAVE) {
            boolean ok = false;
            if (result == RESULT_OK && data != null && data.getData() != null && (pendingSave != null || pendingBytes != null)) {
                try (OutputStream os = getContentResolver().openOutputStream(data.getData())) {
                    os.write(pendingBytes != null ? pendingBytes : pendingSave.getBytes(StandardCharsets.UTF_8));
                    ok = true;
                } catch (Exception e) {
                    toast("Erreur d'écriture : " + e.getMessage());
                }
            }
            pendingSave = null;
            pendingBytes = null;
            web.evaluateJavascript("window.onFileSaved && window.onFileSaved(" + ok + ")", null);
        }
    }

    private void finishChooser(Uri[] uris) {
        if (pendingCallback != null) {
            pendingCallback.onReceiveValue(uris);
            pendingCallback = null;
        }
    }

    private void toast(String m) {
        Toast.makeText(this, m, Toast.LENGTH_LONG).show();
    }

    // ---------- bouton retour ----------
    @Override
    public void onBackPressed() {
        web.evaluateJavascript("window.goBack ? window.goBack() : false", value -> {
            if (!"true".equals(value)) MainActivity.super.onBackPressed();
        });
    }

    // ---------- pont JavaScript ----------
    class Bridge {
        @JavascriptInterface
        public void saveFile(String name, String content) {
            runOnUiThread(() -> {
                pendingSave = content;
                pendingBytes = null;
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("application/json");
                i.putExtra(Intent.EXTRA_TITLE, name);
                try {
                    startActivityForResult(i, REQ_SAVE);
                } catch (Exception e) {
                    pendingSave = null;
                    toast("Impossible d'enregistrer le fichier");
                }
            });
        }

        @JavascriptInterface
        public void saveBase64(String name, String mime, String b64) {
            runOnUiThread(() -> {
                try {
                    pendingBytes = Base64.decode(b64, Base64.DEFAULT);
                } catch (Exception e) {
                    toast("Fichier invalide");
                    return;
                }
                pendingSave = null;
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType(mime);
                i.putExtra(Intent.EXTRA_TITLE, name);
                try {
                    startActivityForResult(i, REQ_SAVE);
                } catch (Exception e) {
                    pendingBytes = null;
                    toast("Impossible d'enregistrer le fichier");
                }
            });
        }
    }
}
