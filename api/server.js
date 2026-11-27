// Le Tee Marseillais — petit serveur de paiement Stripe.
// Il reçoit le panier du site, recalcule les prix côté serveur et ouvre une page de paiement Stripe Checkout.
// La clé secrète Stripe est lue dans la variable d'environnement STRIPE_SECRET_KEY (jamais dans le code).
'use strict';
const http = require('http');
const Stripe = require('stripe');
const catalog = require('./catalog.json');

const PRICES = { 'Classique': 2490, 'Femme cintrée': 2490, 'Oversize': 2990 };
const SIZES = {
  'Classique': ['XS', 'S', 'M', 'L', 'XL', 'XXL'],
  'Femme cintrée': ['XS', 'S', 'M', 'L', 'XL'],
  'Oversize': ['XS', 'S', 'M', 'L', 'XL', 'XXL'],
};
const DUO_DISCOUNT = 480;      // 4,80 € de moins par paire de tees
const SHIPPING_SINGLE = 490;   // 4,90 € pour 1 tee, offerte dès 2
const MAX_ITEMS = 20;

const SITE_URL = (process.env.SITE_URL || 'https://leteemarseillais.fr').replace(/\/$/, '');
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ||
  'https://leteemarseillais.fr,https://www.leteemarseillais.fr,https://le-tee-marseillais.onrender.com')
  .split(',').map(s => s.trim()).filter(Boolean);

const stripe = process.env.STRIPE_SECRET_KEY ? Stripe(process.env.STRIPE_SECRET_KEY) : null;

function validate(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS) throw new Error('Panier invalide.');
  return items.map(it => {
    const product = catalog[it && it.key];
    if (!product) throw new Error('Article inconnu.');
    if (!PRICES[it.fit]) throw new Error('Coupe inconnue.');
    if (!SIZES[it.fit].includes(it.size)) throw new Error('Taille indisponible pour cette coupe.');
    if (!product.colors.includes(it.shade)) throw new Error('Coloris indisponible.');
    return { key: it.key, title: product.title, fit: it.fit, size: it.size, shade: it.shade };
  });
}

async function ensureDuoCoupon(pairs) {
  const id = `DUO-${pairs}`;
  try { return (await stripe.coupons.retrieve(id)).id; }
  catch (e) {
    if (e && e.code !== 'resource_missing') throw e;
    const c = await stripe.coupons.create({ id, amount_off: DUO_DISCOUNT * pairs, currency: 'eur', duration: 'once', name: 'Prix duo' });
    return c.id;
  }
}

function buildSession(items, couponId) {
  // Regroupe les tees identiques (même modèle, coupe, taille, coloris).
  const groups = new Map();
  for (const it of items) {
    const k = [it.key, it.fit, it.size, it.shade].join('|');
    groups.set(k, { ...it, quantity: (groups.get(k)?.quantity || 0) + 1 });
  }
  const line_items = [...groups.values()].map(g => ({
    quantity: g.quantity,
    price_data: {
      currency: 'eur',
      unit_amount: PRICES[g.fit],
      product_data: {
        name: `Tee « ${g.title} »`,
        description: `${g.fit} · Taille ${g.size} · ${g.shade}`,
        metadata: { modele: g.key, coupe: g.fit, taille: g.size, coloris: g.shade },
      },
    },
  }));
  const count = items.length;
  const summary = items.map(i => `${i.key}/${i.fit}/${i.size}/${i.shade}`).join(' ; ').slice(0, 490);
  const params = {
    mode: 'payment',
    locale: 'fr',
    line_items,
    shipping_address_collection: { allowed_countries: ['FR'] },
    phone_number_collection: { enabled: true },
    shipping_options: [{
      shipping_rate_data: {
        type: 'fixed_amount',
        fixed_amount: { amount: count >= 2 ? 0 : SHIPPING_SINGLE, currency: 'eur' },
        display_name: count >= 2 ? 'Livraison offerte' : 'Livraison',
        delivery_estimate: { minimum: { unit: 'week', value: 2 }, maximum: { unit: 'week', value: 3 } },
      },
    }],
    custom_text: { submit: { message: 'Précommande : chaque tee est imprimé à la commande en France. Expédition sous 2 à 3 semaines.' } },
    metadata: { commande: summary, nombre_de_tees: String(count) },
    payment_intent_data: { metadata: { commande: summary } },
    success_url: `${SITE_URL}/?commande=ok`,
    cancel_url: `${SITE_URL}/?commande=annulee`,
  };
  if (couponId) params.discounts = [{ coupon: couponId }];
  return params;
}

function send(res, status, body, origin) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Vary': 'Origin' };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'POST, GET, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
  }
  res.writeHead(status, headers);
  res.end(body === undefined ? '' : JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  if (req.method === 'OPTIONS') return send(res, 204, undefined, origin);
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) return send(res, 200, { ok: true, stripe: Boolean(stripe) }, origin);
  if (req.method !== 'POST' || req.url !== '/api/checkout') return send(res, 404, { error: 'Introuvable.' }, origin);
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return send(res, 403, { error: 'Origine refusée.' }, origin);
  let raw = '';
  req.on('data', chunk => { raw += chunk; if (raw.length > 20000) req.destroy(); });
  req.on('end', async () => {
    try {
      if (!stripe) return send(res, 503, { error: 'Le paiement n’est pas encore configuré.' }, origin);
      const items = validate(JSON.parse(raw || '{}').items);
      const pairs = Math.floor(items.length / 2);
      const couponId = pairs > 0 ? await ensureDuoCoupon(pairs) : null;
      const session = await stripe.checkout.sessions.create(buildSession(items, couponId));
      send(res, 200, { url: session.url }, origin);
    } catch (e) {
      const known = e instanceof Error && !e.type;
      console.error('checkout error:', e && (e.message || e));
      send(res, known ? 400 : 502, { error: known ? e.message : 'Le paiement est momentanément indisponible.' }, origin);
    }
  });
});

if (require.main === module) {
  const port = process.env.PORT || 10000;
  server.listen(port, () => console.log(`Paiement Le Tee Marseillais prêt sur le port ${port}`));
}
module.exports = { validate, buildSession, PRICES };
