// Trombinoscope HelloAsso - serveur local (aucune dépendance externe, Node >= 18)
// La logique HelloAsso (lecture des adhésions, filtres, doublons) est dans public/core.js, partagée avec l'appli Android.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const core = require('./public/core.js');

const IS_PKG = typeof process.pkg !== 'undefined';
const APP_DIR = IS_PKG ? path.dirname(process.execPath) : __dirname;

// Mac (.app lancée depuis le Finder) : on relance le serveur en tâche de fond et on rend la main aussitôt.
// Sinon macOS considère l'appli « déjà ouverte » et un nouveau double-clic ne fait rien
// (l'ancienne instance n'est alors jamais remplacée et le navigateur ne se rouvre pas).
if (IS_PKG && process.platform === 'darwin' && !process.env.TROMBI_DETACHED && process.execPath.includes('.app/Contents/MacOS/')) {
  require('child_process').spawn(process.execPath, process.argv.slice(1), {
    detached: true, stdio: 'ignore', env: { ...process.env, TROMBI_DETACHED: '1' }
  }).unref();
  process.exit(0);
}
// Les réglages sont stockés dans %APPDATA% : conservés même si l'exe est remplacé ou déplacé
const os = require('os');
const DATA_ROOT = process.platform === 'win32' ? (process.env.APPDATA || APP_DIR)
  : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
  : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
const DATA_DIR = process.env.TROMBI_DATA_DIR || path.join(DATA_ROOT, 'Trombinoscope-HelloAsso');  // variable : tests uniquement
function openBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd);
}
try { fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 }); } catch {}
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const PORT = 3737;
const API = process.env.HELLOASSO_API || core.DEFAULT_API;  // surchargeable pour les tests
const client = core.createClient({ http: (url, opts) => fetch(url, opts), api: API });

function loadConfig() {
  try { return { ...core.DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) }; }
  catch { return { ...core.DEFAULT_CONFIG }; }
}
// fichiers de données lisibles uniquement par l'utilisateur (Mac/Linux ; sous Windows, %APPDATA% est déjà privé)
function writePrivate(file, data) {
  fs.writeFileSync(file, data, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}  // fichier déjà existant créé par une ancienne version
}
const saveConfig = c => writePrivate(CONFIG_PATH, JSON.stringify(c, null, 2));

// ---------- Serveur HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

// En-têtes de sécurité envoyés avec chaque réponse
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',     // le navigateur ne « devine » pas le type d'un fichier
  'X-Frame-Options': 'DENY',               // l'outil ne peut pas être affiché dans une page d'un autre site
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const PAGE_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
const MAX_BODY = 1024 * 1024;  // 1 Mo : largement assez pour les réglages et les listes
const readBody = (req, max = MAX_BODY) => new Promise((resolve, reject) => {
  let b = '';
  req.on('data', c => { b += c; if (b.length > max) { reject(new Error('Requête trop volumineuse')); req.destroy(); } });
  req.on('end', () => resolve(b));
  req.on('error', reject);
});
async function readJson(req, max) {
  const b = await readBody(req, max);
  try { return JSON.parse(b); } catch { throw new Error('Requête invalide'); }
}

// Protection contre les autres sites ouverts dans le navigateur :
// - l'hôte doit être 127.0.0.1 ou localhost (bloque le « DNS rebinding », qui permettrait à un site de lire les données) ;
// - aucune requête venant d'un autre site (en-têtes Origin / Sec-Fetch-Site) n'est acceptée ;
// - les appels /api/* doivent porter l'en-tête X-Trombi, qu'un autre site ne peut pas ajouter (règles CORS du navigateur).
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
function rejectReason(req, pathname) {
  if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) return 'Hôte non autorisé';
  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) return 'Origine non autorisée';
  // (la page elle-même, sans données, reste accessible depuis un lien d'un autre site)
  if (pathname.startsWith('/api/') && req.headers['sec-fetch-site'] === 'cross-site') return 'Requête d\'un autre site refusée';
  // /api/photo est chargé par des balises <img> (pas d'en-tête possible) et ne modifie rien
  if (pathname.startsWith('/api/') && pathname !== '/api/photo' && req.headers['x-trombi'] !== '1') return 'En-tête manquant';
  return null;
}

// Photos : téléchargement, puis vérification que c'est bien une image (d'après son contenu)
async function getImage(u, headers = {}, redirect = 'follow') {
  const r = await fetch(u, { headers, redirect });
  const info = { status: r.status, contentType: r.headers.get('content-type') || '' };
  if (r.status >= 300 && r.status < 400) return { ...info, location: r.headers.get('location') };
  if (!r.ok) return info;
  if (Number(r.headers.get('content-length') || 0) > core.MAX_PHOTO) return { ...info, tooBig: true };
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > core.MAX_PHOTO) return { ...info, tooBig: true };
  return { ...info, buf, type: core.photoType(buf, info.contentType) };
}
// 1er essai sans jeton (photo publique). Sinon, nouvel essai avec le jeton, comme en v1.3.0, mais uniquement vers
// les serveurs de HelloAsso (core.tokenAllowed) : chaque redirection est suivie à la main et le jeton n'est
// transmis à l'étape suivante que si elle est elle aussi chez HelloAsso.
async function fetchPhoto(u, cfg) {
  const res = await getImage(u);
  if (res.type || !client.tokenAllowed(u)) return res;
  const auth = { Authorization: 'Bearer ' + await client.getToken(cfg) };
  let url = u;
  for (let i = 0; i < 5; i++) {
    const r = await getImage(url, client.tokenAllowed(url) ? auth : {}, 'manual');
    if (!r.location) return r;
    const next = new URL(r.location, url);
    if (next.protocol !== 'https:' && next.origin !== url.origin) throw new Error('Redirection refusée');
    url = next;
  }
  throw new Error('Trop de redirections');
}
const photoProblem = res => res.tooBig ? 'Photo trop volumineuse'
  : res.status < 200 || res.status >= 300 ? `Photo inaccessible (HTTP ${res.status})`
  : !res.type ? `Ce fichier n'est pas une image reconnue (type annoncé : ${res.contentType || 'aucun'})` : null;

// test de la 1re photo, pour le bouton Diagnostic
async function photoReport(cfg, raw) {
  if (!raw) return 'Aucune photo trouvée dans les adhésions (vérifiez « Nom du champ photo »)';
  const u = core.photoUrl(raw, API);
  if (!u) return { adresse: raw, resultat: 'Adresse refusée (serveur non HelloAsso ou non https)' };
  try {
    const res = await fetchPhoto(u, cfg);
    return { adresse: raw, http: res.status, typeAnnonce: res.contentType, typeReel: res.type || null, resultat: photoProblem(res) || 'OK' };
  } catch (e) { return { adresse: raw, resultat: 'Erreur : ' + e.message }; }
}

const isStr = core.isStr;

// ---------- Envoi de mails : demander leur photo aux adhérents qui n'en ont pas (ordinateur uniquement) ----------
// Les adresses viennent toujours de HelloAsso (jamais de la page) et l'envoi n'a lieu qu'après confirmation de la liste.
const SMTP_PATH = path.join(DATA_DIR, 'smtp.json');
const ASKED_PATH = path.join(DATA_DIR, 'asked.json');
const readJsonFile = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const SMTP_DEFAULT = { host: '', port: 587, security: 'starttls', user: '', pass: '', from: '' };
const loadSmtp = () => ({ ...SMTP_DEFAULT, ...readJsonFile(SMTP_PATH, {}) });
const senderOf = smtp => smtp.from || smtp.user;
const MAIL_DELAY_MS = Number(process.env.TROMBI_MAIL_DELAY_MS ?? 1000);   // pause entre deux mails (les fournisseurs limitent le débit)

function mergeSmtp(old, inc) {
  const next = { ...old };
  const str = (v, max) => typeof v === 'string' && v.length <= max;
  if (str(inc.host, 200)) {
    const h = inc.host.trim();
    if (h && !/^[A-Za-z0-9.-]+$/.test(h)) throw new Error("Nom du serveur d'envoi invalide");
    next.host = h;
  }
  if (inc.port !== undefined) {
    const p = Number(inc.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('Port invalide');
    next.port = p;
  }
  if (inc.security !== undefined) {
    if (!['ssl', 'starttls'].includes(inc.security)) throw new Error('Sécurité invalide');
    next.security = inc.security;
  }
  if (str(inc.user, 254)) next.user = inc.user.trim();
  if (str(inc.pass, 300) && inc.pass !== core.SECRET_MASK) next.pass = inc.pass;   // le mot de passe masqué est conservé
  if (str(inc.from, 254)) {
    const f = inc.from.trim();
    if (f && !core.validEmail(f)) throw new Error("Adresse d'expédition invalide");
    next.from = f;
  }
  return next;
}
function smtpTransport(smtp) {
  if (!smtp.host || !senderOf(smtp)) throw new Error("Boîte d'envoi non configurée (Réglages > Envoi des mails).");
  if (!core.validEmail(senderOf(smtp))) throw new Error("Adresse d'expédition invalide : saisissez une adresse mail complète.");
  const insecure = process.env.TROMBI_SMTP_INSECURE === '1';   // tests uniquement : jamais en usage normal (mot de passe en clair)
  return require('nodemailer').createTransport({
    host: smtp.host, port: smtp.port,
    secure: !insecure && smtp.security === 'ssl',
    requireTLS: !insecure && smtp.security === 'starttls',
    ignoreTLS: insecure,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
    tls: { minVersion: 'TLSv1.2' },
  });
}
// message compréhensible ; fatal = inutile de continuer (mauvais identifiants, serveur injoignable)
function friendlyMailError(e) {
  const code = e && e.code;
  if (code === 'EAUTH') return { fatal: true, message: 'Identifiant ou mot de passe refusé par la boîte mail.' };
  if (['ECONNECTION', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ESOCKET', 'ECONNRESET', 'EDNS'].includes(code))
    return { fatal: true, message: "Connexion impossible au serveur d'envoi (vérifiez le serveur, le port et le type de sécurité)." };
  if (code === 'EENVELOPE') return { fatal: false, message: "Adresse refusée par le serveur d'envoi." };
  return { fatal: false, message: String((e && e.message) || e).slice(0, 200) };
}
// liste confirmée par la page : seuls ces adhérents (adresses prises chez HelloAsso) peuvent recevoir un mail
let snapshot = { at: 0, byKey: new Map() };
let sendingMails = false;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    const refused = rejectReason(req, url.pathname);
    if (refused) return send(res, 403, { error: refused });

    if (url.pathname === '/api/config' && req.method === 'GET') {
      return send(res, 200, core.publicConfig(loadConfig()));
    }
    if (url.pathname === '/api/config' && req.method === 'POST') {
      saveConfig(core.mergeConfig(loadConfig(), await readJson(req)));  // seulement les réglages connus
      client.resetToken();
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/members') {
      return send(res, 200, await client.members(loadConfig()));
    }
    if (url.pathname === '/api/ping') {  // la page signale qu'elle est ouverte ; sans signal, l'appli se ferme seule
      lastPing = Date.now();
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/hidden') {  // adhérents retirés du trombinoscope (local uniquement, rien n'est supprimé chez HelloAsso)
      const f = path.join(DATA_DIR, 'hidden.json');
      let h = {};
      try { h = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
      if (req.method === 'POST') {
        const { add = [], remove = [] } = await readJson(req);
        if (!Array.isArray(add) || !Array.isArray(remove)) throw new Error('Requête invalide');
        for (const m of add) {
          if (m && isStr(m.key)) h[m.key] = { firstName: isStr(m.firstName) ? m.firstName : '', lastName: isStr(m.lastName) ? m.lastName : '' };
        }
        for (const k of remove) if (isStr(k)) delete h[k];
        writePrivate(f, JSON.stringify(h));
      }
      return send(res, 200, h);
    }
    if (url.pathname === '/api/photos-custom') {  // photos choisies à la main (remplacent celles de HelloAsso ; locales uniquement)
      const f = path.join(DATA_DIR, 'photos-custom.json');
      let p = {};
      try { p = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
      if (req.method === 'POST') {
        const { key, data } = await readJson(req, core.MAX_CUSTOM_PHOTO + 4096);
        if (!isStr(key)) throw new Error('Requête invalide');
        if (data === null) delete p[key];
        else if (core.validCustomPhoto(data)) {
          if (!(key in p) && Object.keys(p).length >= 300) throw new Error('Trop de photos personnalisées');
          p[key] = data;
        } else throw new Error('Image refusée : JPEG attendu (converti par la page), 2 Mo maximum');
        writePrivate(f, JSON.stringify(p));
      }
      return send(res, 200, p);
    }
    if (url.pathname === '/api/smtp') {   // boîte mail d'envoi (le mot de passe n'est jamais renvoyé à la page)
      if (req.method === 'POST') writePrivate(SMTP_PATH, JSON.stringify(mergeSmtp(loadSmtp(), await readJson(req))));
      const s = loadSmtp();
      return send(res, 200, { ...s, pass: s.pass ? core.SECRET_MASK : '' });
    }
    if (url.pathname === '/api/smtp/test' && req.method === 'POST') {   // mail de test envoyé à soi-même
      const smtp = loadSmtp(), transport = smtpTransport(smtp);
      try {
        await transport.sendMail({ from: senderOf(smtp), to: senderOf(smtp), subject: "Test d'envoi - Trombinoscope", text: "Ce message confirme que l'envoi de mails fonctionne depuis le Trombinoscope.\r\n" });
      } catch (e) { return send(res, 502, { error: friendlyMailError(e).message }); }
      finally { transport.close(); }
      return send(res, 200, { ok: true, to: senderOf(smtp) });
    }
    if (url.pathname === '/api/asked') return send(res, 200, readJsonFile(ASKED_PATH, {}));   // à qui la demande a déjà été envoyée
    if (url.pathname === '/api/photo-requests' && req.method === 'GET') {   // aperçu : qui recevrait la demande
      const cfg = loadConfig(), smtp = loadSmtp();
      const { members } = await client.members(cfg);
      const { candidates, skipped } = core.photoRequestCandidates(members, {
        custom: readJsonFile(path.join(DATA_DIR, 'photos-custom.json'), {}),
        hidden: readJsonFile(path.join(DATA_DIR, 'hidden.json'), {}),
        asked: readJsonFile(ASKED_PATH, {}),
      });
      snapshot = { at: Date.now(), byKey: new Map(candidates.map(c => [c.key, c])) };
      return send(res, 200, { configured: !!(smtp.host && senderOf(smtp)), from: senderOf(smtp), subject: cfg.mailSubject, body: cfg.mailBody, candidates, skipped });
    }
    if (url.pathname === '/api/photo-requests/send' && req.method === 'POST') {   // envoi par petits lots, après confirmation
      if (sendingMails) return send(res, 409, { error: 'Un envoi est déjà en cours.' });
      const { keys } = await readJson(req);
      if (!Array.isArray(keys) || !keys.length || keys.length > 20 || !keys.every(isStr)) throw new Error('Requête invalide');
      if (Date.now() - snapshot.at > 30 * 60000) throw new Error('Liste périmée : rouvrez la fenêtre de demande.');
      sendingMails = true;
      let transport;
      try {
        const cfg = loadConfig(), smtp = loadSmtp();
        transport = smtpTransport(smtp);
        const asked = readJsonFile(ASKED_PATH, {});
        const sent = [], failed = [];
        let stop = false;
        for (const key of keys) {
          const m = snapshot.byKey.get(key);
          if (!m) { failed.push({ key, error: "Adhérent absent de la liste confirmée." }); continue; }
          if (asked[key]) { failed.push({ key, error: 'Demande déjà envoyée.' }); continue; }
          try {
            await transport.sendMail({
              from: senderOf(smtp), to: m.email,   // adresse validée (core.validEmail) et issue de HelloAsso
              subject: core.fillMail(m, cfg.mailSubject).replace(/[\r\n]+/g, ' ').trim() || 'Votre photo pour le trombinoscope',
              text: core.fillMail(m, cfg.mailBody),
            });
            asked[key] = { at: new Date().toISOString(), email: m.email };
            writePrivate(ASKED_PATH, JSON.stringify(asked));   // noté tout de suite : jamais deux fois la même personne, même si l'outil s'arrête
            sent.push(key);
          } catch (e) {
            const f = friendlyMailError(e);
            failed.push({ key, error: f.message });
            if (f.fatal) { stop = true; break; }
          }
          if (MAIL_DELAY_MS > 0) await new Promise(r => setTimeout(r, MAIL_DELAY_MS));
        }
        return send(res, 200, { sent, failed, stop });
      } finally { sendingMails = false; if (transport) transport.close(); }
    }
    if (url.pathname === '/api/quit' && req.method === 'POST') {  // bouton Quitter, ou nouveau lancement qui remplace l'ancien
      send(res, 200, { ok: true });
      return setTimeout(() => process.exit(0), 200);
    }
    if (url.pathname === '/api/test') {  // vérifie identifiants + slug
      return send(res, 200, await client.test(loadConfig()));
    }
    if (url.pathname === '/api/printed') {  // mémoire des adhérents déjà imprimés
      const f = path.join(DATA_DIR, 'printed.json');
      const read = () => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return []; } };
      if (req.method === 'POST') {
        const ids = await readJson(req);
        if (!Array.isArray(ids)) throw new Error('Requête invalide');
        writePrivate(f, JSON.stringify([...new Set([...read(), ...ids.filter(isStr)])]));
        return send(res, 200, { ok: true });
      }
      return send(res, 200, read());
    }
    if (url.pathname === '/api/debug') {  // 1er item brut, pour diagnostiquer les champs
      const cfg = loadConfig(), d = await client.debug(cfg);
      return send(res, 200, { testPhoto: await photoReport(cfg, d.exemplesPhoto[0]), ...d });
    }
    if (url.pathname === '/api/photo') {
      const u = core.photoUrl(url.searchParams.get('u') || '', API);
      if (!u) return send(res, 400, { error: 'URL refusée' });
      const r = await fetchPhoto(u, loadConfig());
      const problem = photoProblem(r);
      if (problem) return send(res, r.tooBig ? 413 : r.status >= 200 && r.status < 300 ? 415 : 502, { error: problem });
      // le type envoyé à la page est celui reconnu dans le contenu, jamais celui annoncé par le serveur distant
      return send(res, 200, r.buf, r.type, { 'Cache-Control': 'private, max-age=3600', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    }
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Introuvable' });
    // fichiers statiques (uniquement dans le dossier public)
    const root = path.join(__dirname, 'public');
    let file;
    try { file = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1)); } catch { return send(res, 400, 'Requête invalide', 'text/plain'); }
    const full = path.resolve(root, file);
    if (!full.startsWith(root + path.sep)) return send(res, 403, 'Interdit', 'text/plain');
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const ext = path.extname(full);
      return send(res, 200, fs.readFileSync(full), MIME[ext] || 'application/octet-stream', ext === '.html' ? { 'Content-Security-Policy': PAGE_CSP } : {});
    }
    send(res, 404, 'Introuvable', 'text/plain');
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
});

// Ferme l'appli quand l'onglet est fermé : plus aucun signal de la page depuis 30 minutes
// (ou page jamais ouverte). Délai large : Safari et la mise en veille suspendent les signaux.
const IDLE_MS = 30 * 60000, STARTED = Date.now();
let lastPing = 0;
setInterval(() => { if (Date.now() - (lastPing || STARTED) > IDLE_MS) process.exit(0); }, 30000).unref();

const APP_URL = `http://127.0.0.1:${PORT}`;  // 127.0.0.1 plutôt que localhost (évite un essai en IPv6 ::1)
let retried = false;
function start() {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Trombinoscope prêt : ${APP_URL}  (fermez cette fenêtre pour quitter)`);
    openBrowser(APP_URL);
  });
}
server.on('error', async e => {
  if (e.code !== 'EADDRINUSE') throw e;
  if (retried) { openBrowser(APP_URL); return process.exit(0); }
  retried = true;  // une ancienne instance tourne : on la ferme puis on prend sa place
  try { await fetch(`http://127.0.0.1:${PORT}/api/quit`, { method: 'POST', headers: { 'X-Trombi': '1' } }); } catch {}
  setTimeout(start, 800);
});
start();
