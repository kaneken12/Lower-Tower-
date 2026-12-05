// LOWER TOWER — bot Telegram d'administration
// Principe : le bot n'a AUCUNE règle métier. Chaque administrateur autorisé est relié à SON compte du site.
// Le bot s'y connecte avec la clé publique (jamais de clé secrète) et appelle les mêmes fonctions serveur que le site :
// les permissions, confirmations, journaux d'audit et règles financières sont donc exactement les mêmes.
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { Bot, InlineKeyboard } from 'grammy';
import { createClient } from '@supabase/supabase-js';

const { TELEGRAM_BOT_TOKEN, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } = process.env;
if (!TELEGRAM_BOT_TOKEN || !SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
  console.error('Variables manquantes : TELEGRAM_BOT_TOKEN, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY (voir .env.example).');
  process.exit(1);
}
let ADMINS = [];
try { ADMINS = JSON.parse(process.env.ADMINS_JSON || '[]'); } catch { console.error('ADMINS_JSON invalide.'); process.exit(1); }
const ALERT_TYPES = (process.env.ALERT_TYPES || 'bank_loan_request,chat_report,shop_sale').split(',').map((s) => s.trim()).filter(Boolean);
const POLL_MS = 20000;
const DATA_DIR = path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const bot = new Bot(TELEGRAM_BOT_TOKEN);
const sessions = new Map(); // telegram_id -> { sb, userId, label }
const flows = new Map();    // telegram_id -> { type, step, data, ts }
const lastCmd = new Map();

// ---------- utilitaires ----------
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmt = (n) => Number(n ?? 0).toLocaleString('fr-FR').replace(/[\u202f\u00a0]/g, ' ');
const cur = (c) => (c === 'GEM' ? 'Gems' : 'AC');
const dt = (iso) => new Date(iso).toLocaleString('fr-FR', { timeZone: 'Africa/Douala', dateStyle: 'short', timeStyle: 'short' });
const chunks = (t, n = 3500) => { const out = []; for (let i = 0; i < t.length; i += n) out.push(t.slice(i, i + n)); return out.length ? out : ['(vide)']; };
const setFlow = (id, f) => flows.set(id, { ...f, ts: Date.now() });
const getFlow = (id) => { const f = flows.get(id); if (f && Date.now() - f.ts > 600000) { flows.delete(id); return null; } return f || null; };
const html = { parse_mode: 'HTML' };

async function rpc(sb, name, args = {}) {
  const { data, error } = await sb.rpc(name, args);
  if (error) throw new Error(error.message);
  return data;
}
const S = (ctx) => sessions.get(ctx.from.id);

// ---------- connexion des administrateurs ----------
async function login(entry) {
  const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false, autoRefreshToken: true } });
  const email = `${String(entry.phone).replace(/\D/g, '')}@phone.lowertower.app`;
  const { data, error } = await sb.auth.signInWithPassword({ email, password: entry.password });
  if (error) throw new Error(`connexion refusée pour ${entry.telegram_id} : ${error.message}`);
  const perms = await rpc(sb, 'my_permissions');
  const p = Array.isArray(perms) ? perms[0] : perms;
  if (!p || p.role === 'player') throw new Error(`le compte lié à ${entry.telegram_id} n'est ni OWNER ni ADMIN`);
  sessions.set(Number(entry.telegram_id), { sb, userId: data.user.id, role: p.role, permissions: p.permissions || [] });
}

// ---------- contrôle d'accès ----------
bot.command('id', (ctx) => ctx.reply(`Ton identifiant Telegram : ${ctx.from.id}`)); // utile pour remplir ADMINS_JSON
bot.use(async (ctx, next) => {
  if (ctx.chat?.type !== 'private') return; // jamais dans les groupes
  if (!sessions.has(ctx.from?.id)) {
    console.warn(`[refusé] telegram_id=${ctx.from?.id}`);
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Accès refusé.' });
    else await ctx.reply('Accès refusé.');
    return;
  }
  const now = Date.now();
  if (now - (lastCmd.get(ctx.from.id) || 0) < 700) return; // limitation de fréquence
  lastCmd.set(ctx.from.id, now);
  await next();
});

// ---------- menus ----------
const mainMenu = () => new InlineKeyboard()
  .text('📊 Statistiques', 'm:stats').text('🔎 Joueur', 'm:player').row()
  .text('🏦 Prêts', 'm:loans').text('📅 Évents', 'm:events').row()
  .text('🛒 Boutique', 'm:shop').text('🎒 Objets', 'm:items').row()
  .text('💍 Unions', 'm:unions').text('🛡 Modération', 'm:mod').row()
  .text('⚙️ Paramètres', 'm:settings').text('📜 Audit', 'm:audit').row()
  .text('👑 Admins', 'm:admins');
const confirmKb = (key) => new InlineKeyboard().text('✅ Confirmer', `cf:${key}`).text('✖️ Annuler', 'no');

bot.command(['start', 'aide', 'help', 'menu'], (ctx) => ctx.reply('LOWER TOWER — administration. Que veux-tu faire ?\n\nCommandes : /stats /joueur /prets /retards /encours /events /boutique /objets /attribuer /unions /moderation /unmute /parametres /audit /admins /annuler', { reply_markup: mainMenu() }));
bot.command('annuler', (ctx) => { flows.delete(ctx.from.id); return ctx.reply('Opération annulée.'); });
bot.callbackQuery('no', async (ctx) => { flows.delete(ctx.from.id); await ctx.answerCallbackQuery(); await ctx.editMessageText('Opération annulée.'); });

// ---------- statistiques ----------
async function showStats(ctx) {
  const j = await rpc(S(ctx).sb, 'admin_stats');
  await ctx.reply(
    `<b>Statistiques</b>\nJoueurs : ${j.players_active} actifs / ${j.players_total} (en ligne : ${j.online_now})\n` +
    `Comptes : ${j.individual_accounts} individuels, ${j.union_accounts} unions\n` +
    `Abyss Coins en circulation : ${fmt(j.ac_total)}\nGems en circulation : ${fmt(j.gem_total)}\n` +
    `Prêts en cours : ${j.loans_active} (en retard : ${j.loans_overdue})\nDemandes Ask Loan en attente : ${j.bank_loan_requests_pending}\n` +
    `Boutique : ${j.shop_available} disponibles, ${j.shop_sold} vendus\nÉvents à venir : ${j.events_upcoming}\nSignalements ouverts : ${j.chat_reports_open}`, html);
}
bot.command('stats', showStats);

// ---------- joueurs ----------
async function searchPlayers(ctx, text) {
  const rows = await rpc(S(ctx).sb, 'admin_list_players', { _search: text, _status: null, _limit: 8, _offset: 0 });
  if (!rows.length) return ctx.reply('Aucun joueur trouvé.');
  const kb = new InlineKeyboard();
  rows.forEach((p) => kb.text(`${p.pseudo} (${p.display_name}) — ${p.status === 'active' ? p.class : '⛔'}`.slice(0, 60), `pl:${p.id}`).row());
  await ctx.reply('Résultats :', { reply_markup: kb });
}
async function showPlayer(ctx, id) {
  const rows = await rpc(S(ctx).sb, 'admin_list_players', { _search: null, _status: null, _limit: 200, _offset: 0 });
  const p = rows.find((r) => r.id === id);
  if (!p) return ctx.reply('Joueur introuvable.');
  const kb = new InlineKeyboard()
    .text('📜 Fiche', `sh:${id}`).text('🧾 Historique', `hi:${id}`).row()
    .text('➕ Créditer', `bal:credit:${id}`).text('➖ Débiter', `bal:debit:${id}`).row()
    .text(p.status === 'active' ? '⛔ Suspendre' : '✅ Réactiver', `st:${p.status === 'active' ? 'suspended' : 'active'}:${id}`).row()
    .text('✏️ Modifier', `ed:${id}`).text('🔑 Mot de passe', `pw:${id}`);
  await ctx.reply(
    `<b>${esc(p.display_name)}</b> (${esc(p.pseudo)})\nClasse : ${esc(p.class)} — Niveau ${p.level}\nStatut : ${p.status}\n` +
    `Abyss Coins : ${fmt(p.ac)} — Gems : ${fmt(p.gem)}\nRôles : ${esc((p.roles || []).join(', '))}\nTéléphone : ${esc(p.phone)}`, { ...html, reply_markup: kb });
}
bot.command('joueur', async (ctx) => {
  const q = ctx.match?.trim();
  if (q) return searchPlayers(ctx, q);
  setFlow(ctx.from.id, { type: 'search' });
  return ctx.reply('Nom, pseudo ou numéro à rechercher ?');
});
bot.callbackQuery(/^pl:(.+)$/, async (ctx) => { await ctx.answerCallbackQuery(); await showPlayer(ctx, ctx.match[1]); });
bot.callbackQuery(/^sh:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const rows = await rpc(S(ctx).sb, 'get_sheet', { _user_id: ctx.match[1] });
  const r = Array.isArray(rows) ? rows[0] : rows;
  if (!r) return ctx.reply('Aucune fiche enregistrée.');
  for (const c of chunks(r.rendered_text || '(fiche vide)')) await ctx.reply(`<pre>${esc(c)}</pre>`, html);
});
bot.callbackQuery(/^hi:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const rows = await rpc(S(ctx).sb, 'admin_player_ledger', { _user_id: ctx.match[1], _before: null, _limit: 12 });
  if (!rows.length) return ctx.reply('Aucune opération.');
  await ctx.reply(rows.map((r) => `${dt(r.created_at)} · ${esc(r.type)} · ${r.delta > 0 ? '+' : ''}${fmt(r.delta)} ${cur(r.currency)} → ${fmt(r.balance_after)}${r.scope === 'union' ? ' (compte commun)' : ''}`).join('\n'));
});

// ---------- ajustement de solde (confirmation obligatoire) ----------
bot.callbackQuery(/^bal:(credit|debit):(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  setFlow(ctx.from.id, { type: 'bal', step: 'currency', data: { dir: ctx.match[1], uid: ctx.match[2] } });
  await ctx.reply('Quelle monnaie ?', { reply_markup: new InlineKeyboard().text('Abyss Coins', 'cur:AC').text('Gems', 'cur:GEM') });
});
bot.callbackQuery(/^cur:(AC|GEM)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const f = getFlow(ctx.from.id);
  if (!f) return ctx.reply('Session expirée, recommence.');
  f.data.currency = ctx.match[1];
  if (f.type === 'bal') { f.step = 'amount'; setFlow(ctx.from.id, f); return ctx.reply('Montant (nombre entier) ?'); }
  if (f.type === 'shop_new') { f.step = 'photo'; setFlow(ctx.from.id, f); return ctx.reply('Envoie la photo de l\'article, ou « - » pour aucune photo.'); }
});
bot.callbackQuery(/^st:(active|suspended):(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  setFlow(ctx.from.id, { type: 'status', step: 'reason', data: { status: ctx.match[1], uid: ctx.match[2] } });
  await ctx.reply('Motif (obligatoire) ?');
});

// ---------- données officielles d'un joueur (nom, pseudo, classe, niveau) ----------
const CLASSES = ['Swimer', 'Silent', 'Dante', 'Stamer', 'Bolter'];
const FIELD_LABEL = { name: 'le nom', pseudo: 'le pseudo', class: 'la classe', level: 'le niveau' };
bot.callbackQuery(/^ed:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.match[1];
  await ctx.reply('Que veux-tu modifier ?', { reply_markup: new InlineKeyboard()
    .text('Nom', `edf:name:${id}`).text('Pseudo', `edf:pseudo:${id}`).row()
    .text('Classe', `edf:class:${id}`).text('Niveau', `edf:level:${id}`) });
});
bot.callbackQuery(/^edf:(name|pseudo|class|level):(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const [, field, uid] = ctx.match;
  if (field === 'class') {
    setFlow(ctx.from.id, { type: 'edit', step: 'class', data: { field, uid } });
    const kb = new InlineKeyboard();
    CLASSES.forEach((c, i) => { kb.text(c, `edc:${c}`); if (i % 2) kb.row(); });
    return ctx.reply('Nouvelle classe ?', { reply_markup: kb });
  }
  setFlow(ctx.from.id, { type: 'edit', step: 'value', data: { field, uid } });
  await ctx.reply(`Nouvelle valeur pour ${FIELD_LABEL[field]} ?`);
});
bot.callbackQuery(/^edc:(Swimer|Silent|Dante|Stamer|Bolter)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const f = getFlow(ctx.from.id);
  if (!f || f.type !== 'edit') return ctx.reply('Session expirée, recommence.');
  f.data.value = ctx.match[1]; f.step = 'reason'; setFlow(ctx.from.id, f);
  await ctx.reply('Motif (obligatoire) ?');
});

// ---------- mot de passe oublié : le serveur génère un mot de passe temporaire (les mots de passe existants ne sont jamais lisibles) ----------
bot.callbackQuery(/^pw:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  setFlow(ctx.from.id, { type: 'pw', step: 'reason', data: { uid: ctx.match[1] } });
  await ctx.reply('Réinitialiser le mot de passe de ce joueur. Motif (obligatoire) ?');
});

// ---------- prêts (Ask Loan) ----------
async function showLoans(ctx) {
  const rows = await rpc(S(ctx).sb, 'admin_list_loans', { _status: 'pending', _kind: 'bank' });
  if (!rows.length) return ctx.reply('Aucune demande Ask Loan en attente.');
  for (const l of rows.slice(0, 10)) {
    const kb = new InlineKeyboard().text('✅ Approuver', `ln:a:${l.id}`).text('❌ Refuser', `ln:r:${l.id}`);
    await ctx.reply(`<b>${esc(l.borrower_pseudo)}</b> demande ${fmt(l.principal)} ${cur(l.currency)}\nÉchéance : ${dt(l.due_at)}\nPlafond actuel : ${fmt(l.ceiling)} ${cur(l.currency)}`, { ...html, reply_markup: kb });
  }
}
bot.command('prets', showLoans);
async function listLoans(ctx, onlyLate) {
  const rows = await rpc(S(ctx).sb, 'admin_list_loans', { _status: 'active', _kind: null });
  const list = onlyLate ? rows.filter((l) => new Date(l.due_at) <= new Date()) : rows;
  if (!list.length) return ctx.reply(onlyLate ? 'Aucune dette en retard.' : 'Aucun prêt en cours.');
  for (const l of list.slice(0, 10)) {
    const late = new Date(l.due_at) <= new Date();
    await ctx.reply(`${late ? '🔴' : '🟢'} <b>${esc(l.borrower_pseudo)}</b> doit ${fmt(l.remaining)} ${cur(l.currency)} à ${esc(l.lender_pseudo || 'Bank of Ganimede')}\nÉchéance : ${dt(l.due_at)}`, { ...html, reply_markup: new InlineKeyboard().text('✏️ Corriger', `lj:${l.id}`) });
  }
}
bot.command('retards', (ctx) => listLoans(ctx, true));
bot.command('encours', (ctx) => listLoans(ctx, false));
bot.callbackQuery(/^ln:(a|r):(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const approve = ctx.match[1] === 'a';
  await ctx.reply(approve ? 'Confirmer l\'approbation ? La monnaie sera créée sur le compte du joueur.' : 'Confirmer le refus ?',
    { reply_markup: new InlineKeyboard().text('✅ Oui', `lc:${ctx.match[1]}:${ctx.match[2]}`).text('✖️ Non', 'no') });
});
bot.callbackQuery(/^lc:(a|r):(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const res = await rpc(S(ctx).sb, 'approve_bank_loan', { _loan_id: ctx.match[2], _approve: ctx.match[1] === 'a' });
  await ctx.editMessageText(res === 'active' ? '✅ Prêt accordé.' : '❌ Prêt refusé.');
});

// ---------- évents ----------
async function showEvents(ctx) {
  const rows = await rpc(S(ctx).sb, 'admin_events_list');
  if (!rows.length) await ctx.reply('Aucun évent.');
  for (const e of rows.slice(0, 8)) {
    const kb = new InlineKeyboard();
    if (e.status !== 'published') kb.text('📣 Publier', `ev:published:${e.id}`);
    if (e.status === 'published') kb.text('📥 Dépublier', `ev:draft:${e.id}`);
    if (e.status !== 'cancelled') kb.text('🚫 Annuler', `ev:cancelled:${e.id}`);
    if (e.status !== 'published') kb.text('🗑 Supprimer', `evd:${e.id}`);
    await ctx.reply(`<b>${esc(e.title)}</b> [${e.status}]\n${dt(e.starts_at)}${e.location ? ' — ' + esc(e.location) : ''}`, { ...html, reply_markup: kb });
  }
  await ctx.reply('Créer un évent ?', { reply_markup: new InlineKeyboard().text('➕ Nouvel évent', 'evnew') });
}
bot.command('events', showEvents);
bot.callbackQuery(/^ev:(published|draft|cancelled):(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  await rpc(S(ctx).sb, 'admin_set_event_status', { _id: ctx.match[2], _status: ctx.match[1] });
  await ctx.reply('✅ Statut mis à jour.');
});
bot.callbackQuery('evnew', async (ctx) => { await ctx.answerCallbackQuery(); setFlow(ctx.from.id, { type: 'ev_new', step: 'title', data: {} }); await ctx.reply('Titre de l\'évent ?'); });

// ---------- boutique ----------
async function showShop(ctx) {
  const rows = await rpc(S(ctx).sb, 'admin_shop_list');
  if (!rows.length) await ctx.reply('Aucun article.');
  for (const sh of rows.slice(0, 10)) {
    const kb = new InlineKeyboard();
    if (sh.status === 'available') kb.text('🗑 Retirer', `sd:${sh.id}`);
    await ctx.reply(`${sh.status === 'sold' ? '🔴' : sh.status === 'withdrawn' ? '⚪' : '🟢'} <b>${esc(sh.name)}</b> — ${fmt(sh.price)} ${cur(sh.currency)}${sh.buyer_pseudo ? '\nAcheté par ' + esc(sh.buyer_pseudo) : ''}`, { ...html, reply_markup: kb });
  }
  await ctx.reply('Ajouter un article ?', { reply_markup: new InlineKeyboard().text('➕ Nouvel article', 'shopnew') });
}
bot.command('boutique', showShop);
bot.callbackQuery('shopnew', async (ctx) => { await ctx.answerCallbackQuery(); setFlow(ctx.from.id, { type: 'shop_new', step: 'name', data: {} }); await ctx.reply('Nom de l\'article ?'); });

// ================= actions génériques : (valeur) -> motif -> confirmation -> appel serveur =================
function startAction(ctx, { label, run, needReason = true, reasonMin = 3 }) {
  setFlow(ctx.from.id, { type: 'act', step: needReason ? 'reason' : 'confirm', data: { label, run, reason: null, reasonMin } });
  if (needReason) return ctx.reply(reasonMin > 3 ? 'Motif détaillé (obligatoire, 5 caractères minimum) ?' : 'Motif (obligatoire) ?');
  return ctx.reply(`<b>Confirmer ?</b>\n${esc(label)}`, { ...html, reply_markup: confirmKb('act') });
}
function startValueAction(ctx, { prompt, parse, label, run, needReason = true, reasonMin = 3 }) {
  setFlow(ctx.from.id, { type: 'actv', step: 'value', data: { parse, label, run, needReason, reasonMin } });
  return ctx.reply(prompt);
}
function pickPlayer(ctx, prompt, onPick) {
  setFlow(ctx.from.id, { type: 'pick', step: 'query', data: { onPick } });
  return ctx.reply(prompt);
}
bot.callbackQuery(/^pk:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const f = getFlow(ctx.from.id);
  if (!f || f.type !== 'pick') return ctx.reply('Session expirée, recommence.');
  flows.delete(ctx.from.id);
  await f.data.onPick(ctx, ctx.match[1]);
});
const wantInt = (min, max) => (t) => { const n = Number(String(t).replace(/\s/g, '')); if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Entier de ${min} à ${max} attendu.`); return n; };

// ---------- prêts : correction administrative d'une dette ----------
bot.callbackQuery(/^lj:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.match[1];
  return startValueAction(ctx, {
    prompt: 'Nouveau reste dû (entier ; 0 pour solder la dette) ?', parse: wantInt(0, 1000000000000),
    label: (v) => `Corriger le reste dû de ce prêt à ${fmt(v)}`, reasonMin: 5,
    run: async (sb, v, reason) => { await rpc(sb, 'admin_adjust_loan', { _loan_id: id, _new_remaining: v, _reason: reason, _confirm: true }); return 'Prêt corrigé.'; },
  });
});

// ---------- évents / boutique : suppression et retrait ----------
bot.callbackQuery(/^evd:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.match[1];
  return startAction(ctx, { label: 'Supprimer définitivement cet évent', needReason: false, run: async (sb) => { await rpc(sb, 'admin_delete_event', { _id: id }); return 'Évent supprimé.'; } });
});
bot.callbackQuery(/^sd:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.match[1];
  return startAction(ctx, { label: 'Retirer cet article de la boutique', needReason: false, run: async (sb) => { await rpc(sb, 'admin_withdraw_shop_item', { _id: id }); return 'Article retiré.'; } });
});

// ---------- unions ----------
async function showUnions(ctx, status) {
  const rows = await rpc(S(ctx).sb, 'admin_list_unions', { _status: status || 'active' });
  if (!rows.length) return ctx.reply('Aucune union.');
  for (const u of rows.slice(0, 10)) {
    const kb = new InlineKeyboard();
    if (u.status === 'active' || u.status === 'dissolving') kb.text('⚖️ Dissocier (administration)', `un:${u.id}`);
    await ctx.reply(`<b>${esc(u.member_a_pseudo)} ${u.kind === 'marriage' ? '💍' : '🤝'} ${esc(u.member_b_pseudo)}</b>${u.label ? ' — ' + esc(u.label) : ''}\nStatut : ${u.status}\nCompte commun : ${fmt(u.ac)} AC · ${fmt(u.gem)} Gems\nDepuis le ${u.accepted_at ? dt(u.accepted_at) : '—'}`, { ...html, reply_markup: kb });
  }
}
bot.command('unions', (ctx) => showUnions(ctx, ctx.match?.trim() || 'active'));
bot.callbackQuery(/^un:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.match[1];
  return startAction(ctx, {
    label: 'Dissoudre cette union : pénalité sur le compte commun, le reste est partagé à parts égales.',
    run: async (sb, reason) => { await rpc(sb, 'admin_force_dissolve', { _union_id: id, _reason: reason, _confirm: true }); return 'Union dissoute.'; },
  });
});

// ---------- objets des joueurs ----------
const KIND_FR = { purchase: 'Achat', gift: 'Don', sale: 'Vente', destroy: 'Destruction', admin_grant: 'Attribution', admin_remove: 'Retrait' };
async function showItems(ctx, q) {
  const rows = await rpc(S(ctx).sb, 'admin_list_items', { _search: q || null, _status: null, _limit: 8, _offset: 0 });
  if (!rows.length) return ctx.reply('Aucun objet trouvé.');
  for (const i of rows) {
    const kb = new InlineKeyboard().text('🧾 Historique', `ih:${i.id}`);
    if (i.status !== 'destroyed') kb.text('🗑 Retirer', `ir:${i.id}`);
    await ctx.reply(`<b>${esc(i.name)}</b> [${i.status}]\nPropriétaire : ${esc(i.owner_pseudo)}${i.from_shop ? ' · Boutique' : ''}\nAcquis le ${dt(i.acquired_at)}`, { ...html, reply_markup: kb });
  }
}
bot.command('objets', (ctx) => {
  const q = ctx.match?.trim();
  if (q) return showItems(ctx, q);
  setFlow(ctx.from.id, { type: 'isearch' });
  return ctx.reply('Nom d\'objet ou pseudo du propriétaire ? (« - » pour les derniers objets)');
});
bot.callbackQuery(/^ih:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const rows = await rpc(S(ctx).sb, 'item_history', { _item_id: ctx.match[1] });
  if (!rows.length) return ctx.reply('Aucun historique.');
  await ctx.reply(rows.map((r) => `${dt(r.created_at)} · ${KIND_FR[r.kind] || esc(r.kind)} · ${esc(r.from_pseudo || '—')} → ${esc(r.to_pseudo || '—')}${r.price ? ' · ' + fmt(r.price) + ' ' + cur(r.currency) : ''}`).join('\n'), html);
});
bot.callbackQuery(/^ir:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.match[1];
  return startAction(ctx, { label: 'Retirer cet objet des possessions de son propriétaire (il est détruit)', run: async (sb, reason) => { await rpc(sb, 'admin_remove_item', { _item_id: id, _reason: reason }); return 'Objet retiré.'; } });
});
bot.command('attribuer', (ctx) => pickPlayer(ctx, 'Joueur à qui attribuer un objet (nom, pseudo ou numéro) ?', (c, uid) => startValueAction(c, {
  prompt: 'Nom de l\'objet, et sa description après « | » (exemple : Épée | lame runique) ?',
  parse: (t) => { const [n, ...d] = t.split('|'); const name = n.trim(); if (!name || name.length > 80) throw new Error('Nom invalide (1 à 80 caractères).'); return { name, desc: d.join('|').trim() }; },
  label: (v) => `Attribuer « ${v.name} » à ce joueur`,
  run: async (sb, v, reason) => { await rpc(sb, 'admin_grant_item', { _user_id: uid, _name: v.name, _description: v.desc, _image_path: null, _reason: reason }); return 'Objet attribué.'; },
})));

// ---------- modération du chat ----------
async function showReports(ctx) {
  const rows = await rpc(S(ctx).sb, 'list_chat_reports', { _status: 'open' });
  if (!rows.length) return ctx.reply('Aucun signalement ouvert.');
  for (const r of rows.slice(0, 8)) {
    const kb = new InlineKeyboard().text('🗑 Supprimer le message', `mr:d:${r.message_id}`).row()
      .text('🔇 Silence', `mr:m:${r.author_id}`).text('✔️ Traité', `mr:a:${r.id}`).text('🙈 Sans suite', `mr:x:${r.id}`);
    await ctx.reply(`<b>${esc(r.author_pseudo)}</b> signalé par ${esc(r.reporter_pseudo)}\nMotif : ${esc(r.reason)}\n« ${esc((r.message_body || '(supprimé)').slice(0, 300))} »\n${dt(r.created_at)}`, { ...html, reply_markup: kb });
  }
}
bot.command('moderation', showReports);
bot.callbackQuery(/^mr:(d|m|a|x):(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const [, act, id] = ctx.match;
  if (act === 'd') return startAction(ctx, { label: 'Supprimer ce message du Public Chat', run: async (sb, reason) => { await rpc(sb, 'moderate_delete_message', { _message_id: id, _reason: reason }); return 'Message supprimé.'; } });
  if (act === 'm') return ctx.reply('Durée du silence ?', { reply_markup: new InlineKeyboard().text('10 min', `mu:10:${id}`).text('1 h', `mu:60:${id}`).row().text('24 h', `mu:1440:${id}`).text('7 jours', `mu:10080:${id}`) });
  const status = act === 'a' ? 'actioned' : 'dismissed';
  return startAction(ctx, { label: act === 'a' ? 'Marquer ce signalement comme traité' : 'Classer ce signalement sans suite', needReason: false, run: async (sb) => { await rpc(sb, 'resolve_chat_report', { _report_id: id, _status: status }); return 'Signalement classé.'; } });
});
bot.callbackQuery(/^mu:(\d+):(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const minutes = Number(ctx.match[1]); const uid = ctx.match[2];
  return startAction(ctx, { label: `Réduire ce joueur au silence pendant ${minutes} minutes`, run: async (sb, reason) => { await rpc(sb, 'mute_chat_user', { _user_id: uid, _minutes: minutes, _reason: reason }); return 'Joueur réduit au silence.'; } });
});
bot.command('unmute', (ctx) => pickPlayer(ctx, 'Joueur dont lever le silence (nom, pseudo ou numéro) ?', (c, uid) => startAction(c, {
  label: 'Lever le silence de ce joueur', needReason: false, run: async (sb) => { await rpc(sb, 'unmute_chat_user', { _user_id: uid }); return 'Silence levé.'; },
})));

// ---------- paramètres du site ----------
const SETTINGS = {
  synopsis: { label: 'Synopsis', type: 'text', max: 4000 },
  whatsapp_link: { label: 'Lien WhatsApp (https)', type: 'text', max: 300 },
  initial_balance_ac: { label: 'Solde de départ (AC)', type: 'int', min: 0, max: 1000000000 },
  initial_balance_gem: { label: 'Solde de départ (Gems)', type: 'int', min: 0, max: 1000000000 },
  bank_loan_ceiling_pct: { label: 'Plafond Ask Loan (% du solde)', type: 'int', min: 0, max: 200 },
  bank_loan_base_ceiling_ac: { label: 'Plafond Ask Loan minimal (AC)', type: 'int', min: 0, max: 1000000000 },
  bank_loan_max_days: { label: 'Délai maximal Ask Loan (jours)', type: 'int', min: 1, max: 365 },
  union_dissolution_penalty_pct: { label: 'Pénalité de dissociation (%)', type: 'int', min: 0, max: 100 },
  gem_to_ac_rate: { label: 'Taux : 1 Gem = … AC', type: 'int', min: 1, max: 1000000 },
  public_possessions: { label: 'Possessions visibles sur les profils', type: 'bool' },
  shop_beneficiary_id: { label: 'Compte qui reçoit l\'argent de la boutique', type: 'player' },
};
async function showSettings(ctx) {
  const rows = await rpc(S(ctx).sb, 'admin_get_settings');
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const kb = new InlineKeyboard();
  const lines = Object.entries(SETTINGS).map(([k, d]) => {
    const v = map[k];
    const shown = v === undefined || v === null ? '—' : typeof v === 'string' ? (v.length > 40 ? v.slice(0, 40) + '…' : v) : String(v);
    kb.text(d.label.slice(0, 40), `sk:${k}`).row();
    return `• ${d.label} : ${esc(shown)}`;
  });
  await ctx.reply(`<b>Paramètres</b>\n${lines.join('\n')}`, { ...html, reply_markup: kb });
}
bot.command('parametres', showSettings);
bot.callbackQuery(/^sk:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const key = ctx.match[1]; const d = SETTINGS[key];
  if (!d) return ctx.reply('Paramètre inconnu.');
  const save = (value) => ({ label: `Enregistrer « ${d.label} »`, needReason: false, run: async (sb) => { await rpc(sb, 'admin_set_setting', { _key: key, _value: value }); return 'Paramètre enregistré.'; } });
  if (d.type === 'bool') return ctx.reply(`${d.label} ?`, { reply_markup: new InlineKeyboard().text('Oui', `sb:${key}:1`).text('Non', `sb:${key}:0`) });
  if (d.type === 'player') return pickPlayer(ctx, 'Quel joueur reçoit l\'argent de la boutique (nom, pseudo ou numéro) ?', (c, uid) => startAction(c, save(uid)));
  return startValueAction(ctx, {
    prompt: `Nouvelle valeur pour « ${d.label} » ?`, needReason: false,
    parse: (t) => { if (d.type === 'int') return wantInt(d.min, d.max)(t); if (t.length > d.max) throw new Error(`Texte trop long (${d.max} caractères maximum).`); return t; },
    label: (v) => `Enregistrer « ${d.label} » : ${String(v).slice(0, 80)}`,
    run: async (sb, v) => { await rpc(sb, 'admin_set_setting', { _key: key, _value: v }); return 'Paramètre enregistré.'; },
  });
});
bot.callbackQuery(/^sb:([a-z_]+):(0|1)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const key = ctx.match[1]; const value = ctx.match[2] === '1';
  if (!SETTINGS[key] || SETTINGS[key].type !== 'bool') return ctx.reply('Paramètre inconnu.');
  return startAction(ctx, { label: `${SETTINGS[key].label} : ${value ? 'oui' : 'non'}`, needReason: false, run: async (sb) => { await rpc(sb, 'admin_set_setting', { _key: key, _value: value }); return 'Paramètre enregistré.'; } });
});

// ---------- journal d'audit ----------
bot.command('audit', async (ctx) => {
  const action = ctx.match?.trim() || null;
  const rows = await rpc(S(ctx).sb, 'admin_audit_log', { _action: action, _before: null, _limit: 10 });
  if (!rows.length) return ctx.reply('Aucune entrée.');
  await ctx.reply(rows.map((r) => `${dt(r.created_at)} · ${esc(r.actor_pseudo || 'Système')} · <b>${esc(r.action)}</b>${r.details ? '\n<code>' + esc(JSON.stringify(r.details).slice(0, 160)) + '</code>' : ''}`).join('\n\n'), html);
});

// ---------- administrateurs et permissions (OWNER) ----------
const PERMS = [['adjust_balances', 'Soldes'], ['manage_loans', 'Prêts'], ['manage_unions', 'Unions'], ['manage_shop', 'Boutique'], ['manage_items', 'Objets'],
  ['manage_events', 'Évents'], ['moderate_chat', 'Chat'], ['read_private_messages', 'Msg privés'], ['manage_players', 'Joueurs'], ['manage_sheets', 'Fiches'],
  ['manage_settings', 'Paramètres'], ['view_stats', 'Stats'], ['view_audit', 'Audit']];
const permsKb = (set) => { const kb = new InlineKeyboard(); PERMS.forEach(([k, l], i) => { kb.text(`${set.has(k) ? '✅' : '⬜'} ${l}`, `pt:${i}`); if (i % 2) kb.row(); }); return kb.row().text('💾 Enregistrer', 'ps').text('✖️ Annuler', 'no'); };
async function showAdmins(ctx) {
  const rows = await rpc(S(ctx).sb, 'admin_list_admins');
  const kb = new InlineKeyboard();
  const lines = rows.map((a) => { kb.text(`🔐 ${a.pseudo}`, `ap:${a.user_id}`).text('❌ Retirer', `ar:${a.user_id}`).row(); return `• ${esc(a.pseudo)} — ${a.permissions.length} permission(s)`; });
  kb.text('➕ Nommer un administrateur', 'an');
  await ctx.reply(`<b>Administrateurs</b>\n${lines.join('\n') || 'Aucun administrateur.'}`, { ...html, reply_markup: kb });
}
bot.command('admins', showAdmins);
bot.callbackQuery('an', async (ctx) => {
  await ctx.answerCallbackQuery();
  return pickPlayer(ctx, 'Joueur à nommer administrateur (nom, pseudo ou numéro) ?', (c, uid) => startAction(c, {
    label: 'Nommer ce joueur ADMIN (aucune permission au départ)', needReason: false, run: async (sb) => { await rpc(sb, 'admin_set_role', { _user_id: uid, _make_admin: true }); return 'Administrateur nommé.'; },
  }));
});
bot.callbackQuery(/^ar:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.match[1];
  return startAction(ctx, { label: 'Retirer le rôle ADMIN et toutes ses permissions', needReason: false, run: async (sb) => { await rpc(sb, 'admin_set_role', { _user_id: id, _make_admin: false }); return 'Rôle retiré.'; } });
});
bot.callbackQuery(/^ap:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const rows = await rpc(S(ctx).sb, 'admin_list_admins');
  const a = rows.find((r) => r.user_id === ctx.match[1]);
  if (!a) return ctx.reply('Administrateur introuvable.');
  const set = new Set(a.permissions);
  setFlow(ctx.from.id, { type: 'perms', step: 'edit', data: { uid: a.user_id, set } });
  await ctx.reply(`Permissions de ${a.pseudo} :`, { reply_markup: permsKb(set) });
});
bot.callbackQuery(/^pt:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const f = getFlow(ctx.from.id);
  if (!f || f.type !== 'perms') return ctx.reply('Session expirée, recommence.');
  const k = PERMS[Number(ctx.match[1])]?.[0];
  if (!k) return;
  if (f.data.set.has(k)) f.data.set.delete(k); else f.data.set.add(k);
  setFlow(ctx.from.id, f);
  await ctx.editMessageReplyMarkup({ reply_markup: permsKb(f.data.set) });
});
bot.callbackQuery('ps', async (ctx) => {
  await ctx.answerCallbackQuery();
  const f = getFlow(ctx.from.id);
  if (!f || f.type !== 'perms') return ctx.reply('Session expirée, recommence.');
  const perms = [...f.data.set]; const uid = f.data.uid;
  return startAction(ctx, { label: `Enregistrer ${perms.length} permission(s)`, needReason: false, run: async (sb) => { await rpc(sb, 'admin_set_permissions', { _user_id: uid, _permissions: perms }); return 'Permissions enregistrées.'; } });
});

// ---------- menu principal ----------
bot.callbackQuery(/^m:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const k = ctx.match[1];
  if (k === 'stats') return showStats(ctx);
  if (k === 'player') { setFlow(ctx.from.id, { type: 'search' }); return ctx.reply('Nom, pseudo ou numéro à rechercher ?'); }
  if (k === 'loans') return showLoans(ctx);
  if (k === 'events') return showEvents(ctx);
  if (k === 'shop') return showShop(ctx);
  if (k === 'items') { setFlow(ctx.from.id, { type: 'isearch' }); return ctx.reply('Nom d\'objet ou pseudo du propriétaire ? (« - » pour les derniers objets)'); }
  if (k === 'unions') return showUnions(ctx, 'active');
  if (k === 'mod') return showReports(ctx);
  if (k === 'settings') return showSettings(ctx);
  if (k === 'audit') return ctx.reply('Utilise /audit, ou /audit suivi d\'une action (exemple : /audit balance.debit).');
  if (k === 'admins') return showAdmins(ctx);
});

// ---------- confirmations finales ----------
bot.callbackQuery(/^cf:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const f = getFlow(ctx.from.id);
  flows.delete(ctx.from.id);
  if (!f) return ctx.reply('Session expirée, recommence.');
  const { sb } = S(ctx);
  const key = ctx.match[1];
  if (key === 'bal' && f.type === 'bal') {
    await rpc(sb, 'admin_adjust_balance', { _user_id: f.data.uid, _currency: f.data.currency, _amount: f.data.amount, _direction: f.data.dir, _reason: f.data.reason, _confirm: true });
    return ctx.editMessageText('✅ Opération effectuée et inscrite au journal d\'audit.');
  }
  if (key === 'st' && f.type === 'status') {
    await rpc(sb, 'admin_set_account_status', { _user_id: f.data.uid, _status: f.data.status, _reason: f.data.reason });
    return ctx.editMessageText('✅ Statut du compte mis à jour.');
  }
  if ((key === 'evp' || key === 'evd') && f.type === 'ev_new') {
    await rpc(sb, 'admin_create_event', { _title: f.data.title, _description: f.data.desc, _image_path: null, _starts_at: f.data.iso, _location: f.data.place, _publish: key === 'evp' });
    return ctx.editMessageText(key === 'evp' ? '✅ Évent publié (les joueurs sont notifiés).' : '✅ Évent enregistré en brouillon.');
  }
  if (key === 'shop' && f.type === 'shop_new') {
    let imagePath = null;
    if (f.data.fileId) {
      const file = await ctx.api.getFile(f.data.fileId);
      const res = await fetch(`https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${file.file_path}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 3 * 1024 * 1024) throw new Error('Image trop lourde (3 Mo maximum).');
      imagePath = `${S(ctx).userId}/${Date.now()}.jpg`;
      const up = await sb.storage.from('shop').upload(imagePath, buf, { contentType: 'image/jpeg' });
      if (up.error) throw new Error(up.error.message);
    }
    await rpc(sb, 'admin_create_shop_item', { _name: f.data.name, _description: f.data.desc, _image_path: imagePath, _price: f.data.price, _currency: f.data.currency });
    return ctx.editMessageText('✅ Article créé dans la Guilde marchande.');
  }
  if (key === 'ed' && f.type === 'edit') {
    const d = f.data;
    await rpc(sb, 'admin_update_player', {
      _user_id: d.uid,
      _display_name: d.field === 'name' ? d.value : null,
      _pseudo: d.field === 'pseudo' ? d.value : null,
      _class: d.field === 'class' ? d.value : null,
      _level: d.field === 'level' ? d.value : null,
      _reason: d.reason,
    });
    await ctx.editMessageText('✅ Donnée mise à jour et inscrite au journal d\'audit.');
    return showPlayer(ctx, d.uid);
  }
  if (key === 'pw' && f.type === 'pw') {
    const pw = await rpc(sb, 'admin_reset_password', { _user_id: f.data.uid, _reason: f.data.reason, _confirm: true });
    await ctx.editMessageText('✅ Mot de passe réinitialisé : ses sessions ouvertes ont été coupées.');
    const m = await ctx.reply(`🔑 Mot de passe temporaire :\n<code>${esc(pw)}</code>\n⚠️ Transmets-le au joueur. Ce message sera supprimé dans 90 secondes et le mot de passe ne sera plus affiché.`, html);
    setTimeout(() => ctx.api.deleteMessage(m.chat.id, m.message_id).catch(() => {}), 90000);
    return;
  }
  if (key === 'act' && f.type === 'act') {
    const out = await f.data.run(sb, f.data.reason);
    return ctx.editMessageText(`✅ ${out || 'Opération effectuée.'}`);
  }
  return ctx.reply('Confirmation inattendue.');
});

// ---------- saisies guidées (texte et photo) ----------
const parseInt0 = (t) => { const n = Number(String(t).replace(/[\s.,]/g, '')); return Number.isSafeInteger(n) && n > 0 ? n : null; };
function parseDate(t) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})$/.exec(t.trim());
  if (!m) return null;
  const iso = `${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:00+01:00`; // heure du Cameroun
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}
bot.on('message:text', async (ctx) => {
  const f = getFlow(ctx.from.id);
  const t = ctx.message.text.trim();
  if (!f) return ctx.reply('Utilise /menu pour commencer.');
  if (f.type === 'pick') {
    const rows = await rpc(S(ctx).sb, 'admin_list_players', { _search: t, _status: null, _limit: 8, _offset: 0 });
    if (!rows.length) return ctx.reply('Aucun joueur trouvé. Réessaie (nom, pseudo ou numéro).');
    const kb = new InlineKeyboard();
    rows.forEach((pl) => kb.text(`${pl.pseudo} (${pl.display_name})`.slice(0, 60), `pk:${pl.id}`).row());
    return ctx.reply('Choisis le joueur :', { reply_markup: kb });
  }
  if (f.type === 'isearch') { flows.delete(ctx.from.id); return showItems(ctx, t === '-' ? null : t); }
  if (f.type === 'actv' && f.step === 'value') {
    let v;
    try { v = f.data.parse(t); } catch (e) { return ctx.reply(`⚠️ ${e.message}`); }
    return startAction(ctx, { label: f.data.label(v), run: (sb, reason) => f.data.run(sb, v, reason), needReason: f.data.needReason, reasonMin: f.data.reasonMin });
  }
  if (f.type === 'act' && f.step === 'reason') {
    if (t.length < f.data.reasonMin) return ctx.reply('Motif trop court.');
    f.data.reason = t; f.step = 'confirm'; setFlow(ctx.from.id, f);
    return ctx.reply(`<b>Confirmer ?</b>\n${esc(f.data.label)}\nMotif : ${esc(t)}`, { ...html, reply_markup: confirmKb('act') });
  }
  if (f.type === 'search') { flows.delete(ctx.from.id); return searchPlayers(ctx, t); }
  if (f.type === 'bal') {
    if (f.step === 'amount') { const n = parseInt0(t); if (!n) return ctx.reply('Montant invalide : entre un nombre entier positif.'); f.data.amount = n; f.step = 'reason'; setFlow(ctx.from.id, f); return ctx.reply('Motif (obligatoire) ?'); }
    if (f.step === 'reason') {
      if (t.length < 3) return ctx.reply('Motif trop court.');
      f.data.reason = t; setFlow(ctx.from.id, f);
      return ctx.reply(`<b>Confirmer ?</b>\n${f.data.dir === 'credit' ? 'Créditer' : 'Débiter'} ${fmt(f.data.amount)} ${cur(f.data.currency)}\nMotif : ${esc(t)}`, { ...html, reply_markup: confirmKb('bal') });
    }
  }
  if (f.type === 'status' && f.step === 'reason') {
    if (t.length < 3) return ctx.reply('Motif trop court.');
    f.data.reason = t; setFlow(ctx.from.id, f);
    return ctx.reply(`<b>Confirmer ?</b>\n${f.data.status === 'suspended' ? 'Suspendre' : 'Réactiver'} ce compte.\nMotif : ${esc(t)}`, { ...html, reply_markup: confirmKb('st') });
  }
  if (f.type === 'edit') {
    if (f.step === 'value') {
      const fld = f.data.field;
      if (fld === 'level') { const n = Number(t); if (!Number.isInteger(n) || n < 1 || n > 9999) return ctx.reply('Niveau invalide : un entier de 1 à 9999.'); f.data.value = n; }
      else if (fld === 'name') { if (t.length < 1 || t.length > 60) return ctx.reply('Nom invalide (1 à 60 caractères).'); f.data.value = t; }
      else if (fld === 'pseudo') { if (t.length < 2 || t.length > 40) return ctx.reply('Pseudo invalide (2 à 40 caractères).'); f.data.value = t; }
      f.step = 'reason'; setFlow(ctx.from.id, f);
      return ctx.reply('Motif (obligatoire) ?');
    }
    if (f.step === 'reason') {
      if (t.length < 3) return ctx.reply('Motif trop court.');
      f.data.reason = t; setFlow(ctx.from.id, f);
      return ctx.reply(`<b>Confirmer ?</b>\nModifier ${FIELD_LABEL[f.data.field]} : <b>${esc(f.data.value)}</b>\nMotif : ${esc(t)}`, { ...html, reply_markup: confirmKb('ed') });
    }
  }
  if (f.type === 'pw' && f.step === 'reason') {
    if (t.length < 3) return ctx.reply('Motif trop court.');
    f.data.reason = t; setFlow(ctx.from.id, f);
    return ctx.reply(`<b>Confirmer ?</b>\nGénérer un nouveau mot de passe temporaire pour ce joueur (l'ancien ne fonctionnera plus).\nMotif : ${esc(t)}`, { ...html, reply_markup: confirmKb('pw') });
  }
  if (f.type === 'ev_new') {
    if (f.step === 'title') { f.data.title = t.slice(0, 120); f.step = 'date'; setFlow(ctx.from.id, f); return ctx.reply('Date et heure (heure du Cameroun) au format JJ/MM/AAAA HH:MM ?'); }
    if (f.step === 'date') { const iso = parseDate(t); if (!iso) return ctx.reply('Format invalide. Exemple : 31/12/2026 20:00'); f.data.iso = iso; f.step = 'place'; setFlow(ctx.from.id, f); return ctx.reply('Lieu ou indication ? (« - » pour aucun)'); }
    if (f.step === 'place') { f.data.place = t === '-' ? null : t.slice(0, 200); f.step = 'desc'; setFlow(ctx.from.id, f); return ctx.reply('Description ? (« - » pour aucune)'); }
    if (f.step === 'desc') {
      f.data.desc = t === '-' ? '' : t.slice(0, 5000); setFlow(ctx.from.id, f);
      const kb = new InlineKeyboard().text('📣 Publier', 'cf:evp').text('📝 Brouillon', 'cf:evd').row().text('✖️ Annuler', 'no');
      return ctx.reply(`<b>Nouvel évent</b>\n${esc(f.data.title)}\n${dt(f.data.iso)}${f.data.place ? ' — ' + esc(f.data.place) : ''}\n${esc(f.data.desc)}`, { ...html, reply_markup: kb });
    }
  }
  if (f.type === 'shop_new') {
    if (f.step === 'name') { f.data.name = t.slice(0, 80); f.step = 'desc'; setFlow(ctx.from.id, f); return ctx.reply('Description ? (« - » pour aucune)'); }
    if (f.step === 'desc') { f.data.desc = t === '-' ? '' : t.slice(0, 2000); f.step = 'price'; setFlow(ctx.from.id, f); return ctx.reply('Prix (nombre entier) ?'); }
    if (f.step === 'price') { const n = parseInt0(t); if (!n) return ctx.reply('Prix invalide.'); f.data.price = n; f.step = 'currency'; setFlow(ctx.from.id, f); return ctx.reply('Monnaie ?', { reply_markup: new InlineKeyboard().text('Abyss Coins', 'cur:AC').text('Gems', 'cur:GEM') }); }
    if (f.step === 'photo' && t === '-') { f.step = 'confirm'; setFlow(ctx.from.id, f); return askShopConfirm(ctx, f); }
  }
  return ctx.reply('Réponse non attendue. /annuler pour quitter l\'opération en cours.');
});
bot.on('message:photo', async (ctx) => {
  const f = getFlow(ctx.from.id);
  if (!f || f.type !== 'shop_new' || f.step !== 'photo') return ctx.reply('Aucune photo attendue.');
  const sizes = ctx.message.photo;
  f.data.fileId = sizes[sizes.length - 1].file_id; f.step = 'confirm'; setFlow(ctx.from.id, f);
  return askShopConfirm(ctx, f);
});
function askShopConfirm(ctx, f) {
  return ctx.reply(`<b>Nouvel article</b>\n${esc(f.data.name)}\n${esc(f.data.desc)}\nPrix : ${fmt(f.data.price)} ${cur(f.data.currency)}\nPhoto : ${f.data.fileId ? 'oui' : 'non'}`, { ...html, reply_markup: confirmKb('shop') });
}

// ---------- alertes administratives (notifications du compte lié) ----------
async function pollAlerts() {
  for (const [tgId, s] of sessions) {
    try {
      const file = path.join(DATA_DIR, `sent-${tgId}.json`);
      const sent = new Set(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []);
      const { data, error } = await s.sb.from('notifications').select('id,type,title,message,created_at').eq('user_id', s.userId).eq('read', false).in('type', ALERT_TYPES).order('created_at').limit(20);
      if (error) throw new Error(error.message);
      for (const n of data) {
        if (sent.has(n.id)) continue;
        await bot.api.sendMessage(tgId, `🔔 <b>${esc(n.title)}</b>\n${esc(n.message)}`, html);
        sent.add(n.id);
      }
      fs.writeFileSync(file, JSON.stringify([...sent].slice(-500)));
    } catch (e) { console.error(`[alertes ${tgId}]`, e.message); }
  }
}

bot.catch(async (err) => {
  console.error('[erreur]', err.error?.message || err.message);
  try { await err.ctx.reply(`⚠️ ${err.error?.message || 'Opération impossible.'}`); } catch { /* ignore */ }
});

// ---------- démarrage ----------
for (const entry of ADMINS) {
  try { await login(entry); console.log(`Administrateur Telegram ${entry.telegram_id} connecté.`); } catch (e) { console.error(e.message); }
}
if (!sessions.size) { console.error('Aucun administrateur connecté : vérifie ADMINS_JSON.'); process.exit(1); }
bot.api.setMyCommands([
  { command: 'menu', description: 'Menu principal' }, { command: 'stats', description: 'Statistiques' }, { command: 'joueur', description: 'Chercher un joueur' },
  { command: 'prets', description: 'Demandes Ask Loan' }, { command: 'retards', description: 'Dettes en retard' }, { command: 'encours', description: 'Prêts en cours' },
  { command: 'events', description: 'Évents' }, { command: 'boutique', description: 'Boutique' }, { command: 'objets', description: 'Objets des joueurs' },
  { command: 'attribuer', description: 'Attribuer un objet' }, { command: 'unions', description: 'Unions' }, { command: 'moderation', description: 'Signalements du chat' },
  { command: 'unmute', description: 'Lever un silence' }, { command: 'parametres', description: 'Paramètres du site' }, { command: 'audit', description: "Journal d'audit" },
  { command: 'admins', description: 'Administrateurs' }, { command: 'annuler', description: 'Annuler' },
]).catch(() => {});
setInterval(pollAlerts, POLL_MS);
process.on('SIGINT', () => process.exit(0));
bot.start({ onStart: (me) => console.log(`Bot @${me.username} démarré.`) });
