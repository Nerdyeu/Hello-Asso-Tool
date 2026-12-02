// Trombinoscope HelloAsso - logique commune à l'appli ordinateur (server.js, Node) et à l'appli Android (mobile.js).
// Aucune dépendance : fonctionne dans Node (require) et dans la page (window.TrombiCore).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TrombiCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_API = 'https://api.helloasso.com';

  const DEFAULT_CONFIG = {
    clientId: '',
    clientSecret: '',
    organizationSlug: '',
    formType: '',      // ex: Membership (vide = tous les formulaires de l'asso)
    formSlug: '',      // ex: adhesion-2025-2026 (vide = tous)
    photoField: '',    // nom du champ personnalisé contenant la photo (vide = détection auto)
    genderField: '',   // nom du champ personnalisé contenant le sexe / la civilité (vide = détection auto)
    since: '',         // date AAAA-MM-JJ : ne garder que les adhésions depuis cette date
    amounts: '100, 110, 160, 170',   // montants payés (en €) à retenir ; vide = tous les montants
    // mail « demander une nouvelle photo » ({prenom} et {nom} sont remplacés par ceux de l'adhérent)
    mailSubject: 'Votre photo pour le trombinoscope',
    mailBody: "Bonjour {prenom},\n\nPour le trombinoscope de l'association, nous n'avons pas de photo exploitable de vous. Pourriez-vous nous en renvoyer une en répondant à ce mail ? Un portrait de face, bien éclairé, convient très bien.\n\nMerci beaucoup !",
  };
  const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG);
  const SECRET_MASK = '********';
  const isStr = v => typeof v === 'string' && v.length <= 500;

  // fusionne des réglages reçus avec les anciens : seules les clés connues, en texte ; le secret masqué est conservé
  function mergeConfig(old, incoming) {
    const next = { ...DEFAULT_CONFIG, ...old };
    for (const k of CONFIG_KEYS) if (incoming && isStr(incoming[k])) next[k] = incoming[k];
    if (incoming && incoming.clientSecret === SECRET_MASK) next.clientSecret = old.clientSecret || '';
    return next;
  }
  const publicConfig = c => ({ ...c, clientSecret: c.clientSecret ? SECRET_MASK : '' });

  // ---------- Photos ----------
  // Adresses acceptées : en https, sur un serveur HelloAsso (nom contenant « helloasso ») ou sur son stockage de fichiers.
  // La sécurité ne repose pas sur ce filtre : le jeton d'accès n'est envoyé qu'aux serveurs de HelloAsso (voir tokenAllowed),
  // et seules de vraies images, reconnues à leur contenu, sont renvoyées à la page.
  const PHOTO_HOSTS = ['stockagehelloassoprod.blob.core.windows.net'];
  function photoUrl(raw, api = DEFAULT_API) {
    let u;
    try { u = new URL(String(raw).trim()); } catch { return null; }
    if (u.username || u.password) return null;
    const h = u.hostname.toLowerCase();
    const helloasso = u.protocol === 'https:' && !u.port && (h.includes('helloasso') || PHOTO_HOSTS.includes(h));
    return helloasso || u.origin === new URL(api).origin ? u : null;   // (2e cas : API de test)
  }
  // type réel d'une image d'après ses premiers octets (l'étiquette envoyée par le serveur n'est pas fiable) ;
  // null si ce n'est pas une image connue (HTML, SVG, PDF… sont donc toujours refusés)
  function imageType(b) {
    if (!b || b.length < 12) return null;
    const at = (i, ...v) => v.every((x, k) => b[i + k] === x);
    const str = (i, n) => String.fromCharCode(...Array.from(b.slice(i, i + n)));
    if (at(0, 0xFF, 0xD8, 0xFF)) return 'image/jpeg';
    if (at(0, 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)) return 'image/png';
    if (str(0, 4) === 'GIF8') return 'image/gif';
    if (str(0, 4) === 'RIFF' && str(8, 4) === 'WEBP') return 'image/webp';
    if (at(0, 0x42, 0x4D)) return 'image/bmp';
    if (str(4, 4) === 'ftyp') {
      const brand = str(8, 4);
      if (/^avi[fs]$/.test(brand)) return 'image/avif';
      if (/^(hei[cmsx]|hev[cmsx]|mif1|msf1)$/.test(brand)) return 'image/heic';
    }
    return null;
  }
  // Serveurs qui ont le droit de recevoir le jeton d'accès : l'API, et les serveurs appartenant réellement à HelloAsso
  // (helloasso.com et ses sous-domaines, en https). Jamais un domaine qui contient seulement « helloasso »
  // (ex. helloasso.site-pirate.com) : c'était la faille des versions antérieures à 1.3.3.
  function tokenAllowed(u, api = DEFAULT_API) {
    if (u.origin === new URL(api).origin) return true;
    const h = u.hostname.toLowerCase();
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && (h === 'helloasso.com' || h.endsWith('.helloasso.com'));
  }
  // type d'image à renvoyer à la page : reconnu dans le contenu, sinon l'étiquette du serveur si c'est une image
  // (jamais SVG, qui peut contenir du script)
  function photoType(bytes, announced) {
    const t = imageType(bytes);
    if (t) return t;
    const a = String(announced || '').split(';')[0].trim().toLowerCase();
    return /^image\/[a-z0-9.+-]+$/.test(a) && !a.includes('svg') && looksLikeImageBytes(bytes) ? a : null;
  }
  // garde-fou : un contenu qui commence comme du texte/HTML n'est jamais considéré comme une image
  function looksLikeImageBytes(b) {
    if (!b || !b.length) return false;
    const start = String.fromCharCode(...Array.from(b.slice(0, 64))).trimStart().toLowerCase();
    return !/^(<|\{|\[|%pdf)/.test(start);
  }
  const MAX_PHOTO = 15 * 1024 * 1024;
  // Photo choisie à la main : toujours un JPEG (converti et réduit par la page) sous forme data:, de taille raisonnable.
  // Stockée telle quelle sur l'appareil et réaffichée dans une balise <img> : on n'accepte rien d'autre que ce format.
  const MAX_CUSTOM_PHOTO = 2 * 1024 * 1024;   // en caractères (≈ 1,5 Mo d'image)
  const validCustomPhoto = d => typeof d === 'string' && d.length <= MAX_CUSTOM_PHOTO && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(d);

  // ---------- Lecture des adhésions ----------
  const looksLikeUrl = v => typeof v === 'string' && /^https?:\/\//i.test(v.trim());

  function findPhoto(item, photoField) {
    const fields = item.customFields || [];
    if (photoField) {
      const f = fields.find(f => (f.name || '').toLowerCase().includes(photoField.toLowerCase()));
      return f && looksLikeUrl(f.answer) ? f.answer.trim() : null;
    }
    const f = fields.find(f => looksLikeUrl(f.answer) && (/file|fichier|photo/i.test(f.type || '') || /photo|image|portrait|selfie/i.test(f.name || '')))
      || fields.find(f => looksLikeUrl(f.answer));
    return f ? f.answer.trim() : null;
  }

  // Sexe : HelloAsso n'a pas de champ standard ; on le lit dans la réponse à une question du formulaire
  // (« Sexe », « Genre », « Civilité »…), ou dans un éventuel champ gender/civility. Jamais deviné d'après le prénom.
  const GENDER_NAME = /sexe|genre|civilit|gender|^titre$/i;
  function genderOf(answer) {
    const a = String(answer || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase().replace(/\./g, '');
    if (!a) return null;
    if (/^(f|femme|feminin|female|woman|mme|madame|mlle|mademoiselle|fille)\b/.test(a)) return 'F';
    if (/^(h|homme|masculin|male|man|m|mr|monsieur|garcon)\b/.test(a)) return 'H';
    return null;
  }
  function findGender(item, genderField) {
    const fields = item.customFields || [];
    if (genderField) {
      const f = fields.find(f => (f.name || '').toLowerCase().includes(genderField.toLowerCase()));
      return f ? genderOf(f.answer) : null;
    }
    for (const f of fields) if (GENDER_NAME.test(f.name || '')) { const g = genderOf(f.answer); if (g) return g; }
    for (const p of [item.user, item.payer]) {
      for (const k of ['gender', 'sex', 'civility', 'title']) { const g = p && genderOf(p[k]); if (g) return g; }
    }
    return null;
  }

  // ---------- Adresse mail (pour demander une nouvelle photo) ----------
  // Format volontairement strict : l'adresse est placée dans un lien mailto:, donc aucun caractère spécial
  // (? & % espace virgule…) ne doit pouvoir y glisser un autre destinataire ou un autre texte.
  const validEmail = e => typeof e === 'string' && e.length <= 254 && /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(e);
  // adresse de l'adhérent : une réponse du formulaire (champ « mail » / « courriel »), sinon l'adresse de la personne qui a payé
  // (other = true si ce payeur n'est pas l'adhérent lui-même, par exemple un parent)
  function findEmail(item) {
    const fields = item.customFields || [];
    const f = fields.find(f => /mail|courriel/i.test(f.name || '') && validEmail(String(f.answer || '').trim()));
    if (f) return { email: String(f.answer).trim(), other: false };
    const u = item.user || {}, pay = item.payer || {};
    for (const c of [u.email, pay.email]) if (validEmail(String(c || '').trim())) {
      const same = norm(u.firstName || '') === norm(pay.firstName || '') && norm(u.lastName || '') === norm(pay.lastName || '');
      return { email: String(c).trim(), other: c === pay.email && !same && !!(pay.firstName || pay.lastName) };
    }
    return { email: '', other: false };
  }
  // remplace {prenom} et {nom} par ceux de l'adhérent
  const fillMail = (member, s) => String(s || '').replace(/\{pr[eé]nom\}/gi, () => member.firstName || '').replace(/\{nom\}/gi, () => member.lastName || '');
  // lien mailto: avec le message prêt à envoyer ; null si l'adresse n'est pas valide
  function mailtoUrl(member, subject, body) {
    if (!member || !validEmail(member.email)) return null;
    const enc = s => encodeURIComponent(fillMail(member, s).replace(/\r?\n/g, '\r\n'));
    return `mailto:${member.email}?subject=${enc(subject)}&body=${enc(body)}`;
  }
  // Qui recevra la demande de photo : sans aucune photo (ni HelloAsso, ni choisie à la main), non retiré du trombinoscope,
  // avec une adresse valide, et jamais déjà sollicité. Le décompte des écartés sert à expliquer la liste.
  function photoRequestCandidates(members, { custom = {}, hidden = {}, asked = {} } = {}) {
    const candidates = [], skipped = { sansAdresse: 0, dejaDemande: 0 };
    for (const m of members || []) {
      if (hidden[m.key] || m.photo || custom[m.key]) continue;
      if (asked[m.key]) { skipped.dejaDemande++; continue; }
      if (!validEmail(m.email)) { skipped.sansAdresse++; continue; }
      candidates.push({ key: m.key, firstName: m.firstName, lastName: m.lastName, email: m.email, emailOther: !!m.emailOther });
    }
    return { candidates, skipped };
  }

  // minuscules, sans accents, tirets/espaces normalisés : sert à repérer les doublons de noms
  const norm =s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  function campaignLabel(item) {
    const o = item.order || {};
    return o.formName || item.formName || o.formSlug || item.formSlug || item.name || '';
  }
  function toMember(item, cfg) {
    const u = item.user || {}, pay = item.payer || {};
    const first = (u.firstName || pay.firstName || '').trim();
    const last = (u.lastName || pay.lastName || '').trim();
    const mail = findEmail(item);
    return {
      id: item.id,
      email: mail.email,            // '' si HelloAsso n'en donne pas
      emailOther: mail.other,       // vrai si c'est l'adresse d'un payeur différent de l'adhérent

      key: norm(first) + '|' + norm(last),
      firstName: first,
      lastName: last,
      date: (item.order && item.order.date) || null,
      photo: findPhoto(item, cfg.photoField),
      gender: findGender(item, cfg.genderField),   // 'F', 'H' ou null (inconnu)
    };
  }

  // transforme la liste brute HelloAsso en liste d'adhérents (filtres, doublons, tri)
  function buildMembers(items, cfg) {
    const alive = items.filter(i => i.state !== 'Canceled' && i.state !== 'Refunded' && i.state !== 'Refused' && i.type !== 'Donation');
    // formulaires présents sur HelloAsso (pour aider au diagnostic)
    const forms = {};
    for (const i of alive) { const l = campaignLabel(i) || '(sans nom)'; forms[l] = (forms[l] || 0) + 1; }
    // on ne garde que les adhésions (pas les dons ni les autres types d'articles)
    const kept = alive.filter(i => !i.type || i.type === 'Membership');
    // montant payé (HelloAsso donne les montants en centimes) : on ne garde que les montants demandés
    const wanted = String(cfg.amounts || '').split(/[;,\s]+/).map(Number).filter(n => n > 0);
    const euros = i => typeof i.amount === 'number' ? i.amount / 100 : null;
    const amounts = {};   // répartition des montants vus (pour aider à régler le filtre)
    for (const i of kept) { const e = euros(i); const k = e === null ? '(inconnu)' : e + ' €'; amounts[k] = (amounts[k] || 0) + 1; }
    const priced = wanted.length ? kept.filter(i => { const e = euros(i); return e !== null && wanted.some(w => Math.abs(w - e) < 0.005); }) : kept;
    let members = priced.map(i => toMember(i, cfg)).filter(m => m.firstName || m.lastName);
    if (cfg.since) members = members.filter(m => m.date && m.date.slice(0, 10) >= cfg.since);
    // doublons : une personne = une carte. Une adhésion AVEC photo l'emporte toujours sur une sans photo ;
    // à photo égale, la plus récente gagne.
    const better = (a, b) => (!!a.photo !== !!b.photo) ? !!a.photo : (a.date || '') > (b.date || '');
    const byKey = new Map(), genderByKey = new Map(), mailByKey = new Map();
    for (const m of members) {
      const prev = byKey.get(m.key);
      if (!prev || better(m, prev)) byKey.set(m.key, m);
      if (m.gender && !genderByKey.has(m.key)) genderByKey.set(m.key, m.gender);   // sexe connu sur une autre adhésion
      if (m.email && (!mailByKey.has(m.key) || !m.emailOther && mailByKey.get(m.key).emailOther)) mailByKey.set(m.key, m);   // adresse connue sur une autre adhésion
    }
    for (const [k, m] of byKey) {
      if (!m.gender && genderByKey.has(k)) byKey.set(k, { ...byKey.get(k), gender: genderByKey.get(k) });
      if (!m.email && mailByKey.has(k)) byKey.set(k, { ...byKey.get(k), email: mailByKey.get(k).email, emailOther: mailByKey.get(k).emailOther });
    }
    const list = [...byKey.values()].sort((a, b) => a.lastName.localeCompare(b.lastName, 'fr') || a.firstName.localeCompare(b.firstName, 'fr'));
    return { members: list, forms, amounts, total: alive.length, matched: kept.length, priced: priced.length };
  }

  // ---------- Client de l'API HelloAsso ----------
  // http(url, { method, headers, body }) doit renvoyer une promesse de { ok, status, json() } (comme fetch)
  function createClient({ http, api = DEFAULT_API }) {
    let token = null, tokenExp = 0;

    async function getToken(cfg) {
      if (token && Date.now() < tokenExp - 30000) return token;
      if (!cfg.clientId || !cfg.clientSecret) throw new Error('Identifiants API manquants (onglet Réglages).');
      const body = new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'client_credentials' }).toString();
      const r = await http(api + '/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
      if (!r.ok) throw new Error('Authentification HelloAsso refusée (' + r.status + '). Vérifiez client_id / client_secret.');
      const j = await r.json();
      token = j.access_token;
      tokenExp = Date.now() + (j.expires_in || 1800) * 1000;
      return token;
    }

    async function apiGet(cfg, url) {
      const t = await getToken(cfg);
      const r = await http(url, { method: 'GET', headers: { Authorization: 'Bearer ' + t } });
      if (r.status === 401) token = null;
      if (!r.ok) throw new Error('API HelloAsso ' + r.status + ' sur ' + url.replace(api, ''));
      return r.json();
    }

    async function fetchItems(cfg) {
      if (!cfg.organizationSlug) throw new Error('Slug de l\'organisation manquant (onglet Réglages).');
      const e = encodeURIComponent, org = `${api}/v5/organizations/${e(cfg.organizationSlug)}`;
      const base = cfg.formType && cfg.formSlug ? `${org}/forms/${e(cfg.formType)}/${e(cfg.formSlug)}/items` : `${org}/items`;
      const all = [];
      let page = null;
      for (let i = 0; i < 200; i++) {
        const p = new URLSearchParams({ pageSize: '100', withDetails: 'true' });
        if (page) p.set('continuationToken', page);
        const j = await apiGet(cfg, base + '?' + p);
        all.push(...(j.data || []));
        page = j.pagination && j.pagination.continuationToken;
        if (!j.data || j.data.length === 0 || !page) break;
      }
      return all;
    }

    return {
      getToken,
      resetToken() { token = null; },
      async members(cfg) { return buildMembers(await fetchItems(cfg), cfg); },
      async test(cfg) {
        const o = await apiGet(cfg, `${api}/v5/organizations/${encodeURIComponent(cfg.organizationSlug)}`);
        return { ok: true, name: o.name || cfg.organizationSlug };
      },
      async debug(cfg) {
        const items = await fetchItems(cfg);
        const photos = items.map(i => findPhoto(i, cfg.photoField)).filter(Boolean);
        const genders = items.map(i => findGender(i, cfg.genderField));
        const champsPossibles = [...new Set(items.flatMap(i => (i.customFields || []).map(f => f.name)).filter(Boolean))];
        return {
          total: items.length, avecPhoto: photos.length, exemplesPhoto: photos.slice(0, 3),
          avecEmail: items.filter(i => findEmail(i).email).length,
          sexe: { femmes: genders.filter(g => g === 'F').length, hommes: genders.filter(g => g === 'H').length,
                  inconnu: genders.filter(g => !g).length, champsDuFormulaire: champsPossibles },
          premier: items[0] || null,
        };
      },
      // le jeton ne doit accompagner que les appels à HelloAsso (jamais une photo hébergée ailleurs)
      tokenAllowed: u => tokenAllowed(u, api),
    };
  }

  return { DEFAULT_API, DEFAULT_CONFIG, SECRET_MASK, isStr, mergeConfig, publicConfig, photoUrl, imageType, photoType, tokenAllowed, MAX_PHOTO, MAX_CUSTOM_PHOTO, validCustomPhoto, validEmail, findEmail, fillMail, mailtoUrl, photoRequestCandidates, findPhoto, findGender, genderOf, buildMembers, createClient };
});
