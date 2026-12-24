package com.listespdr.app;

import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;

import java.io.ByteArrayOutputStream;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

/** Impression d'étiquettes sur Marklife P15 (Bluetooth LE, tête de 96 points). */
@SuppressLint("MissingPermission")
@SuppressWarnings("deprecation")
class LabelPrinter {
    static final int ROW_BYTES = 12;

    static class Label {
        byte[] data;   // ROW_BYTES octets par ligne
        int lines;
        int copies;
    }

    interface Listener {
        void onState(String state, int done, int total, String message);
    }

    private static final UUID SERVICE = uuid("ff00"), RX = uuid("ff01"), TX = uuid("ff02"), CX = uuid("ff03"), CCCD = uuid("2902");
    private static final String[] NAMES = {"P15", "LP15", "ISPACE_LP15", "OUT_LPC", "P1S", "P12"};

    private static UUID uuid(String s) {
        return UUID.fromString("0000" + s + "-0000-1000-8000-00805f9b34fb");
    }

    private interface Cond { boolean ok(); }

    private static class PrintError extends Exception {
        PrintError(String m) { super(m); }
    }

    private final Context ctx;
    private final Listener out;

    private volatile boolean running, cancel;
    private volatile BluetoothDevice found;
    private volatile boolean connected, dead, servicesReady, mtuDone, descDone, writing, resultOk;
    private volatile int mtu, scanFailed;
    private volatile String fault;
    private final AtomicInteger credits = new AtomicInteger();
    private volatile boolean hasCredits;

    LabelPrinter(Context c, Listener l) {
        ctx = c.getApplicationContext();
        out = l;
    }

    boolean isRunning() { return running; }

    void cancel() { cancel = true; }

    synchronized boolean start(List<Label> labels, int darkness) {
        if (running) return false;
        running = true;
        cancel = false;
        new Thread(() -> run(labels, darkness), "etiquettes").start();
        return true;
    }

    private void run(List<Label> labels, int darkness) {
        int total = 0, done = 0;
        for (Label l : labels) total += l.copies;
        BluetoothGatt gatt = null;
        String error = null;
        try {
            out.onState("search", 0, total, "");
            BluetoothDevice dev = scan();
            out.onState("connect", 0, total, "");
            gatt = connect(dev);
            BluetoothGattCharacteristic tx = gatt.getService(SERVICE).getCharacteristic(TX);
            for (Label l : labels) {
                for (int c = 0; c < l.copies && !cancel; c++) {
                    out.onState("print", done, total, "");
                    printOne(gatt, tx, l, darkness);
                    done++;
                }
                if (cancel) break;
            }
        } catch (PrintError e) {
            error = e.getMessage();
        } catch (SecurityException e) {
            error = "Autorisez le Bluetooth (appareils à proximité) dans les paramètres du téléphone.";
        } catch (Exception e) {
            error = "Erreur d'impression : " + e.getMessage();
        } finally {
            if (gatt != null) {
                try { gatt.disconnect(); } catch (Exception ignored) { }
                pause(300);
                try { gatt.close(); } catch (Exception ignored) { }
            }
            running = false;
        }
        if (error != null) out.onState("error", done, total, error);
        else out.onState(cancel && done < total ? "cancelled" : "done", done, total, "");
    }

    // ---------- recherche ----------
    private BluetoothDevice scan() throws PrintError {
        BluetoothManager bm = (BluetoothManager) ctx.getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter ad = bm == null ? null : bm.getAdapter();
        BluetoothLeScanner sc = ad == null || !ad.isEnabled() ? null : ad.getBluetoothLeScanner();
        if (sc == null) throw new PrintError("Activez le Bluetooth du téléphone.");
        found = null;
        scanFailed = 0;
        final Set<String> seen = ConcurrentHashMap.newKeySet();
        ScanCallback cb = new ScanCallback() {
            @Override
            public void onScanResult(int type, ScanResult r) {
                String n = r.getScanRecord() == null ? null : r.getScanRecord().getDeviceName();
                if (n == null) return;
                String u = n.toUpperCase(Locale.ROOT);
                for (String p : NAMES) if (u.startsWith(p)) { found = r.getDevice(); return; }
                seen.add(n);
            }

            @Override
            public void onScanFailed(int code) { scanFailed = code; }
        };
        ScanSettings st = new ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build();
        sc.startScan(null, st, cb);
        try {
            await(() -> found != null || cancel || scanFailed != 0, 12000);
        } finally {
            try { sc.stopScan(cb); } catch (Exception ignored) { }
        }
        if (cancel) throw new PrintError("Impression annulée.");
        if (scanFailed != 0) throw new PrintError("Recherche Bluetooth impossible (code " + scanFailed + "). Attendez 30 secondes et réessayez.");
        if (found == null) {
            String m = "Imprimante P15 introuvable. Allumez-la, rapprochez-la et fermez l'application Marklife.";
            if (!seen.isEmpty()) m += " Appareils vus : " + String.join(", ", new TreeSet<>(seen)) + ".";
            throw new PrintError(m);
        }
        return found;
    }

    // ---------- connexion ----------
    private BluetoothGatt connect(BluetoothDevice dev) throws PrintError {
        for (int attempt = 0; attempt < 4 && !cancel; attempt++) {
            connected = dead = servicesReady = mtuDone = descDone = writing = resultOk = hasCredits = false;
            fault = null;
            mtu = 23;
            credits.set(0);
            BluetoothGatt g = dev.connectGatt(ctx, false, callback, BluetoothDevice.TRANSPORT_LE);
            if (g == null) { pause(300); continue; }
            await(() -> connected || dead, 10000);
            if (connected && !dead) {
                pause(200);
                if (g.requestMtu(185)) await(() -> mtuDone || dead, 3000);
                if (g.discoverServices()) await(() -> servicesReady || dead, 8000);
                BluetoothGattService s = servicesReady ? g.getService(SERVICE) : null;
                if (s != null && s.getCharacteristic(TX) != null) {
                    subscribe(g, s.getCharacteristic(RX));
                    subscribe(g, s.getCharacteristic(CX));
                    if (s.getCharacteristic(CX) != null) await(() -> hasCredits || dead, 2000);
                    if (!dead) return g;
                }
            }
            g.disconnect();
            g.close();
            pause(400);
        }
        if (cancel) throw new PrintError("Impression annulée.");
        throw new PrintError("Connexion à l'imprimante impossible. Éteignez-la, rallumez-la et fermez l'application Marklife.");
    }

    private void subscribe(BluetoothGatt g, BluetoothGattCharacteristic c) {
        if (c == null || dead) return;
        g.setCharacteristicNotification(c, true);
        BluetoothGattDescriptor d = c.getDescriptor(CCCD);
        if (d == null) return;
        descDone = false;
        d.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
        if (g.writeDescriptor(d)) await(() -> descDone || dead, 3000);
    }

    private final BluetoothGattCallback callback = new BluetoothGattCallback() {
        @Override
        public void onConnectionStateChange(BluetoothGatt g, int status, int state) {
            if (state == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) connected = true;
            else dead = true;
        }

        @Override
        public void onMtuChanged(BluetoothGatt g, int m, int status) {
            if (status == BluetoothGatt.GATT_SUCCESS) mtu = m;
            mtuDone = true;
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt g, int status) { servicesReady = true; }

        @Override
        public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor d, int status) { descDone = true; }

        @Override
        public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic c, int status) { writing = false; }

        @Override
        public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c) {
            byte[] v = c.getValue();
            if (v == null || v.length == 0) return;
            int a = v[0] & 0xFF, b = v.length > 1 ? v[1] & 0xFF : 0;
            if (CX.equals(c.getUuid()) && a == 0x01 && v.length > 1) {
                hasCredits = true;
                credits.addAndGet(b);
            } else if (a == 0xAA || a == 0x4F || a == 0x4B) {
                resultOk = true;
            } else if (a == 0xFF && v.length > 1) {
                if (b == 1) fault = "Plus d'étiquettes dans l'imprimante.";
                else if (b == 2) fault = "Le couvercle de l'imprimante est ouvert.";
                else if (b == 3) fault = "L'imprimante est trop chaude. Attendez quelques minutes.";
            }
        }
    };

    // ---------- impression ----------
    private void printOne(BluetoothGatt g, BluetoothGattCharacteristic tx, Label l, int darkness) throws PrintError {
        fault = null;
        ByteArrayOutputStream pre = new ByteArrayOutputStream();
        put(pre, 0x10, 0xFF, 0x10, 0x00, darkness);        // noirceur
        for (int i = 0; i < 15; i++) pre.write(0);         // réveil
        put(pre, 0x10, 0xFF, 0xF1, 0x02);                  // début
        send(g, tx, pre.toByteArray());
        if (hasCredits) await(() -> credits.get() >= 3 || dead, 1000);

        ByteArrayOutputStream job = new ByteArrayOutputStream();
        put(job, 0x1D, 0x76, 0x30, 0x00, ROW_BYTES, 0, l.lines & 0xFF, (l.lines >> 8) & 0xFF);
        job.write(l.data, 0, l.data.length);
        put(job, 0x1D, 0x0C);                              // avancer jusqu'à l'étiquette suivante
        put(job, 0x10, 0xFF, 0xF1, 0x45);                  // fin
        resultOk = false;
        send(g, tx, job.toByteArray());
        // L'imprimante confirme la fin ; sans réponse, on laisse le temps d'imprimer.
        await(() -> resultOk || dead || fault != null, 3000 + l.lines * 8);
        if (fault != null) throw new PrintError(fault);
        pause(300);
    }

    private static void put(ByteArrayOutputStream o, int... b) {
        for (int x : b) o.write(x);
    }

    private void send(BluetoothGatt g, BluetoothGattCharacteristic tx, byte[] data) throws PrintError {
        int size = Math.max(20, Math.min(95, mtu - 3));
        tx.setWriteType(BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE);
        for (int off = 0; off < data.length; ) {
            if (hasCredits && credits.get() <= 0) await(() -> credits.get() > 0 || dead || fault != null, 1000);
            if (dead) throw new PrintError("Connexion perdue avec l'imprimante.");
            if (fault != null) throw new PrintError(fault);
            int n = Math.min(size, data.length - off);
            byte[] part = new byte[n];
            System.arraycopy(data, off, part, 0, n);
            boolean ok = false;
            for (int t = 0; t < 50 && !ok && !dead; t++) {
                tx.setValue(part);
                writing = true;
                ok = g.writeCharacteristic(tx);
                if (!ok) { writing = false; pause(20); }
            }
            if (!ok) throw new PrintError("Connexion perdue avec l'imprimante.");
            await(() -> !writing || dead, 1000);
            credits.updateAndGet(x -> x > 0 ? x - 1 : 0);
            off += n;
            pause(30);
        }
    }

    private static void await(Cond c, long ms) {
        long end = System.currentTimeMillis() + ms;
        while (!c.ok() && System.currentTimeMillis() < end) pause(10);
    }

    private static void pause(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignored) { }
    }
}
