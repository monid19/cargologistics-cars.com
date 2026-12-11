/**
 * Cloudflare Worker — LMN Auto API proxy
 * Deploy at: https://dash.cloudflare.com → Workers & Pages → Create Worker
 * Secrets needed:
 *   LMN_API_KEY       (Settings → Variables → Add secret)
 *   STRIPE_SECRET_KEY (Settings → Variables → Add secret)
 *
 * Endpoints:
 *   GET  /makes                 → distinct brands + their models (for dropdowns)
 *   GET  /search                → paginated car search
 *   GET  /car/:id               → single car detail
 *   POST /history/session       → create Stripe checkout session for VIN lookup
 *   GET  /history/check         → verify payment and submit LMN history lookup
 *   GET  /history/result/:id    → poll LMN history lookup result
 */

const LMN_BASE = 'https://sandbox-api.lmnauto.com';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json',
};

const EXCLUDE = new Set([
  'Casper', 'Ray', 'Morning', 'Damas', 'Labo',
  'Staria', 'Grand Starex', 'County', 'Mighty', 'Porter', 'Bongo',
  'Master', 'Sprinter',
]);

const FUEL_MAP = {
  gasoline:      'Бензин',
  diesel:        'Дизел',
  hybrid:        'Хибрид (бензин)',
  hybrid_diesel: 'Хибрид (дизел)',
  electric:      'Електрически',
  lpg:           'Газ (LPG)',
  hydrogen:      'Водород',
};

// ── Exchange rate ─────────────────────────────────────────────────────────────
let cachedRate = null;
let rateTs = 0;

async function getUsdPerEur() {
  if (cachedRate && Date.now() - rateTs < 3_600_000) return cachedRate;
  const r = await fetch('https://api.frankfurter.dev/v1/latest?base=EUR&symbols=USD');
  const d = await r.json();
  cachedRate = d.rates.USD;
  rateTs = Date.now();
  return cachedRate;
}

// ── Turnkey price ─────────────────────────────────────────────────────────────
function turnkey(priceUsd, usdPerEur) {
  const carEur  = priceUsd / usdPerEur;
  const taxBase = carEur + 262.5 + 1450 + 30 + 150;
  return Math.round((taxBase * 1.32 + 650) / 10) * 10;
}

function carEurOnly(priceUsd, usdPerEur) {
  return Math.round(priceUsd / usdPerEur);
}

// ── Map LMN item → our car object ─────────────────────────────────────────────
function mapCar(item, usdPerEur) {
  const priceUsd = item.pricing?.listing_price;
  if (!priceUsd) return null;
  if (EXCLUDE.has(item.model)) return null;

  const lmnId  = item.id || '';
  const carId  = lmnId.startsWith('encar_') ? lmnId.slice(6) : lmnId;
  const fuelRaw = (item.fuel || '').toLowerCase();

  const car_eur   = carEurOnly(priceUsd, usdPerEur);
  const price_eur = turnkey(priceUsd, usdPerEur);

  return {
    id:         carId,
    brand:      item.make  || '',
    model:      item.model || '',
    year:       item.year  || null,
    mileage_km: item.mileage_km || 0,
    fuel:       FUEL_MAP[fuelRaw] || (item.fuel || ''),
    fuel_raw:   fuelRaw,
    car_eur,
    price_eur,
    image:      item.thumbnail_url || '',
    images:     item.images || item.image_urls || item.photos || [],
    encarUrl:   carId ? `https://fem.encar.com/cars/detail/${carId}` : '',
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

// ── Handlers ──────────────────────────────────────────────────────────────────
const HARDCODED_MAKES = [
  { make: 'Hyundai', models: [
    'Avante', 'Sonata', 'Grandeur', 'Azera',
    'Tucson', 'Santa Fe', 'Palisade', 'Venue', 'Kona', 'Nexo',
    'IONIQ', 'IONIQ 5', 'IONIQ 6',
    'i30', 'i40', 'Accent', 'Veloster',
  ]},
  { make: 'Kia', models: [
    'K3', 'K5', 'K7', 'K8', 'K9',
    'Sportage', 'Sorento', 'Mohave', 'Telluride',
    'Stinger', 'EV6', 'EV9',
    'Niro', 'Seltos', 'Carnival',
  ]},
  { make: 'Genesis', models: [
    'G70', 'G80', 'G90',
    'GV70', 'GV80', 'GV90',
    'Electrified G80', 'Electrified GV70',
  ]},
  { make: 'KGM', models: [
    'Torres', 'Torres EVX', 'Rexton', 'Tivoli', 'Korando', 'Musso',
  ]},
  { make: 'Renault Korea', models: [
    'SM6', 'QM6', 'Arkana', 'XM3', 'Megane E-Tech',
  ]},
  { make: 'Chevrolet', models: [
    'Trailblazer', 'Captiva', 'Equinox', 'Malibu', 'Spark', 'Colorado', 'Blazer EV',
  ]},
  { make: 'BMW', models: [
    '3 Series', '5 Series', '7 Series',
    'X3', 'X5', 'X6', 'X7',
    'i4', 'i5', 'iX',
  ]},
  { make: 'Mercedes-Benz', models: [
    'C-Class', 'E-Class', 'S-Class',
    'GLC', 'GLE', 'GLS',
    'EQE', 'EQS',
  ]},
  { make: 'Audi', models: [
    'A4', 'A5', 'A6', 'A7', 'A8',
    'Q5', 'Q7', 'Q8',
    'e-tron',
  ]},
  { make: 'Volkswagen', models: [
    'Golf', 'Passat', 'Tiguan', 'Touareg', 'ID.4', 'ID.6',
  ]},
  { make: 'Volvo', models: [
    'XC40', 'XC60', 'XC90', 'S60', 'S90',
  ]},
  { make: 'Toyota', models: [
    'Camry', 'RAV4', 'Prius', 'Highlander', 'Crown', 'bZ4X',
  ]},
  { make: 'Lexus', models: [
    'ES', 'IS', 'LS', 'NX', 'RX', 'UX', 'RZ',
  ]},
];

async function handleMakes() {
  return json({ makes: HARDCODED_MAKES });
}

async function handleSearch(p, env) {
  const lmnP = new URLSearchParams({
    source:         'dealer',
    limit:          p.get('limit') || '40',
    sort:           p.get('sort')  || 'price_asc',
    year_min:       p.get('year_min') || '2015',
    mileage_max_km: p.get('mileage_max_km') || '150000',
  });
  if (p.get('make'))     lmnP.set('make',     p.get('make'));
  if (p.get('model'))    lmnP.set('model',    p.get('model'));
  if (p.get('year_max')) lmnP.set('year_max', p.get('year_max'));
  if (p.get('fuel'))     lmnP.set('fuel',     p.get('fuel'));
  if (p.get('cursor'))   lmnP.set('cursor',   p.get('cursor'));

  const [res, usdPerEur] = await Promise.all([
    fetch(`${LMN_BASE}/v1/vehicles?${lmnP}`, { headers: { 'x-api-key': env.LMN_API_KEY } }),
    getUsdPerEur(),
  ]);
  const data = await res.json();

  const maxEur = parseInt(p.get('price_max_eur') || '999999');

  const cars = (data.data || [])
    .map(item => mapCar(item, usdPerEur))
    .filter(c => c && c.price_eur <= maxEur);

  return json({
    cars,
    next_cursor:  data.next_cursor || null,
    rate_usd_eur: usdPerEur,
  });
}

async function handleCar(carId, env) {
  const usdPerEur = await getUsdPerEur();
  const lmnId = `encar_${carId}`;

  const res = await fetch(`${LMN_BASE}/v1/vehicles/${lmnId}`, {
    headers: { 'x-api-key': env.LMN_API_KEY },
  });
  if (!res.ok) return json({ error: 'not found' }, 404);

  const item = await res.json();
  const car = mapCar(item, usdPerEur);
  if (!car) return json({ error: 'not found' }, 404);

  return json({ car });
}

// ── History / VIN check handlers ─────────────────────────────────────────────

const SITE_URL = 'https://cargologistics-cars.com';

async function handleHistorySession(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }

  const vin = (body.vin || '').trim().toUpperCase().replace(/\s/g, '');
  if (!vin) return json({ error: 'vin required' }, 400);

  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('payment_method_types[]', 'card');
  params.set('line_items[0][price_data][currency]', 'eur');
  params.set('line_items[0][price_data][unit_amount]', '1000');
  params.set('line_items[0][price_data][product_data][name]', 'Проверка по VIN номер');
  params.set('line_items[0][price_data][product_data][description]', `VIN: ${vin}`);
  params.set('line_items[0][quantity]', '1');
  params.set('success_url', `${SITE_URL}/vin.html?session_id={CHECKOUT_SESSION_ID}`);
  params.set('cancel_url', `${SITE_URL}/vin.html`);
  params.set('metadata[vin]', vin);

  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });
  const session = await res.json();
  if (!res.ok) return json({ error: session.error?.message || 'payment setup failed' }, 500);
  return json({ url: session.url });
}

async function handleHistoryCheck(url, env) {
  const sessionId = url.searchParams.get('session_id');
  if (!sessionId) return json({ error: 'session_id required' }, 400);

  // Verify Stripe payment
  const stripeRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
    headers: { 'Authorization': `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  const session = await stripeRes.json();
  if (!stripeRes.ok) return json({ error: 'session not found' }, 404);
  if (session.payment_status !== 'paid') return json({ error: 'payment not completed' }, 402);

  const vin = session.metadata?.vin;
  if (!vin) return json({ error: 'vin missing from session' }, 400);

  // Submit LMN history lookup
  const lmnRes = await fetch(`${LMN_BASE}/v1/history-lookups`, {
    method: 'POST',
    headers: {
      'x-api-key': env.LMN_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ vin, tier: 'standard' }),
  });
  const lookup = await lmnRes.json();
  if (!lmnRes.ok && lmnRes.status !== 202) {
    return json({ error: lookup.message || 'lookup submission failed' }, 500);
  }
  return json({ lookup_id: lookup.id, status: lookup.status, vin });
}

async function handleHistoryResult(lookupId, env) {
  const res = await fetch(`${LMN_BASE}/v1/history-lookups/${encodeURIComponent(lookupId)}`, {
    headers: { 'x-api-key': env.LMN_API_KEY },
  });
  if (!res.ok) return json({ error: 'lookup not found' }, 404);
  const data = await res.json();
  return json(data);
}

// ── Main fetch ────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          ...CORS_HEADERS,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, *',
        },
      });
    }

    const url  = new URL(request.url);
    const path = url.pathname;

    if (path === '/makes')  return handleMakes();
    if (path === '/search') return handleSearch(url.searchParams, env);

    const carMatch = path.match(/^\/car\/(.+)$/);
    if (carMatch) return handleCar(carMatch[1], env);

    if (path === '/history/session' && request.method === 'POST') return handleHistorySession(request, env);
    if (path === '/history/check') return handleHistoryCheck(url, env);

    const historyResultMatch = path.match(/^\/history\/result\/(.+)$/);
    if (historyResultMatch) return handleHistoryResult(historyResultMatch[1], env);

    return json({ error: 'not found' }, 404);
  },
};
