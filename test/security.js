// Tests de sécurité du serveur local avec une fausse API HelloAsso.
// Usage : npm test
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const serverJs = path.resolve(__dirname, '..', 'server.js');
const MOCK = 4848, APP = 'http://127.0.0.1:3737';
const seenAuth = [];
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const JPG = Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex');
// autre serveur (pas l'API) : ne doit jamais recevoir le jeton, même via une redirection de l'API
const OTHER = 4849, otherAuth = [];
const other = http.createServer((req, res) => { otherAuth.push(req.headers.authorization || ''); res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(JPG); });

const mock = http.createServer((req, res) => {
  seenAuth.push([req.url, req.headers.authorization || '']);
  if (req.url === '/oauth2/token') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ access_token: 'SECRET-TOKEN', expires_in: 1800 })); }
  if (req.url.startsWith('/v5/organizations/asso/items')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const m = (id, first, last, payerEmail, fields = []) => ({ id, type: 'Membership', amount: 10000, state: 'Processed', user: { firstName: first, lastName: last },
      payer: payerEmail ? { firstName: first, lastName: last, email: payerEmail } : undefined, order: { date: '2026-01-01' }, customFields: fields });
    return res.end(JSON.stringify({ data: [
      m(1, 'Ana', 'Test', 'ana@example.fr', [{ name: 'Photo', type: 'File', answer: `http://127.0.0.1:${MOCK}/photo.png` }]),   // a une photo
      m(2, 'Bea', 'Sansphoto', 'bea@example.fr'),                                // sans photo, avec adresse
      m(3, 'Carl', 'Sansadresse'),                                               // sans photo, sans adresse
      m(4, 'Eve', 'Mal\r\nBcc: victime@evil.example', 'eve@example.fr'),         // nom piégé (tentative d'injection d'en-tête)
    ], pagination: {} }));
  }
  if (req.url === '/photo.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
  if (req.url === '/private.png') {   // photo protégée : exige le jeton
    if (req.headers.authorization !== 'Bearer SECRET-TOKEN') { res.writeHead(401); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG);
  }
  if (req.url === '/octet.jpg') { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end(JPG); }
  if (req.url === '/fake.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end('<html><script>alert(1)</script></html>'); }
  if (req.url === '/semi.jpg') {   // sans jeton : page « non autorisé » en 200 ; avec jeton : la photo (étiquetée image/jpg)
    if (req.headers.authorization !== 'Bearer SECRET-TOKEN') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>connexion requise</html>'); }
    res.writeHead(200, { 'Content-Type': 'image/jpg' }); return res.end(JPG);
  }
  if (req.url === '/redir.jpg') {  // l'API redirige vers un autre serveur
    if (req.headers.authorization !== 'Bearer SECRET-TOKEN') { res.writeHead(401); return res.end(); }
    res.writeHead(302, { Location: `http://127.0.0.1:${OTHER}/x.jpg` }); return res.end();
  }
  if (req.url === '/evil.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<script>alert(1)</script>'); }
  res.writeHead(404); res.end();
});

// faux serveur de mail : garde chaque message reçu (expéditeur, destinataires, contenu)
const SMTP = 4850, smtpMsgs = [];
const smtpSrv = require('net').createServer(sock => {
  let buf = '', inData = false, cur = { rcpt: [], data: '' };
  sock.write('220 fake ESMTP\r\n');
  sock.on('error', () => {});
  sock.on('data', c => {
    buf += c; let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (inData) { if (line === '.') { inData = false; smtpMsgs.push(cur); cur = { rcpt: [], data: '' }; sock.write('250 OK\r\n'); } else cur.data += line + '\n'; continue; }
      const u = line.toUpperCase();
      if (u.startsWith('EHLO')) sock.write('250-fake\r\n250 8BITMIME\r\n');
      else if (u.startsWith('MAIL FROM')) { cur.from = line; sock.write('250 OK\r\n'); }
      else if (u.startsWith('RCPT TO')) { cur.rcpt.push(line); sock.write('250 OK\r\n'); }
      else if (u === 'DATA') { inData = true; sock.write('354 go\r\n'); }
      else if (u === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
      else sock.write('250 OK\r\n');
    }
  });
});

const results = [];
const check = (name, ok, info = '') => results.push(`${ok ? 'OK  ' : 'ÉCHEC'} ${name}${info ? ' — ' + info : ''}`);
const H = { 'X-Trombi': '1' };
const get = (p, headers = H, method = 'GET', body) => fetch(APP + p, { method, headers, body });
// requête brute pour forcer un en-tête Host (fetch l'interdit)
const raw = (p, host) => new Promise(r => http.get({ host: '127.0.0.1', port: 3737, path: p, headers: { Host: host, 'X-Trombi': '1' } }, res => { res.resume(); r(res.statusCode); }));

(async () => {
  await new Promise(r => mock.listen(MOCK, '127.0.0.1', r));
  await new Promise(r => other.listen(OTHER, '127.0.0.1', r));
  await new Promise(r => smtpSrv.listen(SMTP, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trombi-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ clientId: 'id', clientSecret: 'sec', organizationSlug: 'asso' }));
  const child = spawn(process.execPath, ['-e', `require('child_process').exec=()=>{}; require(${JSON.stringify(serverJs)})`],
    { env: { ...process.env, TROMBI_DATA_DIR: dir, HELLOASSO_API: `http://127.0.0.1:${MOCK}`, TROMBI_SMTP_INSECURE: '1', TROMBI_MAIL_DELAY_MS: '0' }, stdio: 'inherit' });
  await new Promise(r => setTimeout(r, 1500));
  try {
    let r = await get('/api/members');
    const j = await r.json();
    check('page légitime : liste des adhérents', r.status === 200 && j.members.length === 4, `${r.status}`);
    check('sans en-tête X-Trombi : refusé', (await get('/api/members', {})).status === 403);
    check('Origin d\'un autre site : refusé', (await get('/api/members', { ...H, Origin: 'https://evil.example' })).status === 403);
    check('Sec-Fetch-Site cross-site : refusé', (await get('/api/photo?u=x', { 'Sec-Fetch-Site': 'cross-site' })).status === 403);
    check('page ouverte depuis un lien d\'un autre site : affichée', (await get('/', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' })).status === 200);
    check('Host étranger (DNS rebinding) : refusé', (await raw('/api/members', 'evil.example:3737')) === 403);
    check('Host étranger sur la page : refusé', (await raw('/', 'evil.example:3737')) === 403);
    check('/api/quit en GET : sans effet', (await get('/api/quit')).status === 404);
    const ph = (u, h = {}) => get('/api/photo?u=' + encodeURIComponent(u), h);
    check('photo hors HelloAsso : refusée', (await ph('https://evil.example/x.png')).status === 400);
    check('photo en http://xx.helloasso.com : refusée', (await ph('http://cdn.helloasso.com/x.png')).status === 400);
    check('photo avec identifiants dans l\'URL : refusée', (await ph('https://a:b@cdn.helloasso.com/x.png')).status === 400);
    r = await ph(`http://127.0.0.1:${MOCK}/photo.png`);
    check('photo légitime (API) : servie', r.status === 200 && r.headers.get('content-type') === 'image/png');
    r = await ph(`http://127.0.0.1:${MOCK}/private.png`);
    check('photo protégée : servie avec le jeton', r.status === 200);
    check('HTML déguisé en photo : refusé', (await ph(`http://127.0.0.1:${MOCK}/evil.html`)).status === 415);
    check('HTML étiqueté image/png : refusé', (await ph(`http://127.0.0.1:${MOCK}/fake.png`)).status === 415);
    r = await ph(`http://127.0.0.1:${MOCK}/octet.jpg`);
    check('JPEG étiqueté octet-stream : servi en image/jpeg', r.status === 200 && r.headers.get('content-type') === 'image/jpeg');
    r = await ph(`http://127.0.0.1:${MOCK}/semi.jpg`);
    check('page « non autorisé » en 200 : nouvel essai avec jeton', r.status === 200 && r.headers.get('content-type') === 'image/jpeg');
    await ph(`http://127.0.0.1:${MOCK}/redir.jpg`);
    check('redirection de l\'API : jeton jamais transmis à l\'autre serveur', otherAuth.every(a => !a), JSON.stringify(otherAuth));
    const dbg = await (await get('/api/debug')).json();
    check('Diagnostic : test de la 1re photo', !!dbg.testPhoto && dbg.testPhoto.resultat === 'OK' && dbg.avecPhoto === 1, JSON.stringify(dbg.testPhoto));
    check('traversée de dossier : refusée', [403, 404].includes((await get('/..%2fserver.js', {})).status));
    check('traversée encodée : refusée', [403, 404].includes((await get('/%2e%2e/%2e%2e/server.js', {})).status));
    await get('/api/config', H, 'POST', JSON.stringify({ clientSecret: '********', organizationSlug: 'asso', evil: 'x', since: { a: 1 } }));
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    check('réglages : clé inconnue ignorée, secret conservé', !('evil' in cfg) && cfg.clientSecret === 'sec' && cfg.since === '');
    check('réglages : secret masqué en lecture', (await (await get('/api/config')).json()).clientSecret === '********');
    check('JSON invalide : erreur propre', (await get('/api/hidden', H, 'POST', '{oops')).status === 500);
    check('corps énorme : refusé', await get('/api/printed', H, 'POST', 'x'.repeat(2 * 1024 * 1024)).then(x => x.status === 500, () => true));
    r = await get('/', {});
    check('page : en-têtes de sécurité', r.headers.get('x-frame-options') === 'DENY' && /frame-ancestors 'none'/.test(r.headers.get('content-security-policy') || ''));
    const core = require(path.resolve(__dirname, '..', 'public', 'core.js'));
    const tok = s => core.tokenAllowed(new URL(s));
    check('jeton autorisé vers les serveurs HelloAsso', tok('https://api.helloasso.com/v5/x') && tok('https://www.helloasso.com/a.jpg') && tok('https://helloasso.com/a.jpg'));
    check('jeton refusé vers les faux domaines', !tok('https://helloasso.evil.com/a.jpg') && !tok('https://evilhelloasso.com/a.jpg')
      && !tok('https://helloasso.com.evil.com/a.jpg') && !tok('http://www.helloasso.com/a.jpg') && !tok('https://www.helloasso.com:8443/a.jpg')
      && !tok('https://stockagehelloassoprod.blob.core.windows.net/a.jpg'));
    check('SVG jamais accepté comme photo', core.photoType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'image/svg+xml') === null
      && core.photoType(Buffer.from('<html></html>'), 'image/png') === null && core.photoType(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'image/tiff') === 'image/tiff');
    // sexe : lu dans la question du formulaire, jamais deviné
    const G = core.genderOf;
    check('sexe : réponses reconnues', G('Femme') === 'F' && G('Mme') === 'F' && G('Madame') === 'F' && G('Mlle.') === 'F' && G('Féminin') === 'F'
      && G('Homme') === 'H' && G('M.') === 'H' && G('Monsieur') === 'H' && G('Masculin') === 'H' && G('H') === 'H' && G('F') === 'F'
      && G('Autre') === null && G('') === null && G('Non précisé') === null);
    const it = fields => ({ customFields: fields });
    check('sexe : détection du champ', core.findGender(it([{ name: 'Civilité', answer: 'Madame' }])) === 'F'
      && core.findGender(it([{ name: 'Sexe', answer: 'Homme' }])) === 'H'
      && core.findGender(it([{ name: 'Ville', answer: 'Metz' }])) === null
      && core.findGender(it([{ name: 'Vous êtes', answer: 'Femme' }]), 'vous êtes') === 'F');
    const bm = core.buildMembers([
      { id: 1, type: 'Membership', amount: 10000, user: { firstName: 'Ana', lastName: 'Test' }, order: { date: '2026-01-01' }, customFields: [{ name: 'Sexe', answer: 'Femme' }] },
      { id: 2, type: 'Membership', amount: 10000, user: { firstName: 'Ana', lastName: 'Test' }, order: { date: '2026-02-01' }, customFields: [{ name: 'Photo', type: 'File', answer: 'https://www.helloasso.com/a.jpg' }] },
    ], { amounts: '100' });
    check('sexe : conservé lors de la fusion des doublons', bm.members.length === 1 && bm.members[0].gender === 'F' && !!bm.members[0].photo);
    const leaked = seenAuth.filter(([u, a]) => a && ['/photo.png', '/octet.jpg'].includes(u));
    check('photos publiques : téléchargées sans jeton', leaked.length === 0, JSON.stringify(leaked));
    // photos choisies à la main : JPEG en data: uniquement, jamais de HTML/SVG/PNG déguisé, et seulement depuis la page
    const GOOD = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';
    const setPhoto = (key, data, h = H) => get('/api/photos-custom', h, 'POST', JSON.stringify({ key, data }));
    check('photo perso : refusée sans l\'en-tête X-Trombi', (await setPhoto('ana|test', GOOD, {})).status === 403);
    check('photo perso : lecture refusée sans l\'en-tête', (await get('/api/photos-custom', {})).status === 403);
    check('photo perso : refusée depuis un autre site', (await setPhoto('ana|test', GOOD, { ...H, Origin: 'https://evil.example' })).status === 403);
    check('photo perso : JPEG accepté', (await setPhoto('ana|test', GOOD)).status === 200);
    check('photo perso : relue à l\'identique', (await (await get('/api/photos-custom')).json())['ana|test'] === GOOD);
    check('photo perso : fichier privé du dossier de données', fs.existsSync(path.join(dir, 'photos-custom.json')));
    for (const [nom, bad] of [['SVG', 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+'], ['HTML', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='],
      ['PNG', 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='], ['JPEG sans signature', 'data:image/jpeg;base64,AAAAAAAAAAAA'],
      ['guillemet (injection)', 'data:image/jpeg;base64,/9j/4AAQ"onerror="alert(1)'], ['adresse web', 'https://evil.example/x.jpg']]) {
      check(`photo perso : ${nom} refusé`, (await setPhoto('mal|ware', bad)).status === 500 && !('mal|ware' in (await (await get('/api/photos-custom')).json())));
    }
    check('photo perso : trop lourde refusée', (await setPhoto('gros|gros', 'data:image/jpeg;base64,/9j/' + 'A'.repeat(2.2 * 1024 * 1024)).catch(() => ({ status: 500 }))).status === 500);
    check('photo perso : clé invalide refusée', (await setPhoto({ a: 1 }, GOOD)).status === 500);
    check('photo perso : retour à la photo d\'origine', (await setPhoto('ana|test', null)).status === 200 && !('ana|test' in (await (await get('/api/photos-custom')).json())));
    check('photo perso : validation partagée', core.validCustomPhoto(GOOD) && !core.validCustomPhoto('data:image/png;base64,/9j/AAAA') && !core.validCustomPhoto(null) && !core.validCustomPhoto(42));
    // demande de photo par mail : l'adresse vient de HelloAsso et finit dans un lien mailto: -> format strict
    const E = core.validEmail;
    check('mail : adresses normales acceptées', E('ana.test@example.fr') && E('a+b@sub.example.com') && E('jean-paul_2@exemple.org'));
    check('mail : injection refusée (autre destinataire, texte, espace)', !E('a@b.fr?bcc=x@evil.com') && !E('a@b.fr&body=piege') && !E('a@b.fr,c@d.fr')
      && !E('a b@c.fr') && !E('a@b.fr\r\nBcc: x@y.fr') && !E('<a@b.fr>') && !E('a@b') && !E('') && !E(null) && !E('x'.repeat(260) + '@b.fr'));
    const M = { firstName: 'Zoé', lastName: "D'Arc", email: 'zoe@example.fr' };
    const u = core.mailtoUrl(M, 'Votre photo', 'Bonjour {prenom} {nom},\nMerci & à bientôt ?');
    check('mail : lien mailto correct', u.startsWith('mailto:zoe@example.fr?subject=') && u.includes('Bonjour%20Zo%C3%A9%20D\'Arc%2C%0D%0A') && !/[ \n]/.test(u), u);
    check('mail : caractères spéciaux du message protégés', u.includes('%26') && u.includes('%3F') && (u.match(/\?/g) || []).length === 1 && (u.match(/&/g) || []).length === 1);
    check('mail : pas de lien sans adresse valide', core.mailtoUrl({ ...M, email: '' }, 's', 'b') === null && core.mailtoUrl({ ...M, email: 'a@b.fr?bcc=x@y.fr' }, 's', 'b') === null);
    const em = it => core.findEmail(it);
    check('mail : adresse lue (champ du formulaire, puis payeur)', em({ customFields: [{ name: 'Votre e-mail', answer: 'ana@ex.fr' }], payer: { email: 'p@ex.fr' } }).email === 'ana@ex.fr'
      && em({ user: { firstName: 'Ana', lastName: 'T' }, payer: { firstName: 'Ana', lastName: 'T', email: 'ana@ex.fr' } }).email === 'ana@ex.fr'
      && em({ user: { firstName: 'Ana', lastName: 'T' }, payer: { firstName: 'Paul', lastName: 'T', email: 'paul@ex.fr' } }).other === true
      && em({ payer: { email: 'pas une adresse' } }).email === '');
    const bm2 = core.buildMembers([
      { id: 1, type: 'Membership', amount: 10000, user: { firstName: 'Ana', lastName: 'Test' }, payer: { email: 'ana@ex.fr' }, order: { date: '2026-01-01' } },
      { id: 2, type: 'Membership', amount: 10000, user: { firstName: 'Ana', lastName: 'Test' }, order: { date: '2026-02-01' }, customFields: [{ name: 'Photo', type: 'File', answer: 'https://www.helloasso.com/a.jpg' }] },
    ], { amounts: '100' });
    check('mail : adresse conservée lors de la fusion des doublons', bm2.members.length === 1 && bm2.members[0].email === 'ana@ex.fr' && !!bm2.members[0].photo);
    check('mail : message modifiable dans les réglages', (await (await get('/api/config')).json()).mailSubject.length > 0
      && (await get('/api/config', H, 'POST', JSON.stringify({ mailSubject: 'Sujet X', mailBody: 'Corps {prenom}', organizationSlug: 'asso' }))).status === 200
      && (await (await get('/api/config')).json()).mailBody === 'Corps {prenom}');
    // ----- demande de photo par mail, envoyée par l'outil -----
    const post = (p, obj, h = H) => get(p, h, 'POST', JSON.stringify(obj));
    const sendKeys = keys => post('/api/photo-requests/send', { keys });
    check('envoi : routes refusées sans l\'en-tête X-Trombi', (await get('/api/photo-requests', {})).status === 403
      && (await get('/api/photo-requests/send', {}, 'POST', '{"keys":["x"]}')).status === 403 && (await get('/api/smtp', {})).status === 403 && (await get('/api/smtp/test', {}, 'POST')).status === 403);
    let pr = await (await get('/api/photo-requests')).json();
    check('envoi : boîte non configurée signalée', pr.configured === false);
    check('envoi : liste = sans photo + avec adresse (Bea et Eve), Carl écarté faute d\'adresse', pr.candidates.map(c => c.email).sort().join() === 'bea@example.fr,eve@example.fr' && pr.skipped.sansAdresse === 1, JSON.stringify(pr.skipped));
    check('envoi : impossible sans boîte configurée', (await sendKeys([pr.candidates[0].key])).status === 500 && smtpMsgs.length === 0);
    for (const [nom, bad] of [['serveur piégé', { host: 'a.fr;rm -rf' }], ['port hors limites', { port: 99999 }], ['sécurité inconnue', { security: 'none' }], ['expéditeur piégé', { from: 'a@b.fr,c@d.fr' }]]) {
      check(`envoi : réglage refusé (${nom})`, (await post('/api/smtp', bad)).status === 500);
    }
    await post('/api/smtp', { host: '127.0.0.1', port: SMTP, security: 'starttls', user: 'ident', pass: 'MOT-DE-PASSE-SECRET', from: 'asso@example.fr' });
    const smtpView = await (await get('/api/smtp')).json();
    check('envoi : mot de passe jamais renvoyé à la page', smtpView.pass === '********' && !JSON.stringify(smtpView).includes('MOT-DE-PASSE-SECRET'));
    await post('/api/smtp', { pass: '********', user: '' });   // sans identifiant : le faux serveur n'authentifie pas ; le mot de passe masqué est conservé
    check('envoi : mot de passe masqué conservé à l\'enregistrement', JSON.parse(fs.readFileSync(path.join(dir, 'smtp.json'), 'utf8')).pass === 'MOT-DE-PASSE-SECRET');
    pr = await (await get('/api/photo-requests')).json();
    check('envoi : boîte configurée', pr.configured === true && pr.from === 'asso@example.fr');
    const bea = pr.candidates.find(c => c.email === 'bea@example.fr'), eve = pr.candidates.find(c => c.email === 'eve@example.fr');
    r = await (await sendKeys(['ana|test', 'inconnu|inconnu'])).json();
    check('envoi : adhérent hors liste confirmée refusé (a une photo / inconnu)', r.sent.length === 0 && r.failed.length === 2 && smtpMsgs.length === 0);
    check('envoi : plus de 20 adhérents par lot refusé', (await sendKeys(Array.from({ length: 21 }, (_, i) => 'k' + i))).status === 500);
    r = await (await sendKeys([bea.key, eve.key])).json();
    check('envoi : 2 demandes envoyées', r.sent.length === 2 && r.failed.length === 0 && smtpMsgs.length === 2, JSON.stringify(r));
    const toBea = smtpMsgs.find(x => x.rcpt.some(l => l.includes('bea@example.fr'))), toEve = smtpMsgs.find(x => x.rcpt.some(l => l.includes('eve@example.fr')));
    check('envoi : message adressé à la bonne personne, de la bonne expéditrice', !!toBea && toBea.rcpt.length === 1 && /asso@example\.fr/.test(toBea.from) && /Subject: Sujet X/.test(toBea.data) && /\n\nCorps Bea\n/.test(toBea.data));   // objet et texte des réglages, {prenom} remplacé
    check('envoi : injection d\'en-tête par le nom impossible (aucun autre destinataire, pas de Bcc)', !!toEve && toEve.rcpt.length === 1
      && !smtpMsgs.some(x => x.rcpt.some(l => /evil|victime/i.test(l))) && !/^bcc:/im.test(toEve.data.split(/\n\n/)[0]), JSON.stringify(toEve && toEve.rcpt));
    r = await (await sendKeys([bea.key])).json();
    check('envoi : jamais deux fois la même personne', r.sent.length === 0 && r.failed.length === 1 && smtpMsgs.length === 2);
    check('envoi : mémoire des demandes enregistrée', Object.keys(await (await get('/api/asked')).json()).length === 2 && fs.existsSync(path.join(dir, 'asked.json')));
    pr = await (await get('/api/photo-requests')).json();
    check('envoi : plus personne à solliciter ensuite', pr.candidates.length === 0 && pr.skipped.dejaDemande === 2);
    r = await post('/api/smtp/test', {});
    check('envoi : mail de test reçu par l\'expéditrice', r.status === 200 && smtpMsgs.length === 3 && smtpMsgs[2].rcpt.some(l => l.includes('asso@example.fr')));
    await post('/api/smtp', { port: 1 });   // port fermé
    r = await post('/api/smtp/test', {});
    check('envoi : serveur injoignable : message clair', r.status === 502 && /Connexion impossible/.test((await r.json()).error));
    await post('/api/smtp', { port: SMTP });
    const cp = core.photoRequestCandidates([
      { key: 'a', email: 'a@b.fr' }, { key: 'b', email: 'b@b.fr', photo: 'https://x' }, { key: 'c', email: 'c@b.fr' }, { key: 'd', email: 'pas une adresse' }, { key: 'e', email: 'e@b.fr' }, { key: 'f', email: 'f@b.fr' }],
      { custom: { c: 'data:...' }, hidden: { e: { } }, asked: { f: { at: 'x' } } });
    check('envoi : sélection (photo, photo perso, retiré, déjà demandé, adresse invalide exclus)', cp.candidates.map(c => c.key).join() === 'a' && cp.skipped.sansAdresse === 1 && cp.skipped.dejaDemande === 1, JSON.stringify(cp));
    check('/api/quit en POST : ferme l\'appli', (await get('/api/quit', H, 'POST')).status === 200);
  } finally {
    setTimeout(() => { child.kill(); mock.close(); other.close(); smtpSrv.close(); console.log(results.join('\n')); process.exit(results.some(l => l.startsWith('ÉCHEC')) ? 1 : 0); }, 500);
  }
})();
