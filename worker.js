/**
 * Cloudflare Worker — LMN Auto API proxy
 * Deploy at: https://dash.cloudflare.com → Workers & Pages → Create Worker
 * Secret needed: LMN_API_KEY (Settings → Variables → Add secret)
 *
 * Endpoints:
 *   GET /makes           → distinct brands + their models (for dropdowns)
 *   GET /search          → paginated car search
 *   GET /car/:id         → single car detail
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
    encarUrl:   carId ? `https://fem.encar.com/cars/detail/${carId}` : '',
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

// ── Handlers ──────────────────────────────────────────────────────────────────
async function handleMakes(env) {
  const [res] = await Promise.all([
    fetch(`${LMN_BASE}/v1/vehicles?source=dealer&limit=200&sort=price_asc&year_min=2015`,
      { headers: { 'x-api-key': env.LMN_API_KEY } }),
    getUsdPerEur(),
  ]);
  const data = await res.json();

  const map = {};
  for (const item of (data.data || [])) {
    if (!item.make || EXCLUDE.has(item.model)) continue;
    if (!map[item.make]) map[item.make] = new Set();
    if (item.model) map[item.make].add(item.model);
  }

  const makes = Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([make, models]) => ({ make, models: [...models].sort() }));

  return json({ makes });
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

// ── Main fetch ────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          ...CORS_HEADERS,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        },
      });
    }

    const url  = new URL(request.url);
    const path = url.pathname;

    if (path === '/makes')  return handleMakes(env);
    if (path === '/search') return handleSearch(url.searchParams, env);

    const carMatch = path.match(/^\/car\/(.+)$/);
    if (carMatch) return handleCar(carMatch[1], env);

    return json({ error: 'not found' }, 404);
  },
};
