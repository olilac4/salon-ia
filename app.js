// Salon IA pour téléphone : tout se passe dans le navigateur, sans serveur.
// Les messages vont directement à OpenRouter (et à Google si vous ajoutez une clé Gemini).
(() => {
const $ = (s, r = document) => r.querySelector(s);
const main = $('#main'), dialog = $('#dialog');
const S = { agents: [], rooms: [] };
let view = 'home', room = null, running = null, catalog = null, quota = null;

const OPENROUTER = 'https://openrouter.ai/api/v1', GOOGLE = 'https://generativelanguage.googleapis.com/v1beta/openai';
const FREE_ROUTER = 'openrouter/free'; // choisi par OpenRouter parmi les modèles gratuits, si le modèle voulu est saturé
const textOnly = (m) => { const o = m.architecture?.output_modalities; return !o || (o.length === 1 && o[0] === 'text'); };
const isFree = (m) => Number(m.pricing?.prompt) === 0 && Number(m.pricing?.completion) === 0;

// Pour chaque IA : premier motif qui correspond dans la liste du moment, puis modèle le plus récent.
const FREE_TEAM = [
  { name: 'GLM', color: 0, match: [/^~z-ai\/glm-latest:free$/, /^z-ai\/glm-.*:free$/] },
  { name: 'Gemma', color: 2, match: [/^google\/gemma-.*-31b.*:free$/, /^google\/gemma-.*:free$/] },
  { name: 'Nemotron', color: 6, match: [/^nvidia\/nemotron-.*ultra.*:free$/, /^nvidia\/nemotron-.*super.*:free$/, /^nvidia\/nemotron-.*:free$/] },
  { name: 'IA surprise', color: 3, spare: true, match: [/^openrouter\/free$/] },
];
const PAID_TEAM = [
  { name: 'ChatGPT', color: 2, match: [/^~openai\/gpt-(sol-)?latest$/, /^openai\/gpt-[\d.]+-sol$/, /^openai\/gpt-\d+(\.\d+)?$/] },
  { name: 'Gemini', color: 0, match: [/^~google\/gemini-pro-latest$/, /^google\/gemini-[\d.]+-pro/, /^google\/gemini-\d/] },
  { name: 'Muse', color: 4, match: [/^~meta\/muse-(spark-|wonder-)?latest$/, /^meta\/muse-(spark|wonder)(-[\d.]+)?$/, /^meta\/muse-/] },
  { name: 'Claude', color: 3, match: [/^~anthropic\/claude-opus-latest$/, /^anthropic\/claude-opus-[\d.]+$/, /^anthropic\/claude-/] },
];
function pick(team, models) {
  const chat = models.filter(textOnly);
  const found = team.map((t) => {
    for (const re of t.match) { const best = chat.filter((m) => re.test(m.id)).sort((a, b) => (b.created ?? 0) - (a.created ?? 0))[0]; if (best) return { ...t, model: best.id }; }
    return { ...t, model: null };
  });
  // L'IA de réserve ne sert que si une des autres manque.
  return found.every((t) => t.spare || t.model) ? found.filter((t) => !t.spare) : found;
}

// h('div', {class:'x', onclick}, enfants…) : tout texte passe par textContent, jamais innerHTML.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((k) => k != null && k !== false));
  return el;
}
let toastTimer;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.className = 'on'; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ''), 5000); }

const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e?.message ?? 'Une erreur est survenue.'); } };
const disc = (name, color) => h('span', { class: 'disc' + (color != null ? ' c' + color : ''), 'aria-hidden': 'true' }, [...name][0].toUpperCase());
const uid = () => crypto.randomUUID();

// --- Données gardées sur cet appareil ---
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('salon:' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('salon:' + k, JSON.stringify(v)); } catch { toast('Mémoire pleine : supprimez un ancien salon pour continuer à enregistrer.'); } },
  drop(k) { try { localStorage.removeItem('salon:' + k); } catch { /* stockage refusé */ } },
};
const saveAgents = () => store.set('agents', S.agents);
const saveRooms = () => store.set('rooms', S.rooms.map(({ messages, ...r }) => r));
const saveMessages = (r) => store.set('m:' + r.id, r.messages.filter((m) => !running?.live.has(m)));
const keyFor = (provider) => store.get('key:' + provider, '');

// --- Fournisseurs ---
class Failure extends Error { constructor(message, fatal) { super(message); this.fatal = fatal; } }
function explain(status, detail, provider) {
  if (status === 401) return new Failure(`Votre connexion à ${provider === 'google' ? 'Google' : 'OpenRouter'} n’est plus valable. Reconnectez-vous dans Connexion.`, true);
  if (status === 402) return new Failure('Crédit OpenRouter insuffisant pour cette IA.');
  if (status === 429 && /per-day|per day|daily/i.test(detail)) return new Failure('Limite gratuite du jour atteinte. Elle se remet à zéro pendant la nuit.', provider !== 'google');
  if (status === 429) return new Failure('Cette IA est trop demandée en ce moment. Réessayez dans une minute.');
  if (status === 404 && /data policy|privacy/i.test(detail)) return new Failure('Vos réglages OpenRouter bloquent les modèles gratuits. Autorisez-les sur openrouter.ai/settings/privacy.', true);
  if (status === 404) return new Failure('Ce modèle n’est plus proposé. Modifiez l’agent pour en choisir un autre.');
  if (status >= 500) return new Failure('Cette IA est momentanément en panne.');
  return new Failure(`Requête refusée (${status}). ${String(detail).slice(0, 200)}`);
}
async function call(provider, path, { body, signal } = {}) {
  const key = keyFor(provider);
  let res;
  try { res = await fetch((provider === 'google' ? GOOGLE : OPENROUTER) + path, { method: body ? 'POST' : 'GET', signal, headers: { ...(body && { 'content-type': 'application/json' }), ...(key && { authorization: 'Bearer ' + key }) }, body: body && JSON.stringify(body) }); }
  catch (e) { if (e.name === 'AbortError') throw e; throw new Failure('Connexion impossible. Vérifiez votre accès Internet.'); }
  if (!res.ok) {
    const raw = await res.text(); let detail = raw;
    try { const j = JSON.parse(raw), e = (Array.isArray(j) ? j[0] : j).error; detail = [e?.message, e?.metadata?.raw].filter(Boolean).join(' '); } catch { /* pas du JSON */ }
    throw explain(res.status === 400 && /api key/i.test(detail) ? 401 : res.status, detail, provider);
  }
  return res;
}
const models = async () => (catalog ??= (await (await call('openrouter', '/models')).json()).data ?? []);
async function refreshQuota() {
  if (!keyFor('openrouter')) return;
  try { quota = (await (await call('openrouter', '/key')).json()).data?.free_model_daily_requests ?? null; } catch { quota = null; }
  const el = $('#quota'); if (el) el.textContent = quotaText();
}
const quotaText = () => (quota && Number.isFinite(quota.remaining) && room?.agentIds.some((id) => S.agents.find((a) => a.id === id)?.free) ? `${quota.remaining} réponses gratuites restantes aujourd’hui` : '');

async function reply(agent, messages, signal, onText) {
  const google = agent.provider === 'google';
  const body = { model: agent.model, stream: true, messages, ...(!google && { max_tokens: 8000 }) };
  // Un agent gratuit ne bascule que vers le routeur gratuit : jamais de dépense.
  if (agent.free && !google && agent.model !== FREE_ROUTER) { delete body.model; body.models = [agent.model, FREE_ROUTER]; }
  const res = await call(google ? 'google' : 'openrouter', '/chat/completions', { body, signal });
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '', text = '', served = '', cut = false;
  const eat = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim(); if (!data || data === '[DONE]') return;
    const j = JSON.parse(data);
    if (j.error) throw explain(Number(j.error.code) || 500, j.error.message ?? '', agent.provider);
    if (j.model) served = j.model;
    const c = j.choices?.[0];
    if (typeof c?.delta?.content === 'string' && c.delta.content) { text += c.delta.content; onText(text); }
    if (c?.finish_reason === 'length') cut = true;
  };
  try {
    for (;;) { const { done, value } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); const lines = buf.split(/\r?\n/); buf = lines.pop(); lines.forEach(eat); }
    eat(buf);
  } catch (e) { if (e.name === 'AbortError' || e instanceof Failure) throw e; throw new Failure('Connexion interrompue pendant la réponse.'); }
  if (!text.trim()) throw new Failure('Cette IA n’a renvoyé aucun texte.');
  return { served, cut };
}

// --- Connexion OpenRouter en un bouton (OAuth PKCE) ---
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function connect() {
  const verifier = b64(crypto.getRandomValues(new Uint8Array(32)));
  store.set('verifier', verifier); // pas sessionStorage : iOS peut revenir dans une autre vue
  const challenge = b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  location.href = 'https://openrouter.ai/auth?' + new URLSearchParams({ callback_url: location.origin + location.pathname, code_challenge: challenge, code_challenge_method: 'S256', key_label: 'Salon IA', limit: '5' });
}
async function finishConnect() {
  const code = new URLSearchParams(location.search).get('code'); if (!code) return;
  history.replaceState(null, '', location.pathname);
  const verifier = store.get('verifier', ''); store.drop('verifier');
  if (!verifier) return toast('Connexion non terminée. Touchez à nouveau « Se connecter ».');
  const res = await call('openrouter', '/auth/keys', { body: { code, code_verifier: verifier, code_challenge_method: 'S256' } });
  const { key } = await res.json(); if (!key) throw new Failure('OpenRouter n’a pas renvoyé de clé.');
  store.set('key:openrouter', key); toast('Connecté à OpenRouter.');
}

// --- Mise en forme du texte (sous-ensemble de Markdown) ---
function inline(text) {
  const out = []; const re = /(`[^`\n]+`)|(\*\*[^\n]+?\*\*)|(\*[^\s*][^*\n]*\*)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    out.push(text.slice(last, m.index));
    if (m[1]) out.push(h('code', {}, m[1].slice(1, -1)));
    else if (m[2]) out.push(h('strong', {}, m[2].slice(2, -2)));
    else if (m[3]) out.push(h('em', {}, m[3].slice(1, -1)));
    else out.push(h('a', { href: m[5], target: '_blank', rel: 'noopener noreferrer' }, m[4]));
    last = re.lastIndex;
  }
  return [...out, text.slice(last)];
}
function markdown(src) {
  const lines = src.split('\n'), out = []; let i = 0, para = [];
  const flush = () => { if (para.length) out.push(h('p', {}, para.flatMap((l, n) => (n ? [h('br'), ...inline(l)] : inline(l))))); para = []; };
  const LIST = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/;
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  while (i < lines.length) {
    const l = lines[i]; let m;
    if (/^\s*```/.test(l)) {
      flush(); const code = []; i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      i++; out.push(h('pre', {}, h('code', {}, code.join('\n')))); continue;
    }
    if (l.trim().startsWith('|') && /^\s*\|?[\s:|-]*-[\s:|-]*$/.test(lines[i + 1] ?? '')) {
      flush(); const head = cells(l), body = []; i += 2;
      while (i < lines.length && lines[i].trim().startsWith('|')) body.push(cells(lines[i++]));
      out.push(h('div', { class: 'tablewrap' }, h('table', {}, h('tr', {}, head.map((c) => h('th', {}, inline(c)))), body.map((r) => h('tr', {}, r.map((c) => h('td', {}, inline(c)))))))); continue;
    }
    if ((m = l.match(/^#{1,6}\s+(.*)$/))) { flush(); out.push(h('h3', {}, inline(m[1]))); }
    else if (/^\s*(---+|\*\*\*+)\s*$/.test(l)) { flush(); out.push(h('hr')); }
    else if (l.startsWith('>')) {
      flush(); const q = [];
      while (i < lines.length && lines[i].startsWith('>')) q.push(lines[i++].replace(/^>\s?/, ''));
      out.push(h('blockquote', {}, inline(q.join(' ')))); continue;
    }
    else if ((m = l.match(LIST))) {
      flush(); const ordered = !!m[1], start = m[1], items = [];
      while (i < lines.length && (m = lines[i].match(LIST)) && !!m[1] === ordered) { items.push(h('li', {}, inline(m[2]))); i++; }
      out.push(h(ordered ? 'ol' : 'ul', ordered ? { start } : {}, items)); continue;
    }
    else if (!l.trim()) flush();
    else para.push(l);
    i++;
  }
  flush(); return out;
}

// Construit ce que chaque agent « voit » de la conversation.
function systemPrompt(agent, others, userName = 'Utilisateur') {
  return [
    `Tu es ${agent.name}, un participant d'un salon de discussion.`,
    agent.instructions?.trim(),
    others.length ? `Autres agents présents : ${others.map((a) => a.name).join(', ')}. L'humain s'appelle « ${userName} ».` : '',
    `Chaque message des autres commence par le nom de son auteur entre crochets. Réponds en ton nom uniquement, sans écrire ton nom entre crochets et sans parler à la place des autres. Si un autre agent a déjà répondu, réagis à ses arguments, interpelle-le par son nom et fais avancer la discussion plutôt que de répéter. Reste concis. Réponds dans la langue de l'humain.`,
  ].filter(Boolean).join('\n\n');
}

function transcriptFor(agentId, messages) {
  const out = [];
  const push = (role, content) => {
    const last = out.at(-1);
    if (last?.role === role) last.content += '\n\n' + content;
    else out.push({ role, content });
  };
  for (const m of messages) {
    if (m.error || !m.text.trim()) continue;
    if (m.agentId === agentId) push('assistant', m.text);
    else push('user', `[${m.author}] ${m.text}`);
  }
  if (out[0]?.role !== 'user') out.unshift({ role: 'user', content: '[Salon] La discussion commence.' });
  if (out.at(-1).role !== 'user') out.push({ role: 'user', content: '[Salon] Poursuis la discussion.' });
  return out;
}

// « @Nom » limite la réponse aux agents cités (noms les plus longs d'abord).
function mentioned(text, agents) {
  let rest = text.toLowerCase();
  const hit = new Set();
  for (const a of [...agents].sort((x, y) => y.name.length - x.name.length)) {
    const tag = '@' + a.name.toLowerCase();
    let i = rest.indexOf(tag), found = false;
    while (i !== -1) {
      if (!/[\p{L}\p{N}_]/u.test(rest[i + tag.length] ?? '')) { found = true; rest = rest.slice(0, i) + ' ' + rest.slice(i + tag.length); i = rest.indexOf(tag, i); }
      else i = rest.indexOf(tag, i + 1);
    }
    if (found) hit.add(a.id);
  }
  return agents.filter((a) => hit.has(a.id));
}

// Une question très longue dépasserait la limite des IA : on retire alors les messages les plus anciens, et on le signale.
const MAX_BYTES = 200000, bytes = (s) => new TextEncoder().encode(s).length;
function contextFor(agent, others, history) {
  let list = history.filter((m) => !m.error && m.text.trim());
  const rules = systemPrompt(agent, others);
  let total = bytes(rules) + list.reduce((n, m) => n + bytes(m.text) + 60, 0), cut = false;
  while (total > MAX_BYTES && list.length > 1) { total -= bytes(list[0].text) + 60; list = list.slice(1); cut = true; }
  return { rules, turns: transcriptFor(agent.id, list), cut };
}

// --- Navigation ---
function renderSide() {
  $('#nAgents').textContent = S.agents.length || '';
  $('#rooms').replaceChildren(...S.rooms.map((r) => h('button', { onclick: guard(() => openRoom(r)), 'aria-current': view === 'room' && room === r && 'page', title: r.name }, h('b', {}, r.name))));
  for (const b of document.querySelectorAll('[data-view]')) b.dataset.view === view ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current');
}
const menuBtn = () => h('button', { class: 'menu', 'aria-label': 'Ouvrir le menu', onclick: () => document.body.classList.add('nav') }, 'Menu');
function go(v) {
  view = v; if (v !== 'room') room = null;
  document.body.classList.remove('nav');
  renderSide();
  ({ home: renderHome, agents: renderAgents, account: renderAccount, room: renderRoom })[v]();
}
const rerender = () => { const draft = $('#text')?.value; go(view); if (draft && $('#text')) $('#text').value = draft; };
function openRoom(r) { r.messages ??= store.get('m:' + r.id, []); room = r; go('room'); refreshQuota(); }
function createRoom(agentIds, rounds = 2) {
  const r = { id: uid(), name: 'Nouveau salon', agentIds, mode: 'sequential', rounds, at: Date.now(), messages: [] };
  S.rooms.unshift(r); saveRooms(); openRoom(r); $('#text').focus();
}
function newRoom() {
  if (!S.agents.length) { go('home'); return toast('Choisissez d’abord une équipe.'); }
  createRoom(room ? [...room.agentIds] : S.rooms[0] ? [...S.rooms[0].agentIds] : S.agents.slice(0, 4).map((a) => a.id));
}
function addAgent(a) {
  const same = S.agents.find((x) => x.model === a.model && x.provider === a.provider && !x.instructions); if (same) return same;
  let name = a.name; for (let i = 2; S.agents.some((x) => x.name.toLowerCase() === name.toLowerCase()); i++) name = `${a.name} ${i}`;
  const agent = { id: uid(), instructions: '', ...a, name }; S.agents.push(agent); saveAgents(); return agent;
}
const makeTeam = guard(async (free) => {
  const team = pick(free ? FREE_TEAM : PAID_TEAM, (await models()).filter((m) => !free || isFree(m))), found = team.filter((t) => t.model);
  if (!found.length) throw new Failure('Aucune IA disponible pour le moment.');
  const agents = found.map((t) => addAgent({ name: t.name, color: t.color, model: t.model, provider: 'openrouter', free }));
  if (free && keyFor('google')) agents.unshift(await geminiAgent());
  createRoom(agents.map((a) => a.id), free ? 2 : 3);
  const missing = team.filter((t) => !t.model && !t.spare).map((t) => t.name);
  if (missing.length) toast('Indisponible en ce moment : ' + missing.join(', ') + '.');
});
async function geminiAgent() {
  const ids = ((await (await call('google', '/models')).json()).data ?? []).map((m) => String(m.id).replace(/^models\//, ''));
  // Les Flash-Lite ont le quota gratuit quotidien le plus généreux.
  const byVersion = (a, b) => parseFloat(b.slice(7)) - parseFloat(a.slice(7));
  const model = ['gemini-flash-lite-latest', 'gemini-flash-latest'].find((m) => ids.includes(m)) ?? ids.filter((m) => /^gemini-[\d.]+-flash(-lite)?$/.test(m)).sort(byVersion)[0];
  if (!model) throw new Failure('Aucun modèle Gemini gratuit trouvé avec cette clé.');
  return addAgent({ name: 'Gemini', color: 4, model, provider: 'google', free: true });
}

// --- Accueil ---
const page = (...kids) => main.replaceChildren(h('div', { class: 'bar menu' }, menuBtn()), h('div', { class: 'page' }, ...kids));
const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
const step = (title, text, button) => h('li', {}, h('div', {}, h('strong', {}, title), h('p', {}, text)), button);
function renderHome() {
  const on = !!keyFor('openrouter');
  page(h('div', { class: 'welcome' }, h('h1', {}, on ? 'Qui invitez-vous ?' : 'Plusieurs IA qui discutent entre elles'),
    on ? h('ol', {},
      step('Équipe gratuite', 'GLM, Gemma (Google) et Nemotron (NVIDIA). Aucun paiement.', h('button', { class: 'primary', onclick: () => makeTeam(true) }, 'Inviter')),
      step('ChatGPT, Gemini, Muse et Claude', 'Payant à l’usage, sur votre crédit OpenRouter.', h('button', { onclick: () => makeTeam(false) }, 'Inviter')),
      !keyFor('google') && step('Le vrai Gemini, gratuit', 'Avec une clé gratuite de Google.', h('button', { onclick: googleDialog }, 'Ajouter')))
      : [h('ol', {}, step('Un compte OpenRouter gratuit', 'Il donne accès aux IA. Aucune carte bancaire pour l’équipe gratuite.', h('button', { class: 'primary', onclick: guard(connect) }, 'Se connecter'))),
        h('p', {}, h('button', { onclick: keyDialog }, 'J’ai déjà une clé'))],
    h('p', {}, 'Vos conversations restent sur cet appareil et ne sont envoyées qu’aux IA invitées. Les IA gratuites peuvent les conserver pour s’améliorer : n’y écrivez rien de confidentiel.')));
}
function keyDialog() {
  openDialog('Clé OpenRouter', [h('p', {}, link('https://openrouter.ai/keys', 'Créer une clé sur openrouter.ai')), h('label', {}, 'Clé', h('input', { name: 'key', type: 'password', required: true, autocomplete: 'off', placeholder: 'sk-or-…' }))], {
    onsave: (v) => tryKey('openrouter', v.key.trim(), '/key', () => go('home')) });
}
function googleDialog() {
  openDialog('Ajouter Gemini gratuitement', [h('p', {}, 'Créez une clé gratuite chez Google, sans activer la facturation, puis collez-la ici.'), h('p', {}, link('https://aistudio.google.com/apikey', 'Créer une clé sur Google AI Studio')),
    h('label', {}, 'Clé Google', h('input', { name: 'key', type: 'password', required: true, autocomplete: 'off' }))], {
    onsave: (v) => tryKey('google', v.key.trim(), '/models', async () => { const a = await geminiAgent(); if (view === 'room') { if (!room.agentIds.includes(a.id)) room.agentIds.push(a.id); saveRooms(); } rerender(); toast('Gemini est prêt.'); }) });
}
async function tryKey(provider, key, path, then) {
  const old = keyFor(provider); store.set('key:' + provider, key);
  try { await call(provider, path); await then(); }
  catch (e) { old ? store.set('key:' + provider, old) : store.drop('key:' + provider); throw e.fatal ? new Failure('Cette clé est refusée. Vérifiez que vous l’avez copiée en entier.') : e; }
}
function renderAccount() {
  const row = (provider, title, text, add) => { const on = !!keyFor(provider); return h('div', { class: 'row' }, h('div', {}, h('strong', {}, title), h('p', { class: on ? 'ok' : '' }, on ? 'Connecté' : text)),
    on ? h('button', { onclick: () => { store.drop('key:' + provider); go('account'); } }, 'Déconnecter') : h('button', { class: 'primary', onclick: add }, 'Connecter')); };
  page(h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Connexion'), h('p', {}, 'Vos clés restent sur cet appareil.'))),
    h('div', { class: 'list' }, row('openrouter', 'OpenRouter', 'Donne accès à toutes les IA.', guard(connect)), row('google', 'Google (Gemini gratuit)', 'Facultatif.', googleDialog)));
}

// --- Agents ---
function renderAgents() {
  main.replaceChildren(h('div', { class: 'bar menu' }, menuBtn()), h('div', { class: 'page' },
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Agents'), h('p', {}, 'Chaque agent associe une IA à un rôle.')), h('div', { class: 'opts' }, h('button', { onclick: () => go('home') }, 'Inviter une équipe'), h('button', { class: 'primary', onclick: () => editAgent() }, 'Créer un agent'))),
    h('div', { class: 'list' }, S.agents.length ? S.agents.map((a) => h('div', { class: 'row' }, disc(a.name, a.color),
      h('div', {}, h('strong', {}, a.name), h('p', {}, a.model + (a.free ? ' · gratuit' : ' · payant'))),
      h('button', { onclick: () => editAgent(a), 'aria-label': 'Modifier ' + a.name }, 'Modifier'))) : h('div', { class: 'empty' }, 'Aucun agent pour l’instant.'))));
}
function openDialog(title, fields, { onsave, ondelete, deleteText }) {
  const err = h('p', { class: 'err', role: 'alert' });
  const submit = h('button', { class: 'primary', type: 'submit' }, 'Enregistrer');
  let armed = false;
  const del = ondelete && h('button', { type: 'button', class: 'danger', onclick: async () => {
    if (!armed) { armed = true; del.textContent = deleteText; return; }
    try { await ondelete(); dialog.close(); } catch (e) { err.textContent = e.message; }
  } }, 'Supprimer');
  const form = h('form', { class: 'f', onsubmit: async (e) => {
    e.preventDefault(); submit.disabled = true; err.textContent = '';
    try { await onsave(Object.fromEntries(new FormData(form))); dialog.close(); } catch (x) { err.textContent = x.message; }
    submit.disabled = false;
  } }, h('h2', { id: 'dlgTitle' }, title), fields, err, h('div', { class: 'actions' }, del, h('button', { type: 'button', onclick: () => dialog.close() }, 'Annuler'), submit));
  dialog.replaceChildren(form); dialog.showModal();
}

function editAgent(a) {
  if (running) return toast('Attendez la fin de la réponse en cours.');
  if (!keyFor('openrouter')) { go('home'); return toast('Connectez-vous d’abord.'); }
  const google = a?.provider === 'google';
  const hint = h('small', {}, 'Chargement des modèles…'), list = h('datalist', { id: 'models' });
  const onlyFree = h('input', { type: 'checkbox', checked: a ? a.free : true, disabled: google, onchange: () => fill() });
  const model = h('input', { name: 'model', required: true, list: 'models', autocomplete: 'off', value: a?.model ?? '', readonly: google });
  let known = [];
  const fill = () => {
    const shown = known.filter((m) => textOnly(m) && (!onlyFree.checked || isFree(m))).sort((x, y) => (y.created ?? 0) - (x.created ?? 0));
    list.replaceChildren(...shown.map((m) => h('option', { value: m.id }, m.name)));
    if (!shown.some((m) => m.id === model.value)) model.value = '';
    hint.textContent = `${shown.length} modèles. Touchez le champ et tapez un nom : gemma, gpt, muse…`;
  };
  if (google) hint.textContent = 'Gemini, avec votre clé Google.';
  else models().then((m) => { known = m; fill(); }).catch((e) => { hint.textContent = e.message; });
  const color = a?.color ?? Math.max(0, [0, 1, 2, 3, 4, 5, 6, 7].findIndex((i) => !S.agents.some((x) => x.color === i)));
  const names = ['Bleu', 'Rose', 'Vert', 'Orange', 'Violet', 'Turquoise', 'Olive', 'Brique'];
  openDialog(a ? 'Modifier l’agent' : 'Créer un agent', [
    h('label', {}, 'Nom', h('input', { name: 'name', required: true, maxlength: 40, value: a?.name ?? '', autocomplete: 'off', placeholder: 'Ex. Relecteur' })),
    !google && h('label', { class: 'check' }, onlyFree, 'Modèles gratuits seulement'), h('label', {}, 'Modèle', model, hint), list,
    h('label', {}, 'Rôle et consignes', h('textarea', { name: 'instructions', rows: 6, maxlength: 20000, placeholder: 'Ex. Tu es avocat en droit du travail. Réponds en citant les articles utiles.' }, a?.instructions ?? '')),
    h('fieldset', {}, h('span', {}, 'Couleur'), h('div', { class: 'swatches' }, names.map((n, i) => h('input', { type: 'radio', name: 'color', value: i, class: 'c' + i, checked: i === color, 'aria-label': n })))),
  ], {
    onsave: async (v) => {
      const name = v.name.trim();
      if (!name) throw new Error('Donnez un nom à l’agent.');
      if (S.agents.some((x) => x !== a && x.name.toLowerCase() === name.toLowerCase())) throw new Error('Un agent porte déjà ce nom.');
      const info = known.find((m) => m.id === v.model);
      if (!google && !info) throw new Error('Choisissez un modèle dans la liste.');
      const next = Object.assign(a ?? { id: uid(), provider: 'openrouter' }, { name, model: v.model, free: google || isFree(info), instructions: v.instructions, color: Number(v.color) });
      if (!a) { S.agents.push(next); if (view === 'room') { room.agentIds.push(next.id); saveRooms(); } }
      saveAgents(); rerender();
    },
    ondelete: a && (async () => {
      S.agents.splice(S.agents.indexOf(a), 1); saveAgents();
      for (const r of S.rooms) if (r.agentIds.includes(a.id)) { r.agentIds = r.agentIds.filter((x) => x !== a.id); }
      saveRooms();
      rerender();
    }), deleteText: 'Confirmer la suppression',
  });
}

// --- Salon ---
function messageEl(m) {
  if (!m.agentId) return h('div', { class: 'msg me' }, h('div', { class: 'body' }, m.text));
  const live = running?.live.has(m);
  return h('article', { class: 'msg c' + m.color, id: 'm-' + m.id }, disc(m.author, m.color), h('div', {},
    h('div', { class: 'who' }, m.author, h('small', {}, m.model)),
    h('div', { class: 'body' + (live && !m.text ? ' typing' : '') }, markdown(m.text)),
    m.error && h('p', { class: 'err' }, m.error), m.note && h('p', { class: 'note' }, m.note)));
}
function renderRoom() {
  const r = room, live = running?.room === r;
  let armed = false;
  const del = h('button', { class: 'quiet', disabled: live, onclick: () => {
    if (!armed) { armed = true; del.textContent = 'Confirmer la suppression'; del.classList.add('danger'); return; }
    S.rooms.splice(S.rooms.indexOf(r), 1); store.drop('m:' + r.id); saveRooms(); go('home');
  } }, 'Supprimer');
  const log = h('div', { class: 'log', id: 'log', tabindex: '0', 'aria-label': 'Conversation' });
  if (r.messages.length) log.append(...r.messages.map(messageEl));
  else log.append(h('div', { class: 'empty' }, h('h2', {}, 'Qui participe ?'), h('p', {}, 'Sélectionnez les IA ci-dessous, puis posez votre question. Écrivez @Nom pour n’en interroger qu’une.')));
  const text = h('textarea', { id: 'text', rows: 1, enterkeyhint: 'send', placeholder: 'Votre message', 'aria-label': 'Votre message', oninput: () => { text.style.height = 'auto'; text.style.height = text.scrollHeight + 2 + 'px'; },
    onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(text); } } });
  const mode = h('select', { disabled: live, onchange: () => { r.mode = mode.value; saveRooms(); } }, h('option', { value: 'sequential', selected: r.mode === 'sequential' }, 'à tour de rôle, en se lisant'), h('option', { value: 'parallel', selected: r.mode === 'parallel' }, 'en même temps, sans se lire'));
  const rounds = h('select', { disabled: live, onchange: () => { r.rounds = Number(rounds.value); saveRooms(); } }, [[1, 'une seule fois'], [2, 'sur 2 tours'], [3, 'sur 3 tours'], [5, 'sur 5 tours'], [10, 'sur 10 tours']].map(([v, t]) => h('option', { value: v, selected: r.rounds === v }, t)));
  main.replaceChildren(
    h('div', { class: 'bar' }, menuBtn(), h('input', { id: 'title', value: r.name, maxlength: 80, 'aria-label': 'Nom du salon', onchange: (e) => { if (!e.target.value.trim()) return (e.target.value = r.name); r.name = e.target.value.trim(); saveRooms(); renderSide(); } }), del),
    log,
    h('div', { class: 'desk' },
      h('div', { class: 'seats', role: 'group', 'aria-label': 'IA participantes' }, S.agents.map((a) => { const b = h('button', { class: 'seat c' + a.color, 'aria-pressed': String(r.agentIds.includes(a.id)), disabled: live, onclick: () => {
        const on = !r.agentIds.includes(a.id); b.setAttribute('aria-pressed', String(on));
        r.agentIds = on ? [...r.agentIds, a.id] : r.agentIds.filter((x) => x !== a.id); saveRooms();
      } }, disc(a.name, a.color), a.name); return b; }), h('button', { class: 'quiet', onclick: () => editAgent(), disabled: live }, 'Créer un agent')),
      h('div', { class: 'compose' }, text, live ? h('button', { onclick: () => stop() }, 'Arrêter') : h('button', { class: 'primary', onclick: () => send(text) }, 'Envoyer')),
      h('div', { class: 'opts' }, h('label', {}, 'Les IA discutent', rounds), h('label', { 'aria-label': 'Ordre des réponses' }, mode), h('span', { id: 'quota', role: 'status' }, quotaText()), r.messages.length > 0 && !live && h('button', { onclick: () => send(null) }, 'Continuer la discussion'))));
  log.scrollTop = log.scrollHeight;
}

function stop() { running.stopped = true; running.ctls.forEach((c) => c.abort()); }

async function send(input) {
  const text = input ? input.value.trim() : '', r = room;
  if (running) return toast('Attendez la fin de la réponse en cours.');
  if (input && !text) return;
  const seated = r.agentIds.map((id) => S.agents.find((a) => a.id === id)).filter(Boolean);
  if (!seated.length) return toast('Sélectionnez au moins une IA.');
  const named = mentioned(text, seated), speakers = named.length ? named : seated;
  const run = (running = { room: r, live: new Set(), ctls: new Set(), stopped: false });
  const shown = () => view === 'room' && room === r;
  const add = (m) => { r.messages.push(m); if (shown()) { $('#log .empty')?.remove(); $('#log').append(messageEl(m)); $('#log').scrollTop = 1e9; } };
  const dirty = new Set(); let frame = 0;
  const paint = () => {
    frame = 0; if (!shown()) return dirty.clear();
    const l = $('#log'), stick = l.scrollHeight - l.scrollTop - l.clientHeight < 90;
    for (const m of dirty) $('#m-' + m.id)?.replaceWith(messageEl(m));
    dirty.clear(); if (stick) l.scrollTop = 1e9;
  };
  const mark = (m) => { dirty.add(m); frame ||= requestAnimationFrame(paint); };

  if (text) {
    const m = { id: uid(), author: 'Utilisateur', text, at: Date.now() };
    if (r.name === 'Nouveau salon') { r.name = text.replace(/\s+/g, ' ').slice(0, 42); saveRooms(); }
    add(m); saveMessages(r);
  }
  renderSide(); renderRoom(); $('#text').focus();

  const speak = async (agent, history) => {
    if (run.stopped) return false;
    const { rules, turns, cut } = contextFor(agent, seated.filter((a) => a !== agent), history);
    const m = { id: uid(), agentId: agent.id, author: agent.name, color: agent.color, model: agent.model, text: '', at: Date.now() };
    if (cut) m.note = 'Conversation très longue : les premiers messages ne lui ont pas été transmis.';
    const ctl = new AbortController(); run.ctls.add(ctl); run.live.add(m); add(m);
    try {
      const res = await reply(agent, [{ role: 'system', content: rules }, ...turns], ctl.signal, (t) => { m.text = t; mark(m); });
      if (res.served) m.model = res.served;
      if (res.cut) m.note = 'Réponse coupée : longueur maximale atteinte.';
    } catch (e) {
      if (e.name === 'AbortError') m.note = 'Réponse interrompue';
      else { m.error = e instanceof Failure ? e.message : 'Cette IA n’a pas pu répondre.'; if (e.fatal) run.stopped = true; }
    }
    run.ctls.delete(ctl); run.live.delete(m);
    if (!m.text && !m.error) { r.messages.splice(r.messages.indexOf(m), 1); if (shown()) $('#m-' + m.id)?.remove(); return false; }
    saveMessages(r); mark(m);
    return !m.error;
  };
  try {
    // Garde l'écran allumé : un téléphone verrouillé suspend la page.
    run.lock = await navigator.wakeLock?.request('screen').catch(() => null);
    const count = speakers.length > 1 ? r.rounds ?? 2 : 1;
    let active = speakers; // une IA en erreur quitte la discussion jusqu'au prochain message
    for (let n = 0; n < count && !run.stopped && (n === 0 || active.length > 1); n++) {
      const ok = new Set();
      if (r.mode === 'parallel') { const history = [...r.messages]; await Promise.all(active.map(async (a) => { if (await speak(a, history)) ok.add(a); })); }
      else for (const a of active) if (await speak(a, [...r.messages])) ok.add(a);
      active = active.filter((a) => ok.has(a));
    }
  } finally {
    run.lock?.release().catch(() => {}); running = null; cancelAnimationFrame(frame); refreshQuota();
    if (shown()) {
      const draft = $('#text').value, l = $('#log'), top = l.scrollTop, stick = l.scrollHeight - top - l.clientHeight < 90;
      renderRoom(); $('#text').value = draft; if (!stick) $('#log').scrollTop = top; $('#text').focus();
    }
  }
}

// --- Démarrage ---
$('#newRoom').onclick = newRoom;
$('#scrim').onclick = () => document.body.classList.remove('nav');
for (const b of document.querySelectorAll('[data-view]')) b.onclick = () => go(b.dataset.view);
(async () => {
  S.agents = store.get('agents', []); S.rooms = store.get('rooms', []);
  navigator.storage?.persist?.().catch(() => {});
  await guard(finishConnect)();
  if (keyFor('openrouter') && S.rooms[0]) openRoom(S.rooms[0]); else go('home');
})();
})();
