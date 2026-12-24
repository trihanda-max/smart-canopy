// =====================================================================
// KONFIGURASI FIREBASE & MODE REAL
// Token Bot Telegram WAJIB disimpan di ESP32/backend, bukan di sini.
// =====================================================================
const MODE_DEMO = false; // false = terhubung langsung ke alat ESP32 asli
const USE_FIREBASE = true;
const FIREBASE_ROOT = "smartcanopy";
const OFFLINE_STALE_MS = 45000; // dianggap offline jika >45 detik tanpa update ESP32

const firebaseConfig = {
  apiKey: "AIzaSyDY34lIMx1AWDVfK-08s39dltAShzj_kVs",
  authDomain: "smart-canopy-iot.firebaseapp.com",
  databaseURL:
    "https://smart-canopy-iot-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "smart-canopy-iot",
  storageBucket: "smart-canopy-iot.firebasestorage.app",
  messagingSenderId: "300056822446",
  appId: "1:300056822446:web:fec6d6576535a145bc633f",
};

let db = null;
let fbStatus = USE_FIREBASE ? "connecting" : "local";
let cloudRiwayat = null;
const offlineQueue = [];

let pendingAckCmdId = null;
let pendingCmdUntil = 0;

const state = {
  suhu: 0,
  kelembapan: 0,
  cuaca: "CERAH", // "CERAH" | "HUJAN"
  hujanAdc: 4095,
  hujanPersen: 0,
  kanopiPos: 1, // 0 = TERTUTUP / OFF (90°), 1 = TERBUKA / ON (0°)
  mode: "OTOMATIS", // "OTOMATIS" | "MANUAL"
  online: false,
  telegramOn: true,
  lastChange: "--:--",
  wifiSsid: "-",
  uptime: "00:00:00",
  offlineTerakhir: "00:00:00",
  totalOffline: "00:00:00",
  lastSeenMs: 0,
  mqttAktif: false,
};

const defaultDummyRiwayat = [
  {
    waktu: "2026-12-19 14:20:00",
    cuaca: "CERAH",
    suhu: 30,
    kanopi: "TERBUKA",
    pemicu: "Otomatis (Sensor)",
    ket: "Cuaca cerah, kanopi terbuka.",
  },
];

let riwayatData = MODE_DEMO ? [...defaultDummyRiwayat] : [];

const mqttLogs = [
  { cls: "ok", text: "[INIT] Dashboard Smart Canopy siap." },
  {
    cls: "ok",
    text: "[INFO] ESP32: MQTTS 8883 • Firebase RTDB (HTTPS) • Web: HTTPS + WSS 443.",
  },
  {
    cls: "tg",
    text: "[TELEGRAM] Notifikasi dikirim oleh ESP32 per kejadian.",
  },
];

const BT_COMMANDS_TEXT = [
  "STATUS             - cek sensor & kondisi alat",
  "BUKA               - kanopi terbuka (manual)",
  "TUTUP              - kanopi tertutup (manual)",
  "AUTO               - kembali ke mode otomatis",
  "WIFI:ssid,password - ubah jaringan Wi-Fi ESP32",
  "RESETWIFI          - hapus Wi-Fi tersimpan & restart",
].join("\n");

// =====================================================================
// HELPER FORMAT & SVG
// =====================================================================
const POS_MAP = [
  { label: "TERTUTUP", title: "Tertutup (OFF)", sudut: 90, cls: "closed" },
  { label: "TERBUKA", title: "Terbuka (ON)", sudut: 0, cls: "open" },
];

const PAGE_HEADINGS = {
  ringkasan: "Smart Canopy",
  riwayat: "Riwayat",
  keamanan: "Keamanan Jaringan",
  pengaturan: "Pengaturan",
};

function pad(n) {
  return String(n).padStart(2, "0");
}
function pad3(n) {
  return String(n).padStart(3, "0");
}
function formatJam(date) {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function formatTimestamp(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
function formatFirebaseKey(date) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}_${pad3(date.getMilliseconds())}`;
}

function parseKanopiPos(label) {
  const s = String(label || "").toUpperCase();
  if (s.includes("TUTUP") || s === "CLOSED" || s === "OFF") return 0;
  return 1;
}

function normalizeRiwayatItem(item) {
  let waktuMs = 0;
  let waktuStr = "";

  if (item.waktu_ms != null && Number.isFinite(Number(item.waktu_ms))) {
    waktuMs = Number(item.waktu_ms);
    waktuStr = formatTimestamp(new Date(waktuMs));
  } else if (typeof item.waktu === "string" && item.waktu.trim()) {
    const raw = item.waktu.trim();
    if (raw.includes("T")) {
      const parsed = Date.parse(raw);
      if (!Number.isNaN(parsed)) {
        waktuMs = parsed;
        waktuStr = formatTimestamp(new Date(parsed));
      } else {
        waktuStr = raw;
      }
    } else {
      waktuStr = raw;
      const parsed = Date.parse(raw.replace(" ", "T"));
      if (!Number.isNaN(parsed)) waktuMs = parsed;
    }
  }

  return {
    waktu: waktuStr || "-",
    _ms: waktuMs,
    cuaca: String(item.cuaca || "CERAH").toUpperCase(),
    suhu: item.suhu != null ? item.suhu : "-",
    kanopi: String(item.kanopi || "-").toUpperCase(),
    pemicu: String(item.pemicu || "-"),
    ket: String(item.ket || "-"),
  };
}

function applyDemoMode() {
  document.querySelectorAll('[data-demo="true"]').forEach((el) => {
    el.style.display = MODE_DEMO ? "" : "none";
  });
}

function rebuildRiwayatList() {
  const base =
    cloudRiwayat !== null
      ? cloudRiwayat
      : MODE_DEMO
        ? defaultDummyRiwayat
        : [];
  const queuedRows = offlineQueue.map((item) => item.data);
  riwayatData = [...queuedRows, ...base].sort((a, b) => {
    if ((b._ms || 0) !== (a._ms || 0)) return (b._ms || 0) - (a._ms || 0);
    return String(b.waktu || "").localeCompare(String(a.waktu || ""));
  });
}

function getWeatherSVG(theme) {
  if (theme === "rainy") {
    return `<svg viewBox="0 0 64 64" fill="none" stroke="#fff" stroke-width="2.8" stroke-linecap="round">
      <path d="M18 36h28a10 10 0 001-19.9A13 13 0 0021.5 14 9 9 0 0018 36z" fill="rgba(255,255,255,0.22)"/>
      <line x1="22" y1="43" x2="18" y2="53"/><line x1="34" y1="43" x2="30" y2="53"/><line x1="46" y1="43" x2="42" y2="53"/>
    </svg>`;
  }
  return `<svg viewBox="0 0 64 64" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round">
    <circle cx="32" cy="32" r="13" fill="rgba(255,255,255,0.28)"/>
    <line x1="32" y1="8" x2="32" y2="14"/><line x1="32" y1="50" x2="32" y2="56"/>
    <line x1="8" y1="32" x2="14" y2="32"/><line x1="50" y1="32" x2="56" y2="32"/>
    <line x1="15" y1="15" x2="19.5" y2="19.5"/><line x1="44.5" y1="44.5" x2="49" y2="49"/>
    <line x1="49" y1="15" x2="44.5" y2="19.5"/><line x1="19.5" y1="44.5" x2="15" y2="49"/>
  </svg>`;
}

function getCanopySVG(pos) {
  const isOpen = pos === 1;
  const startX = 11;
  const panels = 6;
  const stepX = isOpen ? 2 : 7;
  const endX = startX + panels * stepX;

  const topLo = isOpen ? 16 : 18;
  const topHi = isOpen ? 22 : 21;
  const botLo = isOpen ? 29 : 28;
  const botHi = isOpen ? 35 : 31;
  const railY = Math.round((topHi + botHi) / 2);
  const sw = isOpen ? 0.9 : 1.3;

  let pleats = "";
  for (let i = 0; i < panels; i++) {
    const x1 = startX + i * stepX;
    const x2 = x1 + stepX;
    const even = i % 2 === 0;
    const ty1 = even ? topHi : topLo;
    const ty2 = even ? topLo : topHi;
    const by1 = even ? botHi : botLo;
    const by2 = even ? botLo : botHi;
    const fill = even ? "rgba(255,255,255,0.42)" : "rgba(255,255,255,0.16)";
    pleats += `<polygon points="${x1},${ty1} ${x2},${ty2} ${x2},${by2} ${x1},${by1}" fill="${fill}" stroke="#fff" stroke-width="${sw}"/>`;
  }

  const rail = isOpen
    ? `<line x1="${endX}" y1="${railY}" x2="52" y2="${railY}" stroke="rgba(255,255,255,0.5)" stroke-width="1.5" stroke-dasharray="3 3"/>`
    : "";
  const rightPostTop = isOpen ? railY : botHi;

  return `<svg viewBox="0 0 64 64" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <line x1="8" y1="54" x2="56" y2="54" stroke="rgba(255,255,255,0.65)" stroke-width="2"/>
    <line x1="12" y1="${botHi}" x2="12" y2="54" stroke="rgba(255,255,255,0.85)" stroke-width="2.2"/>
    <line x1="52" y1="${rightPostTop}" x2="52" y2="54" stroke="rgba(255,255,255,0.55)" stroke-width="2"/>
    ${rail}
    ${pleats}
  </svg>`;
}

let toastTimer;
function showToast(message) {
  const toast = document.getElementById("toast");
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
}

function addLog(text, cls = "ok") {
  mqttLogs.unshift({
    cls,
    text: `[${formatTimestamp(new Date()).slice(11)}] ${text}`,
  });
  if (mqttLogs.length > 40) mqttLogs.pop();
}

// =====================================================================
// KONEKSI FIREBASE REALTIME DATABASE
// =====================================================================
function buildStatusPayload(now) {
  const pos = POS_MAP[state.kanopiPos];
  return {
    suhu: state.suhu,
    kelembapan: state.kelembapan,
    cuaca: state.cuaca,
    hujan_adc: state.hujanAdc,
    kanopi: pos.label,
    sudut_servo: pos.sudut,
    mode: state.mode,
    online: state.online,
    wifi_ssid: state.wifiSsid,
    uptime: state.uptime,
    updated_at: formatTimestamp(now || new Date()),
  };
}

function kirimKontrolFirebase(patch, withCmdId = true, labelAksi = "") {
  if (!USE_FIREBASE || !db) {
    showToast("Firebase belum terhubung.");
    return;
  }

  const cmdId = withCmdId ? Date.now() : null;
  const payload = withCmdId
    ? { ...patch, cmd_id: cmdId, sumber: "WEB" }
    : { ...patch };

  if (withCmdId) {
    pendingAckCmdId = cmdId;
    pendingCmdUntil = Date.now() + 20000;
  }

  db.ref(`${FIREBASE_ROOT}/kontrol`)
    .update(payload)
    .then(() => {
      addLog(`[WEB->FB] Kontrol dikirim: ${JSON.stringify(payload)}`, "ok");
      renderMqttLogs();
      if (labelAksi) {
        showToast(`${labelAksi} — menunggu respons ESP32 (±10 dtk)...`);
      }
    })
    .catch((err) => {
      pendingAckCmdId = null;
      addLog(
        `[FIREBASE-ERR] Gagal kirim kontrol: ${err.code || err.message}`,
        "warn",
      );
      renderMqttLogs();
      showToast("Gagal mengirim kontrol ke Firebase.");
    });
}

function simpanStatusFirebase(patch) {
  if (!USE_FIREBASE || !db) return;
  db.ref(`${FIREBASE_ROOT}/status`)
    .update(patch)
    .catch((err) => {
      addLog(
        `[FIREBASE-ERR] Gagal simpan status: ${err.code || err.message}`,
        "warn",
      );
      renderMqttLogs();
    });
}

function simpanRiwayatFirebase(key, row) {
  if (!USE_FIREBASE || !db) return;
  db.ref(`${FIREBASE_ROOT}/riwayat/${key}`)
    .set(row)
    .catch((err) => {
      addLog(
        `[FIREBASE-ERR] Gagal simpan riwayat: ${err.code || err.message}`,
        "warn",
      );
      renderMqttLogs();
    });
}

function syncOfflineQueue() {
  if (!USE_FIREBASE || !db || offlineQueue.length === 0) return;
  const jumlah = offlineQueue.length;
  const updates = {};
  offlineQueue.forEach((item) => {
    updates[item.key] = item.data;
  });
  db.ref(`${FIREBASE_ROOT}/riwayat`)
    .update(updates)
    .then(() => {
      offlineQueue.length = 0;
      addLog(`[FIREBASE-SYNC] ${jumlah} catatan offline tersinkron.`, "ok");
      rebuildRiwayatList();
      renderAll();
      showToast(`${jumlah} catatan offline disinkronkan ke Firebase.`);
    })
    .catch((err) => {
      addLog(
        `[FIREBASE-ERR] Sync offline gagal: ${err.code || err.message}`,
        "warn",
      );
      renderMqttLogs();
    });
}

function cekOnlineDariData(dataOnlineFlag, lastSeenMs) {
  if (lastSeenMs > 0 && Date.now() - lastSeenMs > OFFLINE_STALE_MS) {
    return false;
  }
  return Boolean(dataOnlineFlag);
}

function initFirebase() {
  if (!USE_FIREBASE) {
    fbStatus = "local";
    addLog("[FIREBASE] Dinonaktifkan (Mode Lokal).", "warn");
    renderAll();
    return;
  }

  if (typeof window.firebase === "undefined") {
    fbStatus = "disconnected";
    addLog(
      "[FIREBASE-ERR] SDK belum termuat. Cek koneksi internet & script CDN.",
      "warn",
    );
    renderAll();
    return;
  }

  try {
    if (!firebase.apps.length) {
      firebase.initializeApp(firebaseConfig);
    }
    db = firebase.database();
  } catch (err) {
    fbStatus = "error";
    addLog(`[FIREBASE-ERR] Init gagal: ${err.message}`, "warn");
    renderAll();
    return;
  }

  db.ref(".info/connected").on("value", (snap) => {
    const connected = Boolean(snap.val());
    if (fbStatus !== "error") {
      fbStatus = connected ? "connected" : "disconnected";
    }
    if (connected) {
      addLog("[FIREBASE] Terhubung real-time ke Realtime Database.", "ok");
      if (state.online && offlineQueue.length > 0) syncOfflineQueue();
    }
    renderAll();
  });

  db.ref(`${FIREBASE_ROOT}/status`).on(
    "value",
    (snap) => {
      const data = snap.val();
      if (!data) return;

      if (Number.isFinite(Number(data.suhu))) state.suhu = Number(data.suhu);
      if (Number.isFinite(Number(data.kelembapan)))
        state.kelembapan = Number(data.kelembapan);

      const adcRaw = data.hujan_adc != null ? data.hujan_adc : data.hujan;
      if (adcRaw != null && Number.isFinite(Number(adcRaw))) {
        const adc = Number(adcRaw);
        state.hujanAdc = adc;
        state.hujanPersen =
          data.hujan_persen != null && Number.isFinite(Number(data.hujan_persen))
            ? Number(data.hujan_persen)
            : Math.min(100, Math.max(0, Math.round(((4095 - adc) / 4095) * 100)));
      }

      if (data.cuaca) {
        state.cuaca =
          String(data.cuaca).toUpperCase() === "HUJAN" ? "HUJAN" : "CERAH";
      } else if (data.status) {
        state.cuaca = String(data.status).toUpperCase().includes("HUJAN")
          ? "HUJAN"
          : "CERAH";
      } else if (adcRaw != null) {
        state.cuaca = Number(adcRaw) < 2400 ? "HUJAN" : "CERAH";
      }

      // Cek konfirmasi perintah web (agar slider tidak loncat balik saat menunggu ESP32)
      const ackId =
        data.last_cmd_id != null ? Number(data.last_cmd_id) : null;
      const sedangMenungguAck =
        pendingAckCmdId !== null && Date.now() < pendingCmdUntil;

      if (pendingAckCmdId !== null && ackId === pendingAckCmdId) {
        pendingAckCmdId = null;
        pendingCmdUntil = 0;
        const posBaru = POS_MAP[parseKanopiPos(data.kanopi || data.status)];
        addLog(
          `[ESP32-ACK] Perintah dikonfirmasi: ${String(data.mode || "").toUpperCase()} • ${posBaru.label}.`,
          "ok",
        );
        showToast(
          `ESP32 OK: ${String(data.mode || "").toUpperCase()} • ${posBaru.title}`,
        );
      }

      if (!sedangMenungguAck || ackId === pendingAckCmdId) {
        if (data.kanopi != null) state.kanopiPos = parseKanopiPos(data.kanopi);
        else if (data.status != null)
          state.kanopiPos = parseKanopiPos(data.status);

        if (data.mode) {
          const m = String(data.mode).toUpperCase();
          state.mode = m === "MANUAL" ? "MANUAL" : "OTOMATIS";
        }
      }

      if (typeof data.telegram_aktif === "boolean") {
        state.telegramOn = data.telegram_aktif;
      }
      if (data.wifi_ssid != null) state.wifiSsid = String(data.wifi_ssid);
      if (data.uptime != null) state.uptime = String(data.uptime);
      if (data.offline_terakhir != null)
        state.offlineTerakhir = String(data.offline_terakhir);
      if (data.total_offline != null)
        state.totalOffline = String(data.total_offline);
      if (typeof data.mqtt_aktif === "boolean")
        state.mqttAktif = data.mqtt_aktif;

      if (data.last_seen != null && Number.isFinite(Number(data.last_seen))) {
        state.lastSeenMs = Number(data.last_seen);
        state.lastChange = formatJam(new Date(state.lastSeenMs));
      } else if (
        typeof data.updated_at === "string" &&
        data.updated_at.length >= 16
      ) {
        state.lastChange = data.updated_at.slice(11, 16);
      }

      const onlineFlag =
        typeof data.online === "boolean"
          ? data.online
          : String(data.koneksi || "").toUpperCase() === "ONLINE";
      state.online = cekOnlineDariData(onlineFlag, state.lastSeenMs);

      if (fbStatus !== "disconnected") fbStatus = "connected";
      renderAll();
    },
    (err) => {
      fbStatus = "error";
      addLog(
        `[FIREBASE-ERR] Baca status ditolak: ${err.code || err.message}`,
        "warn",
      );
      renderAll();
    },
  );

  db.ref(`${FIREBASE_ROOT}/riwayat`)
    .orderByKey()
    .limitToLast(200)
    .on(
      "value",
      (snap) => {
        const raw = snap.val();
        cloudRiwayat = raw
          ? Object.values(raw)
              .filter((item) => item && typeof item === "object")
              .map(normalizeRiwayatItem)
          : [];
        rebuildRiwayatList();
        renderAll();
      },
      (err) => {
        fbStatus = "error";
        addLog(
          `[FIREBASE-ERR] Baca riwayat ditolak: ${err.code || err.message}`,
          "warn",
        );
        renderAll();
      },
    );
}

// Cek berkala apakah heartbeat ESP32 sudah berhenti (mati lampu / putus Wi-Fi)
setInterval(() => {
  if (!MODE_DEMO && state.lastSeenMs > 0) {
    const seharusnyaOnline = Date.now() - state.lastSeenMs <= OFFLINE_STALE_MS;
    if (seharusnyaOnline !== state.online) {
      state.online = seharusnyaOnline;
      if (!seharusnyaOnline) {
        addLog("[ESP32] Tidak ada update >45 dtk — status Offline.", "warn");
      }
      renderAll();
    }
  }
}, 10000);

// =====================================================================
// LOGIKA DEMO & RENDER
// =====================================================================
let currentPage = "ringkasan";

function terapkanLogikaOtomatis() {
  if (state.mode !== "OTOMATIS") return;
  state.kanopiPos = state.cuaca === "HUJAN" ? 0 : 1;
}

function catatRiwayatDemo(pemicu, keterangan, pesanTelegram) {
  const now = new Date();
  const pos = POS_MAP[state.kanopiPos];
  const labelPemicu = state.online ? pemicu : `${pemicu} • Sync Offline`;
  const key = formatFirebaseKey(now);
  state.lastChange = formatJam(now);

  const row = {
    waktu: formatTimestamp(now),
    _ms: now.getTime(),
    cuaca: state.cuaca,
    suhu: state.suhu,
    kanopi: pos.label,
    pemicu: labelPemicu,
    ket: keterangan,
  };

  if (USE_FIREBASE && db) {
    if (state.online) {
      simpanStatusFirebase(buildStatusPayload(now));
      simpanRiwayatFirebase(key, row);
      addLog(`[FIREBASE] /${FIREBASE_ROOT}/status & /riwayat/${key} disimpan.`, "ok");
    } else {
      offlineQueue.unshift({ key, data: row });
      rebuildRiwayatList();
      addLog(`[QUEUE-OFFLINE] Antre lokal (akan sync saat Wi-Fi pulih).`, "warn");
    }
  } else {
    defaultDummyRiwayat.unshift(row);
    rebuildRiwayatList();
  }

  if (pesanTelegram && state.telegramOn) {
    showToast(`Telegram: ${pesanTelegram}`);
  }
  renderAll();
}

function buildContractJson() {
  const now = new Date();
  const pos = POS_MAP[state.kanopiPos];
  const key = formatFirebaseKey(now);

  return {
    smartcanopy: {
      status: {
        ...buildStatusPayload(now),
        koneksi: state.online ? "ONLINE" : "OFFLINE",
        offline_terakhir: state.offlineTerakhir,
        total_offline: state.totalOffline,
        telegram_aktif: state.telegramOn,
        last_cmd_id: pendingAckCmdId || 0,
        last_seen: { ".sv": "timestamp" },
      },
      kontrol: {
        mode: state.mode,
        kanopi: pos.label,
        cmd_id: Date.now(),
        sumber: "WEB",
        telegram_aktif: state.telegramOn,
      },
      riwayat: {
        [key]: {
          waktu_ms: { ".sv": "timestamp" },
          cuaca: state.cuaca,
          suhu: state.suhu,
          kanopi: pos.label,
          pemicu: "Manual (Web)",
          ket: "Contoh catatan kejadian.",
        },
      },
    },
  };
}

function getHeroSubtitle() {
  if (currentPage === "riwayat")
    return "Pantau dan unduh catatan cuaca serta aktivitas kanopi.";
  if (currentPage === "keamanan")
    return "Status enkripsi MQTTS / WSS, Firebase RTDB, dan log telemetri.";
  if (currentPage === "pengaturan")
    return "Konfigurasi Telegram, Firebase, dan Terminal Bluetooth.";

  if (!state.online) {
    return "ESP32 offline — periksa daya/Wi-Fi atau gunakan Terminal Bluetooth.";
  }
  if (state.mode === "MANUAL") {
    return `Mode manual aktif — kanopi ${POS_MAP[state.kanopiPos].title}.`;
  }
  return state.cuaca === "HUJAN"
    ? "Hujan terdeteksi — kanopi otomatis tertutup."
    : "Cuaca hari ini cerah — sistem otomatis aktif.";
}

function getFbBadgeLabel() {
  if (fbStatus === "connected") return "Terhubung";
  if (fbStatus === "connecting") return "Menghubungkan...";
  if (fbStatus === "error") return "Akses Ditolak";
  if (fbStatus === "disconnected") return "Terputus";
  return "Mode Lokal";
}

function renderAll() {
  const pos = POS_MAP[state.kanopiPos];
  const isRain = state.cuaca === "HUJAN";
  const isAuto = state.mode === "OTOMATIS";

  document.getElementById("top-suhu").textContent = `${state.suhu}°C`;
  document.getElementById("top-lembap").textContent = `${state.kelembapan}%`;
  document.getElementById("top-weather-icon").textContent = isRain ? "🌧️" : "☀️";
  document.getElementById("sidebar-dot").className =
    `dot ${state.online ? "online" : "offline"}`;

  document.getElementById("hero-title").textContent = PAGE_HEADINGS[currentPage];
  document.getElementById("hero-subtitle").textContent = getHeroSubtitle();

  // Suhu & Preview LCD 16x2 (menyamai format fisik ESP32)
  document.getElementById("nilai-suhu").textContent = state.suhu;
  document.getElementById("nilai-lembap").textContent = `${state.kelembapan}%`;
  document.getElementById("lcd-line-1").textContent =
    `T:${Number(state.suhu).toFixed(1)}C H:${Math.round(state.kelembapan)}%`;
  document.getElementById("lcd-line-2").textContent = !isAuto
    ? state.kanopiPos === 0
      ? "Manual: Tutup"
      : "Manual: Buka"
    : state.kanopiPos === 0
      ? "Hujan -> Tutup"
      : "Cerah -> Buka";

  // Visual Cuaca
  const weatherCard = document.getElementById("weather-card");
  const theme = isRain ? "rainy" : "sunny";
  weatherCard.className = `glass-card weather-visual ${theme}`;
  document.getElementById("weather-badge").textContent = isRain ? "Hujan" : "Cerah";
  document.getElementById("weather-svg-wrap").innerHTML = getWeatherSVG(theme);
  document.getElementById("weather-title").textContent = isRain
    ? "Sedang Hujan"
    : "Cuaca Cerah";
  document.getElementById("weather-desc").textContent = isRain
    ? "Kanopi tertutup melindungi area."
    : state.kanopiPos === 1
      ? "Aman untuk menjemur, kanopi terbuka."
      : "Cuaca cerah, atap diatur manual.";

  // Koneksi
  document.getElementById("conn-card-dot").className =
    `dot ${state.online ? "online" : "offline"}`;
  document.getElementById("conn-status-text").textContent = state.online
    ? "Online"
    : "Offline";
  document.getElementById("conn-jalur").textContent = state.online
    ? state.mqttAktif
      ? "Firebase + MQTTS"
      : "Firebase Live"
    : "Lokal / BT";
  document.getElementById("conn-last-seen").textContent = state.online
    ? `Wi-Fi: ${state.wifiSsid || "-"} • Update: ${state.lastChange}`
    : `Terakhir aktif: ${state.lastChange} (offline)`;

  const offlineInfoEl = document.getElementById("conn-offline-info");
  if (offlineInfoEl) {
    offlineInfoEl.textContent = `Uptime: ${state.uptime} • Off terakhir: ${state.offlineTerakhir}`;
  }

  // Hujan
  const rainBadge = document.getElementById("rain-badge");
  rainBadge.className = `rain-badge-bar ${isRain ? "wet" : "dry"}`;
  rainBadge.textContent = isRain ? "HUJAN" : "KERING";
  document.getElementById("rain-adc").textContent = state.hujanAdc;
  document.getElementById("rain-persen").textContent = `${state.hujanPersen}%`;

  // Kanopi
  document.getElementById("canopy-header").className = `canopy-hero ${pos.cls}`;
  document.getElementById("canopy-status-text").textContent = pos.label;
  document.getElementById("canopy-last-change").textContent =
    `Diubah: ${state.lastChange}`;
  document.getElementById("canopy-sudut").textContent = `${pos.sudut}°`;
  document.getElementById("canopy-servo").textContent = state.online
    ? pendingAckCmdId !== null
      ? "Menunggu ESP32..."
      : "Siaga (360°)"
    : "Lokal";
  document.getElementById("canopy-svg").innerHTML = getCanopySVG(state.kanopiPos);

  // Kontrol Kanan
  document.getElementById("toggle-auto").checked = isAuto;
  const modePill = document.getElementById("mode-pill");
  modePill.textContent = isAuto ? "Otomatis" : "Manual";
  modePill.classList.toggle("manual", !isAuto);
  document.getElementById("mode-hint").textContent = isAuto
    ? "Ikut sensor hujan"
    : "Diatur manual dari dashboard / bot";

  document.getElementById("canopy-slider").value = state.kanopiPos;
  document.getElementById("ctrl-kanopi-sub").textContent =
    `${pos.title} (${pos.sudut}°)`;
  document.querySelectorAll(".pos-btn").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.pos) === state.kanopiPos);
  });

  // Pengaturan & Keamanan
  document.getElementById("setting-telegram").checked = state.telegramOn;
  const settingOffline = document.getElementById("setting-offline");
  if (settingOffline) settingOffline.checked = !state.online;
  const fbBadge = document.getElementById("fb-status-badge");
  if (fbBadge) fbBadge.textContent = getFbBadgeLabel();
  const simOfflineBtn = document.getElementById("btn-sim-offline");
  if (simOfflineBtn) {
    simOfflineBtn.classList.toggle("active", !state.online);
    simOfflineBtn.textContent = state.online
      ? "Uji Putus Wi-Fi (Offline)"
      : "Sambungkan Kembali Wi-Fi";
  }
  document.getElementById("sec-conn-status").textContent =
    `Firebase: ${getFbBadgeLabel()} • ESP32: ${state.online ? "Online" : "Offline"}`;
  document.getElementById("json-contract-preview").textContent = JSON.stringify(
    buildContractJson(),
    null,
    2,
  );

  renderMqttLogs();
  tampilkanRiwayat();
}

// =====================================================================
// RIWAYAT & LOG
// =====================================================================
function getFilteredRiwayat() {
  const dari = document.getElementById("filter-dari").value;
  const sampai = document.getElementById("filter-sampai").value;
  const pemicu = document.getElementById("filter-pemicu").value;

  return riwayatData.filter((row) => {
    const tgl = String(row.waktu || "").slice(0, 10);
    if (dari && tgl < dari) return false;
    if (sampai && tgl > sampai) return false;
    if (pemicu === "Hujan" && row.cuaca !== "HUJAN") return false;
    if (pemicu === "Cerah" && row.cuaca !== "CERAH") return false;
    if (pemicu === "Otomatis" && !String(row.pemicu || "").includes("Otomatis"))
      return false;
    if (pemicu === "Manual" && !String(row.pemicu || "").includes("Manual"))
      return false;
    if (pemicu === "Offline" && !String(row.pemicu || "").includes("Offline"))
      return false;
    return true;
  });
}

function makeTagCell(text, cls) {
  const td = document.createElement("td");
  const span = document.createElement("span");
  span.className = `tag ${cls}`;
  span.textContent = text;
  td.appendChild(span);
  return td;
}

function tampilkanRiwayat() {
  const tbody = document.getElementById("riwayat-tbody");
  const rows = getFilteredRiwayat();
  document.getElementById("riwayat-count").textContent = rows.length;
  tbody.innerHTML = "";

  if (rows.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 6;
    td.style.textAlign = "center";
    td.style.color = "#64748b";
    td.style.padding = "22px";
    td.textContent =
      cloudRiwayat === null && USE_FIREBASE
        ? "Memuat riwayat dari Firebase..."
        : "Tidak ada riwayat pada filter ini.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  rows.forEach((item) => {
    const tr = document.createElement("tr");
    const tdWaktu = document.createElement("td");
    tdWaktu.textContent = item.waktu;
    tr.appendChild(tdWaktu);

    tr.appendChild(
      makeTagCell(item.cuaca, item.cuaca === "HUJAN" ? "tag-wet" : "tag-dry"),
    );

    const tdSuhu = document.createElement("td");
    tdSuhu.textContent = item.suhu === "-" ? "-" : `${item.suhu}°C`;
    tr.appendChild(tdSuhu);

    const tdKanopi = document.createElement("td");
    tdKanopi.textContent = item.kanopi;
    tr.appendChild(tdKanopi);

    let pemicuCls = "tag-auto";
    const pStr = String(item.pemicu || "");
    if (pStr.includes("Offline")) pemicuCls = "tag-offline";
    else if (pStr.includes("Manual")) pemicuCls = "tag-manual";
    tr.appendChild(makeTagCell(pStr, pemicuCls));

    const tdKet = document.createElement("td");
    tdKet.textContent = item.ket;
    tr.appendChild(tdKet);

    tbody.appendChild(tr);
  });
}

function renderMqttLogs() {
  const list = document.getElementById("mqtt-log-list");
  list.innerHTML = "";
  mqttLogs.forEach((entry) => {
    const li = document.createElement("li");
    li.className = entry.cls;
    li.textContent = entry.text;
    list.appendChild(li);
  });
}

function exportCsv() {
  const rows = getFilteredRiwayat();
  if (rows.length === 0) {
    showToast("Tidak ada data untuk diunduh.");
    return;
  }
  const header = [
    "Tanggal & Jam",
    "Cuaca",
    "Suhu (°C)",
    "Kanopi",
    "Pemicu",
    "Keterangan",
  ];
  const escape = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const csvLines = [
    header.map(escape).join(","),
    ...rows.map((r) =>
      [r.waktu, r.cuaca, r.suhu, r.kanopi, r.pemicu, r.ket].map(escape).join(","),
    ),
  ];
  const blob = new Blob([csvLines.join("\n")], {
    type: "text/csv;charset=utf-8;",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `riwayat-smart-canopy-${formatTimestamp(new Date()).slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast("File CSV berhasil diunduh.");
}

// =====================================================================
// NAVIGASI & EVENT
// =====================================================================
function pindahHalaman(pageName) {
  currentPage = pageName;
  document.querySelectorAll(".page").forEach((p) => p.classList.remove("active"));
  document.getElementById(`page-${pageName}`).classList.add("active");
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.page === pageName);
  });
  document
    .getElementById("app-shell")
    .classList.toggle("wide-view", pageName !== "ringkasan");
  document.getElementById("hero-title").textContent = PAGE_HEADINGS[pageName];
  document.getElementById("hero-subtitle").textContent = getHeroSubtitle();
}

document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => pindahHalaman(btn.dataset.page));
});

document.getElementById("toggle-auto").addEventListener("change", (e) => {
  state.mode = e.target.checked ? "OTOMATIS" : "MANUAL";
  if (MODE_DEMO) {
    if (state.mode === "OTOMATIS") terapkanLogikaOtomatis();
    catatRiwayatDemo(
      "Manual (Web)",
      `Mode diubah ke ${state.mode}.`,
      `Mode diubah ke ${state.mode}.`,
    );
    return;
  }

  if (state.mode === "OTOMATIS") {
    kirimKontrolFirebase(
      { mode: "OTOMATIS" },
      true,
      "Mode diubah ke OTOMATIS",
    );
  } else {
    const pos = POS_MAP[state.kanopiPos];
    kirimKontrolFirebase(
      { mode: "MANUAL", kanopi: pos.label },
      true,
      "Mode diubah ke MANUAL",
    );
  }
  renderAll();
});

function setManualCanopy(posIndex) {
  if (state.mode === "MANUAL" && state.kanopiPos === posIndex) return;
  state.mode = "MANUAL";
  state.kanopiPos = posIndex;
  const pos = POS_MAP[posIndex];

  if (MODE_DEMO) {
    catatRiwayatDemo(
      "Manual (Web)",
      `Kanopi diatur manual ke ${pos.title}.`,
      `Kanopi ${pos.title} (manual).`,
    );
    return;
  }

  kirimKontrolFirebase(
    { mode: "MANUAL", kanopi: pos.label },
    true,
    `Perintah ${pos.title} dikirim`,
  );
  renderAll();
}

document.getElementById("canopy-slider").addEventListener("input", (e) => {
  setManualCanopy(Number(e.target.value));
});

document.querySelectorAll(".pos-btn").forEach((btn) => {
  btn.addEventListener("click", () => setManualCanopy(Number(btn.dataset.pos)));
});

const btnSuhuMinus = document.getElementById("btn-suhu-minus");
if (btnSuhuMinus) {
  btnSuhuMinus.addEventListener("click", () => {
    state.suhu = Math.max(15, state.suhu - 1);
    if (MODE_DEMO && state.online) {
      simpanStatusFirebase({
        suhu: state.suhu,
        updated_at: formatTimestamp(new Date()),
      });
    }
    renderAll();
  });
}

const btnSuhuPlus = document.getElementById("btn-suhu-plus");
if (btnSuhuPlus) {
  btnSuhuPlus.addEventListener("click", () => {
    state.suhu = Math.min(45, state.suhu + 1);
    if (MODE_DEMO && state.online) {
      simpanStatusFirebase({
        suhu: state.suhu,
        updated_at: formatTimestamp(new Date()),
      });
    }
    renderAll();
  });
}

const SIM_PRESETS = {
  cerah: {
    cuaca: "CERAH",
    hujanAdc: 4095,
    hujanPersen: 0,
    suhu: 30,
    kelembapan: 65,
    ket: "Simulasi cuaca cerah.",
    tg: "Cuaca cerah. Kanopi terbuka.",
  },
  hujan: {
    cuaca: "HUJAN",
    hujanAdc: 1400,
    hujanPersen: 78,
    suhu: 25,
    kelembapan: 88,
    ket: "Simulasi hujan turun.",
    tg: "Peringatan Hujan! Kanopi otomatis DITUTUP.",
  },
};

document.querySelectorAll(".sim-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const preset = SIM_PRESETS[btn.dataset.sim];
    if (!preset) return;
    document
      .querySelectorAll(".sim-btn")
      .forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");

    state.cuaca = preset.cuaca;
    state.hujanAdc = preset.hujanAdc;
    state.hujanPersen = preset.hujanPersen;
    state.suhu = preset.suhu;
    state.kelembapan = preset.kelembapan;
    terapkanLogikaOtomatis();
    catatRiwayatDemo(
      state.mode === "OTOMATIS" ? "Otomatis (Sensor)" : "Simulasi",
      preset.ket,
      preset.tg,
    );
  });
});

function toggleOfflineSim() {
  state.online = !state.online;
  if (MODE_DEMO) {
    simpanStatusFirebase({
      online: state.online,
      updated_at: formatTimestamp(new Date()),
    });
  }
  if (state.online && offlineQueue.length > 0 && fbStatus === "connected") {
    syncOfflineQueue();
  }
  renderAll();
}

const btnSimOffline = document.getElementById("btn-sim-offline");
if (btnSimOffline) btnSimOffline.addEventListener("click", toggleOfflineSim);
const settingOffline = document.getElementById("setting-offline");
if (settingOffline) settingOffline.addEventListener("change", toggleOfflineSim);

document.getElementById("setting-telegram").addEventListener("change", (e) => {
  state.telegramOn = e.target.checked;
  if (!MODE_DEMO) {
    kirimKontrolFirebase({ telegram_aktif: state.telegramOn }, false);
  }
  addLog(
    `[TELEGRAM] Notifikasi otomatis ${state.telegramOn ? "diaktifkan" : "dinonaktifkan"}.`,
    "tg",
  );
  renderAll();
  showToast(
    state.telegramOn
      ? "Notifikasi Telegram aktif (sinkron ke ESP32)."
      : "Notifikasi Telegram dimatikan (sinkron ke ESP32).",
  );
});

function bukaPanduanBluetooth() {
  pindahHalaman("pengaturan");
  const guide = document.getElementById("bt-guide-accordion");
  if (guide) {
    guide.open = true;
    guide.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  showToast("Panduan perintah Terminal Bluetooth dibuka.");
}

function salinPerintahBt() {
  const bleText = document.getElementById("ble-status-text");
  const selesai = () => {
    if (bleText)
      bleText.textContent =
        "Daftar perintah tersalin. Tempel di Serial Bluetooth Terminal (Android).";
    showToast("Daftar perintah Terminal Bluetooth disalin.");
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard
      .writeText(BT_COMMANDS_TEXT)
      .then(selesai)
      .catch(() => showToast("Gagal menyalin otomatis."));
  } else {
    showToast("Buka tabel perintah di bawah untuk menyalin manual.");
  }
}

document
  .getElementById("btn-ble-quick")
  .addEventListener("click", bukaPanduanBluetooth);
document
  .getElementById("btn-connect-ble")
  .addEventListener("click", salinPerintahBt);

function fmtDateInput(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function setActiveRangeBtn(range) {
  document.querySelectorAll(".range-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.range === range);
  });
}
function applyQuickRange(range) {
  const now = new Date();
  let awal = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let akhir = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (range === "kemarin") {
    awal.setDate(awal.getDate() - 1);
    akhir.setDate(akhir.getDate() - 1);
  } else if (range === "7-hari") {
    awal.setDate(awal.getDate() - 6);
  } else if (range === "bulan-ini") {
    awal = new Date(now.getFullYear(), now.getMonth(), 1);
    akhir = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  } else if (range === "bulan-lalu") {
    awal = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    akhir = new Date(now.getFullYear(), now.getMonth(), 0);
  }
  document.getElementById("filter-dari").value = fmtDateInput(awal);
  document.getElementById("filter-sampai").value = fmtDateInput(akhir);
  setActiveRangeBtn(range);
  tampilkanRiwayat();
}

["filter-dari", "filter-sampai"].forEach((id) => {
  document.getElementById(id).addEventListener("change", () => {
    setActiveRangeBtn("");
    tampilkanRiwayat();
  });
});
document
  .getElementById("filter-pemicu")
  .addEventListener("change", tampilkanRiwayat);
document.querySelectorAll(".range-btn").forEach((btn) => {
  btn.addEventListener("click", () => applyQuickRange(btn.dataset.range));
});
document.getElementById("btn-filter-reset").addEventListener("click", () => {
  document.getElementById("filter-dari").value = "";
  document.getElementById("filter-sampai").value = "";
  document.getElementById("filter-pemicu").value = "SEMUA";
  setActiveRangeBtn("");
  tampilkanRiwayat();
});
document.getElementById("btn-export-csv").addEventListener("click", exportCsv);
document.getElementById("btn-clear-log").addEventListener("click", () => {
  mqttLogs.length = 0;
  addLog("[INFO] Log dibersihkan.", "ok");
  renderMqttLogs();
});

function updateClock() {
  document.getElementById("top-jam").textContent = formatJam(new Date());
}
updateClock();
setInterval(updateClock, 30000);

applyDemoMode();
renderAll();
initFirebase();