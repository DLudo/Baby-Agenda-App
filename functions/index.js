// Agenda bébé : notifications du chat et coupe-circuit de facturation.
//
// Garde-fous, du plus rapide au plus lent :
//  1. une seule instance à la fois, 256 Mo, 30 s maximum par appel ;
//  2. un quota de notifications par foyer (par heure et par jour), compté dans Firestore ;
//  3. un interrupteur général (config/push.disabled) ;
//  4. un coupe-circuit : dès que le budget mensuel est atteint, la facturation du projet
//     est détachée automatiquement. Les notifications s'arrêtent, l'app continue de
//     fonctionner dans les quotas gratuits de Firebase.
const { setGlobalOptions } = require('firebase-functions/v2');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onMessagePublished } = require('firebase-functions/v2/pubsub');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const { GoogleAuth } = require('google-auth-library');

const REGION = process.env.FN_REGION || 'europe-west1';
const HOUR_MAX = 60;   // notifications par foyer et par heure
const DAY_MAX = 300;   // notifications par foyer et par jour
const KILL_AT = 1.0;   // part du budget à partir de laquelle la facturation est coupée

setGlobalOptions({ region: REGION, maxInstances: 1, concurrency: 1, memory: '256MiB', timeoutSeconds: 30 });
initializeApp();
const db = getFirestore();

// Réserve une place dans le quota du foyer ; renvoie false si le quota est épuisé.
async function takeQuota(hid) {
  const now = Date.now(), hour = Math.floor(now / 3600e3), day = Math.floor(now / 86400e3);
  const ref = db.doc(`push_quota/${hid}`);
  return db.runTransaction(async t => {
    const s = await t.get(ref), d = s.exists ? s.data() : {};
    const nh = d.hour === hour ? d.nh : 0, nd = d.day === day ? d.nd : 0;
    if (nh >= HOUR_MAX || nd >= DAY_MAX) return false;
    t.set(ref, { hour, nh: nh + 1, day, nd: nd + 1 });
    return true;
  });
}

exports.chatPush = onDocumentCreated('households/{hid}/messages/{mid}', async ev => {
  const m = ev.data && ev.data.data();
  if (!m || typeof m.text !== 'string') return;
  const { hid } = ev.params;

  const cfg = await db.doc('config/push').get();
  if (cfg.exists && cfg.data().disabled) { logger.warn('push disabled'); return; }
  if (!(await takeQuota(hid))) { logger.warn('quota reached', { hid }); return; }

  const home = await db.doc(`households/${hid}`).get();
  const others = ((home.exists && home.data().members) || []).filter(u => u !== m.by);
  const owners = {};
  for (const uid of others) {
    const u = await db.doc(`users/${uid}`).get();
    for (const t of (u.exists && Array.isArray(u.data().push) ? u.data().push : []).slice(0, 5)) owners[t] = uid;
  }
  const tokens = Object.keys(owners);
  if (!tokens.length) return;

  const title = String(m.name || 'Agenda bébé').slice(0, 40);
  const body = m.text.length > 140 ? m.text.slice(0, 139) + '…' : m.text;
  const res = await getMessaging().sendEachForMulticast({
    tokens,
    data: { title, body, url: '/?v=chat', tag: `chat-${hid}` },
    webpush: { headers: { Urgency: 'high', TTL: '86400' } }
  });

  // Oublie les appareils désinstallés ou dont le jeton a expiré.
  const stale = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'];
  await Promise.all(res.responses.map((r, i) => {
    if (r.success || !stale.includes(r.error && r.error.code)) return null;
    return db.doc(`users/${owners[tokens[i]]}`).update({ push: FieldValue.arrayRemove(tokens[i]) }).catch(() => null);
  }));
  logger.info('sent', { hid, ok: res.successCount, ko: res.failureCount });
});

// Reçoit les alertes du budget (sujet Pub/Sub « budget-alerts ») et coupe la facturation au-delà du seuil.
exports.budgetGuard = onMessagePublished('budget-alerts', async ev => {
  const b = ev.data.message.json || {};
  const cost = Number(b.costAmount || 0), budget = Number(b.budgetAmount || 0);
  await db.doc('config/push').set({ lastCost: cost, budget, currency: b.currencyCode || null, checkedAt: FieldValue.serverTimestamp() }, { merge: true });
  if (!budget || cost < budget * KILL_AT) return;

  await db.doc('config/push').set({ disabled: true, killedAt: FieldValue.serverTimestamp() }, { merge: true });
  const project = process.env.GCLOUD_PROJECT || JSON.parse(process.env.FIREBASE_CONFIG || '{}').projectId;
  const url = `https://cloudbilling.googleapis.com/v1/projects/${project}/billingInfo`;
  const client = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-billing'] }).getClient();
  const info = await client.request({ url });
  if (!info.data.billingEnabled) { logger.info('billing already off'); return; }
  await client.request({ url, method: 'PUT', data: { billingAccountName: '' } });
  logger.error('BUDGET ATTEINT : facturation détachée du projet', { cost, budget });
});
