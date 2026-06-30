"use strict";
const express  = require("express");
const http     = require("http");
const WebSocket = require("ws");
const fs       = require("fs");
const path     = require("path");
const { TelegramClient } = require("telegram");
const { StringSession }  = require("telegram/sessions");
const fetch    = require("node-fetch");

const API_ID   = 2040;
const API_HASH = "b18441a1ff607e10a989891a5462e627";
const PORT     = process.env.PORT || 3000;
const DB_FILE  = path.join(__dirname, "data.json");

// ── data.json yönetimi ───────────────────────────────────────────────────────
const EMPTY_DB = {
  accounts: [],
  messages: [],
  targets:  [],
  settings: { speed: "3", typing: "1", render_url: "" }
};

function load() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); }
  catch { return JSON.parse(JSON.stringify(EMPTY_DB)); }
}
function save(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

// İlk yüklemede eksik alanları tamamla
{
  const db = load();
  let changed = false;
  for (const k of Object.keys(EMPTY_DB)) {
    if (db[k] === undefined) { db[k] = EMPTY_DB[k]; changed = true; }
  }
  if (changed) save(db);
}

let _nextId = (() => {
  const db = load();
  const ids = [
    ...db.accounts.map(x => x.id || 0),
    ...db.messages.map(x => x.id || 0),
    ...db.targets.map(x => x.id || 0)
  ];
  return ids.length ? Math.max(...ids) + 1 : 1;
})();
function uid() { return _nextId++; }
function now() { return new Date().toISOString().replace("T"," ").slice(0,19); }

// ── Express + WS ─────────────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);
const wss    = new WebSocket.Server({ server });
app.use(express.json());

function broadcast(type, data) {
  const m = JSON.stringify({ type, data });
  wss.clients.forEach(c => c.readyState === WebSocket.OPEN && c.send(m));
}
function log(msg, level = "info") {
  const time = new Date().toLocaleTimeString("tr-TR");
  console.log(`[${time}] ${msg}`);
  broadcast("log", { msg, level, time });
}

// ── Telegram clients ──────────────────────────────────────────────────────────
const clients = {};   // phone -> TelegramClient
const pending = {};   // phone -> TelegramClient (kod bekleniyor)

// Boot: kayıtlı oturumları geri yükle
(async () => {
  const db = load();
  for (const acc of db.accounts) {
    if (!acc.session) continue;
    try {
      const client = new TelegramClient(
        new StringSession(acc.session), API_ID, API_HASH,
        { connectionRetries: 5 }
      );
      await client.connect();
      if (await client.isUserAuthorized()) {
        clients[acc.phone] = client;
        const db2 = load();
        const a = db2.accounts.find(x => x.phone === acc.phone);
        if (a) { a.connected = true; save(db2); }
        console.log(`[BOOT] ${acc.phone} restore edildi`);
      }
    } catch (e) {
      console.error(`[BOOT] ${acc.phone}:`, e.message);
    }
  }
})();

// ── Keep-Alive (Sadece Render URL) ──────────────────────────────────────────
setInterval(async () => {
  const { settings } = load();
  // Eğer render_url boşsa, otomatik olarak Render URL'yi al
  let renderUrl = settings.render_url;
  if (!renderUrl) {
    // Render'dan gelen host'u kullan
    const host = process.env.RENDER_EXTERNAL_HOSTNAME || process.env.RENDER_INTERNAL_HOSTNAME;
    if (host) {
      renderUrl = `https://${host}`;
      // URL'yi kaydet
      const db = load();
      db.settings.render_url = renderUrl;
      save(db);
      log(`🔗 Render URL otomatik algılandı: ${renderUrl}`, "info");
    }
  }
  
  if (renderUrl) {
    try {
      await fetch(`${renderUrl}/api/ping`, { timeout: 8000 });
      console.log(`[KEEP-ALIVE] ${renderUrl} pinglendi`);
    } catch (e) {
      console.log(`[KEEP-ALIVE] Ping başarısız: ${e.message}`);
    }
  }
}, 10000);

// ── API ───────────────────────────────────────────────────────────────────────
app.get("/api/ping", (_, res) => res.json({ ok: true, ts: Date.now() }));

// Settings
app.get("/api/settings", (_, res) => res.json(load().settings));
app.post("/api/settings", (req, res) => {
  const db = load();
  db.settings = { ...db.settings, ...req.body };
  save(db);
  res.json({ ok: true });
});

// Accounts
app.get("/api/accounts", (_, res) => {
  const db = load();
  res.json(db.accounts.map(({ id, phone, connected, created_at }) =>
    ({ id, phone, connected, created_at })));
});

app.post("/api/accounts/add", async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: "Telefon gerekli" });
  const db = load();
  const existing = db.accounts.find(a => a.phone === phone);
  const client = new TelegramClient(
    new StringSession(existing?.session || ""), API_ID, API_HASH,
    { connectionRetries: 5 }
  );
  try {
    await client.connect();
    await client.sendCode({ apiId: API_ID, apiHash: API_HASH }, phone);
    pending[phone] = client;
    if (!existing) {
      db.accounts.push({ id: uid(), phone, session: "", connected: false, created_at: now() });
      save(db);
    }
    log(`📱 ${phone} için kod gönderildi`, "success");
    res.json({ ok: true, step: "code" });
  } catch (e) {
    log(`❌ Kod gönderme hatası: ${e.message}`, "error");
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/accounts/verify", async (req, res) => {
  const { phone, code, password } = req.body;
  if (!phone || !code) return res.status(400).json({ error: "Eksik alan" });
  const client = pending[phone];
  if (!client) return res.status(400).json({ error: "Önce kod isteyin" });
  try {
    await client.signIn({ apiId: API_ID, apiHash: API_HASH }, {
      phoneNumber: phone,
      phoneCode: async () => code,
      password: password ? async () => password : undefined,
      onError: err => { throw err; }
    });
    const sess = client.session.save();
    const db = load();
    const a = db.accounts.find(x => x.phone === phone);
    if (a) { a.session = sess; a.connected = true; }
    save(db);
    clients[phone] = client;
    delete pending[phone];
    log(`✅ ${phone} giriş yaptı`, "success");
    res.json({ ok: true });
  } catch (e) {
    if (e.errorMessage === "SESSION_PASSWORD_NEEDED")
      return res.json({ ok: false, step: "password" });
    log(`❌ Doğrulama hatası: ${e.message}`, "error");
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/accounts/:id", (req, res) => {
  const db = load();
  const id = parseInt(req.params.id);
  const acc = db.accounts.find(a => a.id === id);
  if (acc) {
    if (clients[acc.phone]) { clients[acc.phone].disconnect().catch(()=>{}); delete clients[acc.phone]; }
    acc.session = ""; acc.connected = false;
    db.accounts = db.accounts.filter(a => a.id !== id);
    save(db);
  }
  res.json({ ok: true });
});

// Messages
app.get("/api/messages", (_, res) => res.json(load().messages));

app.post("/api/messages", (req, res) => {
  const { text } = req.body;
  if (!text) return res.status(400).json({ error: "Boş mesaj olmaz" });
  const db = load();
  const entry = { id: uid(), text, created_at: now() };
  db.messages.push(entry);
  save(db);
  res.json({ ...entry, ok: true });
});

app.put("/api/messages/:id", (req, res) => {
  const db = load();
  const id = parseInt(req.params.id);
  const m = db.messages.find(x => x.id === id);
  if (m) { m.text = req.body.text; save(db); }
  res.json({ ok: true });
});

app.delete("/api/messages/:id", (req, res) => {
  const db = load();
  db.messages = db.messages.filter(x => x.id !== parseInt(req.params.id));
  save(db);
  res.json({ ok: true });
});

// Targets
app.get("/api/targets", (_, res) => res.json(load().targets));

app.post("/api/targets", (req, res) => {
  const { username } = req.body;
  if (!username) return res.status(400).json({ error: "Hedef boş olamaz" });
  const db = load();
  if (db.targets.find(t => t.username === username.trim()))
    return res.status(400).json({ error: "Bu hedef zaten var" });
  const entry = { id: uid(), username: username.trim(), created_at: now() };
  db.targets.push(entry);
  save(db);
  res.json({ ...entry, ok: true });
});

app.delete("/api/targets/:id", (req, res) => {
  const db = load();
  db.targets = db.targets.filter(x => x.id !== parseInt(req.params.id));
  save(db);
  res.json({ ok: true });
});

// ── Send engine ───────────────────────────────────────────────────────────────
let sending = false;
app.get("/api/send/status", (_, res) => res.json({ sending }));

app.post("/api/send/start", async (req, res) => {
  if (sending) return res.json({ ok: false, error: "Zaten çalışıyor" });
  const connList = Object.entries(clients);
  if (!connList.length) return res.status(400).json({ error: "Bağlı hesap yok" });
  const db = load();
  if (!db.messages.length) return res.status(400).json({ error: "Mesaj tablosu boş" });
  if (!db.targets.length)  return res.status(400).json({ error: "Hedef listesi boş" });
  sending = true;
  broadcast("status", { sending: true });
  res.json({ ok: true });

  const speed   = Math.max(0.1, parseFloat(db.settings.speed) || 3);
  const typingOn = db.settings.typing === "1";
  const delay   = Math.round((60 / speed) * 1000);
  let mi = 0, ci = 0;

  while (sending) {
    const { messages, targets } = load();
    if (!messages.length || !targets.length) { sending = false; break; }
    const msg = messages[mi % messages.length];
    const tgt = targets[mi % targets.length];
    const [phone, client] = connList[ci % connList.length];
    try {
      if (typingOn) {
        const { Api } = require("telegram/tl");
        await client.invoke(new Api.messages.SetTyping({
          peer: tgt.username,
          action: new Api.SendMessageTypingAction()
        }));
        await sleep(Math.min(delay * 0.4, 3000));
      }
      await client.sendMessage(tgt.username, { message: msg.text });
      log(`✅ [${phone}] → ${tgt.username}: ${msg.text.slice(0,50)}`, "success");
    } catch (e) {
      log(`❌ [${phone}] → ${tgt.username}: ${e.message}`, "error");
    }
    mi++; ci++;
    await sleep(delay);
  }
  broadcast("status", { sending: false });
});

app.post("/api/send/stop", (_, res) => {
  sending = false;
  log("⏹ Gönderim durduruldu", "warn");
  res.json({ ok: true });
});

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── HTML ──────────────────────────────────────────────────────────────────────
app.get("/", (_, res) => res.send(HTML));

server.listen(PORT, () => console.log(`🚀 http://localhost:${PORT}`));

// ════════════════════════════════════════════════════════════════════════════════
const HTML = `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>TG Spammer</title>
<style>
:root{--bg:#0d0f14;--surface:#161b22;--border:#30363d;--accent:#7c6dfa;--accent2:#a78bfa;--green:#3fb950;--red:#f85149;--yellow:#d29922;--text:#e6edf3;--muted:#8b949e;font-family:'Segoe UI',system-ui,sans-serif}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);min-height:100vh;display:flex;flex-direction:column}
header{background:var(--surface);border-bottom:1px solid var(--border);padding:14px 24px;display:flex;align-items:center;gap:12px}
header h1{font-size:1.2rem;font-weight:700;background:linear-gradient(90deg,var(--accent),var(--accent2));-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.badge{font-size:.7rem;padding:2px 8px;border-radius:20px;font-weight:600}
.badge.on{background:#1a3a1a;color:var(--green);border:1px solid var(--green)}
.badge.off{background:#2a1a1a;color:var(--muted);border:1px solid var(--border)}
.ping-dot{width:8px;height:8px;border-radius:50%;background:var(--green);margin-left:auto;box-shadow:0 0 6px var(--green);animation:pulse 2s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
.layout{display:grid;grid-template-columns:1fr 340px;gap:0;flex:1;overflow:hidden;height:calc(100vh - 53px)}
.main{overflow-y:auto;padding:20px}
.sidebar{background:var(--surface);border-left:1px solid var(--border);display:flex;flex-direction:column;overflow:hidden}
nav{display:flex;gap:4px;margin-bottom:20px;background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:4px}
nav button{flex:1;padding:8px;background:none;border:none;color:var(--muted);border-radius:7px;cursor:pointer;font-size:.85rem;transition:.2s}
nav button.active{background:var(--accent);color:#fff;font-weight:600}
.tab{display:none}.tab.active{display:block}
.card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:16px;margin-bottom:16px}
.card h3{font-size:.9rem;font-weight:600;color:var(--muted);margin-bottom:12px;text-transform:uppercase;letter-spacing:.05em}
label{font-size:.82rem;color:var(--muted);display:block;margin-bottom:4px}
input,textarea{width:100%;background:#0d1117;border:1px solid var(--border);color:var(--text);border-radius:8px;padding:9px 12px;font-size:.9rem;outline:none;transition:border .2s;resize:vertical}
input:focus,textarea:focus{border-color:var(--accent)}
.row{display:flex;gap:8px;margin-bottom:10px;align-items:flex-end}
.row input,.row textarea{margin-bottom:0}
button.btn{display:inline-flex;align-items:center;gap:6px;padding:8px 16px;border:none;border-radius:8px;cursor:pointer;font-size:.85rem;font-weight:600;transition:.18s;white-space:nowrap}
.btn-primary{background:var(--accent);color:#fff}.btn-primary:hover{background:var(--accent2)}
.btn-danger{background:#2a1a1a;color:var(--red);border:1px solid var(--red)}.btn-danger:hover{background:var(--red);color:#fff}
.btn-success{background:#1a3a1a;color:var(--green);border:1px solid var(--green)}.btn-success:hover{background:var(--green);color:#111}
.btn-warn{background:#2a2000;color:var(--yellow);border:1px solid var(--yellow)}.btn-warn:hover{background:var(--yellow);color:#111}
.btn-sm{padding:5px 10px;font-size:.78rem}
table{width:100%;border-collapse:collapse;font-size:.85rem}
table th{text-align:left;color:var(--muted);font-weight:600;padding:8px 10px;border-bottom:1px solid var(--border);font-size:.78rem;text-transform:uppercase}
table td{padding:9px 10px;border-bottom:1px solid #1c2128;vertical-align:middle}
table tr:last-child td{border-bottom:none}
table tr:hover td{background:#1c2128}
.msg-text{max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
.chip{display:inline-block;padding:2px 8px;border-radius:20px;font-size:.75rem;font-weight:600}
.chip.ok{background:#1a3a1a;color:var(--green)}.chip.no{background:#2a1a1a;color:var(--muted)}
.log-box{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:4px}
.log-header{padding:12px 16px;border-bottom:1px solid var(--border);font-size:.85rem;font-weight:700;color:var(--muted);display:flex;justify-content:space-between;align-items:center}
.log-entry{font-size:.78rem;padding:5px 8px;border-radius:6px;line-height:1.4;word-break:break-all}
.log-entry.info{background:#161b22;color:var(--text)}.log-entry.success{background:#1a3a1a;color:var(--green)}
.log-entry.error{background:#2a1a1a;color:var(--red)}.log-entry.warn{background:#2a2000;color:var(--yellow)}
.log-time{color:var(--muted);margin-right:6px;font-size:.72rem}
.send-bar{padding:16px;border-top:1px solid var(--border);display:flex;gap:8px}
.speed-row{display:flex;align-items:center;gap:10px;margin-top:8px}
.speed-row input[type=range]{flex:1;accent-color:var(--accent)}
.speed-val{min-width:80px;text-align:center;background:#0d1117;border:1px solid var(--border);border-radius:6px;padding:4px 8px;font-size:.85rem;color:var(--accent);font-weight:700}
.toggle-row{display:flex;align-items:center;gap:10px;margin-top:8px}
.toggle{width:40px;height:22px;background:var(--border);border-radius:20px;cursor:pointer;position:relative;transition:.2s;flex-shrink:0}
.toggle.on{background:var(--accent)}.toggle::after{content:'';position:absolute;left:3px;top:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:.2s}
.toggle.on::after{left:21px}
.render-hint{font-size:.75rem;color:var(--muted);margin-top:6px}
.empty{text-align:center;color:var(--muted);padding:30px;font-size:.85rem}
@media(max-width:768px){.layout{grid-template-columns:1fr;height:auto}.sidebar{height:280px}}
</style>
</head>
<body>
<header>
  <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
    <circle cx="12" cy="12" r="12" fill="#7c6dfa" opacity=".15"/>
    <path d="M21 5L2 12.5l7 1M21 5l-5.5 15L9 13.5M21 5L9 13.5" stroke="#7c6dfa" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>
  <h1>TG Spammer</h1>
  <span id="sendBadge" class="badge off">DURAKLATILDI</span>
  <div class="ping-dot" title="Keep-alive aktif"></div>
</header>

<div class="layout">
  <div class="main">
    <nav>
      <button class="active" onclick="tab('accounts',this)">👤 Hesaplar</button>
      <button onclick="tab('messages',this)">💬 Mesajlar</button>
      <button onclick="tab('targets',this)">🎯 Hedefler</button>
      <button onclick="tab('settings',this)">⚙️ Ayarlar</button>
    </nav>

    <!-- ACCOUNTS -->
    <div id="tab-accounts" class="tab active">
      <div class="card">
        <h3>Hesap Ekle</h3>
        <div id="addForm">
          <div class="row">
            <div style="flex:1"><label>Telefon numarası (+905xxxxxxxxx)</label><input id="aPhone" placeholder="+905551234567"/></div>
            <button class="btn btn-primary" onclick="sendCode()">Kod Gönder</button>
          </div>
        </div>
        <div id="codeForm" style="display:none">
          <p style="font-size:.82rem;color:var(--muted);margin-bottom:10px">Telegram'dan gelen kodu girin</p>
          <div class="row">
            <div style="flex:1"><input id="aCode" placeholder="12345" maxlength="6"/></div>
            <button class="btn btn-success" onclick="verifyCode()">Doğrula</button>
          </div>
        </div>
        <div id="passForm" style="display:none">
          <p style="font-size:.82rem;color:var(--muted);margin-bottom:10px">2 adımlı doğrulama şifresini girin</p>
          <div class="row">
            <div style="flex:1"><input id="aPass" type="password" placeholder="Şifre"/></div>
            <button class="btn btn-success" onclick="verify2FA()">Giriş Yap</button>
          </div>
        </div>
      </div>
      <div class="card">
        <h3>Kayıtlı Hesaplar</h3>
        <table>
          <thead><tr><th>#</th><th>Telefon</th><th>Durum</th><th>Eklenme</th><th></th></tr></thead>
          <tbody id="accTable"><tr><td colspan="5" class="empty">Henüz hesap yok</td></tr></tbody>
        </table>
      </div>
    </div>

    <!-- MESSAGES -->
    <div id="tab-messages" class="tab">
      <div class="card">
        <h3>Mesaj Ekle</h3>
        <div class="row">
          <textarea id="msgText" rows="3" placeholder="Gönderilecek mesajı yaz..."></textarea>
          <button class="btn btn-primary" style="align-self:flex-end" onclick="addMsg()">Ekle</button>
        </div>
      </div>
      <div class="card">
        <h3>Mesaj Tablosu <span id="msgCount" style="color:var(--accent);font-weight:400"></span></h3>
        <table>
          <thead><tr><th>#</th><th>Mesaj</th><th>Tarih</th><th></th></tr></thead>
          <tbody id="msgTable"><tr><td colspan="4" class="empty">Mesaj yok</td></tr></tbody>
        </table>
      </div>
    </div>

    <!-- TARGETS -->
    <div id="tab-targets" class="tab">
      <div class="card">
        <h3>Hedef Ekle</h3>
        <div class="row">
          <input id="tgtUser" placeholder="@kullaniciadi veya +905xxxxxxxxx"/>
          <button class="btn btn-primary" onclick="addTarget()">Ekle</button>
        </div>
      </div>
      <div class="card">
        <h3>Hedef Listesi <span id="tgtCount" style="color:var(--accent);font-weight:400"></span></h3>
        <table>
          <thead><tr><th>#</th><th>Kullanıcı</th><th>Tarih</th><th></th></tr></thead>
          <tbody id="tgtTable"><tr><td colspan="4" class="empty">Hedef yok</td></tr></tbody>
        </table>
      </div>
    </div>

    <!-- SETTINGS -->
    <div id="tab-settings" class="tab">
      <div class="card">
        <h3>Gönderim Hızı</h3>
        <label>Dakikada <span id="speedLabel" style="color:var(--accent);font-weight:700">3</span> mesaj</label>
        <div class="speed-row">
          <input type="range" id="speedRange" min="1" max="60" step="1" value="3" oninput="updateSpeed(this.value)"/>
          <div class="speed-val" id="speedDisp">3 / dk</div>
        </div>
        <p style="font-size:.75rem;color:var(--muted);margin-top:8px">Çok hızlı gönderim hesap yasağına yol açabilir</p>
      </div>
      <div class="card">
        <h3>Yazıyor... Efekti</h3>
        <div class="toggle-row">
          <div class="toggle on" id="typingToggle" onclick="toggleTyping()"></div>
          <span id="typingLabel" style="font-size:.85rem">Aktif — mesaj öncesi "yazıyor..." gösterilir</span>
        </div>
      </div>
      <div class="card">
        <h3>Keep-Alive Bilgisi</h3>
        <p style="font-size:.85rem;color:var(--muted)">
          🔄 Sunucu otomatik olarak Render URL'yi pingliyor.<br>
          <span id="renderUrlDisplay" style="color:var(--accent);font-size:.8rem;word-break:break-all"></span>
        </p>
        <p class="render-hint">Her 10 saniyede bir ping gönderilir — uyku moduna geçmez</p>
      </div>
    </div>
  </div>

  <!-- SIDEBAR -->
  <div class="sidebar">
    <div class="log-header">
      📋 Canlı Log
      <button class="btn btn-sm" style="background:#1c2128;color:var(--muted);border:none" onclick="clearLog()">Temizle</button>
    </div>
    <div class="log-box" id="logBox"></div>
    <div class="send-bar">
      <button id="btnStart" class="btn btn-success" style="flex:1" onclick="startSend()">▶ Gönderimi Başlat</button>
      <button id="btnStop"  class="btn btn-warn"    style="flex:1;display:none" onclick="stopSend()">⏹ Durdur</button>
    </div>
  </div>
</div>

<script>
const $ = id => document.getElementById(id);
let ws, activePhone = null;

function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(proto + '://' + location.host);
  ws.onmessage = e => {
    const { type, data } = JSON.parse(e.data);
    if (type === 'log')    addLog(data);
    if (type === 'status') { setSending(data.sending); loadAccounts(); }
  };
  ws.onclose = () => setTimeout(connectWS, 2000);
}
connectWS();

function addLog({ msg, level, time }) {
  const el = document.createElement('div');
  el.className = 'log-entry ' + (level||'info');
  el.innerHTML = '<span class="log-time">' + time + '</span>' + msg;
  const b = $('logBox');
  b.appendChild(el);
  b.scrollTop = b.scrollHeight;
}
function clearLog() { $('logBox').innerHTML = ''; }

function tab(name, btn) {
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('nav button').forEach(b => b.classList.remove('active'));
  $('tab-' + name).classList.add('active');
  btn.classList.add('active');
  ({ accounts: loadAccounts, messages: loadMessages, targets: loadTargets, settings: loadSettings })[name]?.();
}

/* ── Accounts ── */
async function loadAccounts() {
  const data = await api('/api/accounts');
  const tb = $('accTable');
  if (!data.length) { tb.innerHTML = '<tr><td colspan="5" class="empty">Henüz hesap yok</td></tr>'; return; }
  tb.innerHTML = data.map((a,i) => \`
    <tr>
      <td style="color:var(--muted)">\${i+1}</td>
      <td style="font-family:monospace;font-size:.82rem">\${a.phone}</td>
      <td><span class="chip \${a.connected?'ok':'no'}">\${a.connected?'● Bağlı':'○ Değil'}</span></td>
      <td style="color:var(--muted);font-size:.75rem">\${(a.created_at||'').slice(0,10)}</td>
      <td><button class="btn btn-danger btn-sm" onclick="delAccount(\${a.id})">Sil</button></td>
    </tr>\`).join('');
}

async function sendCode() {
  const phone = $('aPhone').value.trim();
  if (!phone) return alert('Telefon numarası girin');
  activePhone = phone;
  const r = await api('/api/accounts/add','POST',{phone});
  if (r.error) return alert(r.error);
  $('addForm').style.display='none';
  $('codeForm').style.display='';
  $('aCode').focus();
}
async function verifyCode() {
  const code = $('aCode').value.trim();
  if (!code) return alert('Kodu girin');
  const r = await api('/api/accounts/verify','POST',{phone:activePhone,code});
  if (r.error) return alert(r.error);
  if (r.step==='password') {
    $('codeForm').style.display='none';
    $('passForm').style.display='';
    $('aPass').focus();
    return;
  }
  resetForm(); loadAccounts();
}
async function verify2FA() {
  const r = await api('/api/accounts/verify','POST',{phone:activePhone,code:$('aCode').value.trim(),password:$('aPass').value});
  if (r.error) return alert(r.error);
  resetForm(); loadAccounts();
}
function resetForm() {
  activePhone=null;
  ['aPhone','aCode','aPass'].forEach(id => $(id).value='');
  $('addForm').style.display='';
  $('codeForm').style.display='none';
  $('passForm').style.display='none';
}
async function delAccount(id) {
  if (!confirm('Bu hesabı silmek istediğine emin misin?')) return;
  await api('/api/accounts/'+id,'DELETE');
  loadAccounts();
}

/* ── Messages ── */
async function loadMessages() {
  const data = await api('/api/messages');
  $('msgCount').textContent = '('+data.length+' mesaj)';
  const tb = $('msgTable');
  if (!data.length) { tb.innerHTML='<tr><td colspan="4" class="empty">Mesaj yok</td></tr>'; return; }
  tb.innerHTML = data.map((m,i) => {
    const escapedText = esc(m.text);
    return \`
    <tr>
      <td style="color:var(--muted)">\${i+1}</td>
      <td><span class="msg-text" title="\${escapedText}">\${escapedText}</span></td>
      <td style="color:var(--muted);font-size:.75rem">\${(m.created_at||'').slice(0,10)}</td>
      <td style="display:flex;gap:4px">
        <button class="btn btn-sm" style="background:#1c2128;color:var(--text);border:none" onclick="editMsg(\${m.id})">✏</button>
        <button class="btn btn-danger btn-sm" onclick="delMsg(\${m.id})">✕</button>
      </td>
    </tr>\`;
  }).join('');
}
async function addMsg() {
  const text = $('msgText').value.trim();
  if (!text) return;
  await api('/api/messages','POST',{text});
  $('msgText').value='';
  loadMessages();
}
async function editMsg(id) {
  const data = await api('/api/messages');
  const msg = data.find(m => m.id === id);
  if (!msg) return alert('Mesaj bulunamadı!');
  const newText = prompt('Mesajı düzenle:', msg.text);
  if (newText === null || newText === msg.text) return;
  await api('/api/messages/'+id,'PUT',{text:newText});
  loadMessages();
}
async function delMsg(id) {
  await api('/api/messages/'+id,'DELETE');
  loadMessages();
}

/* ── Targets ── */
async function loadTargets() {
  const data = await api('/api/targets');
  $('tgtCount').textContent = '('+data.length+' hedef)';
  const tb = $('tgtTable');
  if (!data.length) { tb.innerHTML='<tr><td colspan="4" class="empty">Hedef yok</td></tr>'; return; }
  tb.innerHTML = data.map((t,i) => \`
    <tr>
      <td style="color:var(--muted)">\${i+1}</td>
      <td style="font-family:monospace;font-size:.85rem">\${esc(t.username)}</td>
      <td style="color:var(--muted);font-size:.75rem">\${(t.created_at||'').slice(0,10)}</td>
      <td><button class="btn btn-danger btn-sm" onclick="delTarget(\${t.id})">✕</button></td>
    </tr>\`).join('');
}
async function addTarget() {
  const username = $('tgtUser').value.trim();
  if (!username) return;
  const r = await api('/api/targets','POST',{username});
  if (r.error) return alert(r.error);
  $('tgtUser').value='';
  loadTargets();
}
async function delTarget(id) {
  await api('/api/targets/'+id,'DELETE');
  loadTargets();
}

/* ── Settings ── */
async function loadSettings() {
  const s = await api('/api/settings');
  const spd = parseInt(s.speed)||3;
  $('speedRange').value=spd; updateSpeed(spd);
  $('renderUrlDisplay').textContent = s.render_url || 'Henüz algılanmadı, bekleyin...';
  const tog=$('typingToggle');
  if(s.typing==='1'){tog.classList.add('on');$('typingLabel').textContent='Aktif — mesaj öncesi "yazıyor..." gösterilir';}
  else{tog.classList.remove('on');$('typingLabel').textContent='Pasif';}
}
function updateSpeed(v){
  $('speedLabel').textContent=v;
  $('speedDisp').textContent=v+' / dk';
}
function toggleTyping(){
  const tog=$('typingToggle');
  tog.classList.toggle('on');
  $('typingLabel').textContent=tog.classList.contains('on')?'Aktif — mesaj öncesi "yazıyor..." gösterilir':'Pasif';
}
async function saveSettings(){
  await api('/api/settings','POST',{
    speed:$('speedRange').value,
    typing:$('typingToggle').classList.contains('on')?'1':'0'
  });
  addLog({msg:'✅ Ayarlar data.json\'a kaydedildi',level:'success',time:new Date().toLocaleTimeString('tr-TR')});
}

/* ── Send ── */
async function startSend(){
  const r=await api('/api/send/start','POST');
  if(r.error) return alert(r.error);
}
async function stopSend(){ await api('/api/send/stop','POST'); }
function setSending(on){
  $('sendBadge').textContent=on?'GÖNDERİLİYOR':'DURAKLATILDI';
  $('sendBadge').className='badge '+(on?'on':'off');
  $('btnStart').style.display=on?'none':'';
  $('btnStop').style.display=on?'':'none';
}

/* ── Helpers ── */
async function api(url,method='GET',body){
  try{
    const r=await fetch(url,{method,headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
    return r.json();
  }catch(e){return{error:e.message};}
}
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}

/* ── Init ── */
loadAccounts();
(async()=>{const s=await api('/api/send/status');setSending(s.sending);})();
</script>
</body>
</html>`;