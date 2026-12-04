"""
Auto-updates cars.json with fresh Korean car listings via the LMN Auto API.
- Fetches dealer listings, filters by price/mileage/year
- Calculates Bulgarian turnkey price (transport, customs, VAT)
- Caps at MAX_CARS listings
- Runs daily via GitHub Actions
"""

import json
import os
import requests

# ---------------------------------------------------------------------------
# CONFIGURATION
# ---------------------------------------------------------------------------
LMN_API_BASE = "https://sandbox-api.lmnauto.com"
LMN_API_KEY  = os.environ.get("LMN_API_KEY", "")

MAX_CARS         = 12
MAX_TURNKEY_EUR  = 17_000

FRANKFURTER_API  = "https://api.frankfurter.dev/v1/latest?base=EUR&symbols=USD"

CARS_JSON = os.path.join(os.path.dirname(__file__), "..", "cars.json")

# English model names to skip (vans, micro/kei cars, commercial vehicles)
EXCLUDE_MODELS = {
    "Casper", "Ray", "Morning", "Damas", "Labo",
    "Staria", "Grand Starex", "County", "Mighty", "Porter", "Bongo",
    "Master", "Transporter", "Sprinter",
}

SEARCH_PARAMS = {
    "source":          "dealer",
    "year_min":        2015,
    "mileage_max_km":  150000,
    "limit":           200,
    "sort":            "price_asc",
}
# ---------------------------------------------------------------------------


def get_exchange_rate() -> float:
    """Returns USD per 1 EUR from Frankfurter."""
    res = requests.get(FRANKFURTER_API, timeout=10)
    res.raise_for_status()
    return res.json()["rates"]["USD"]


def calc_turnkey(price_usd: int, usd_per_eur: float) -> int:
    car_eur  = price_usd / usd_per_eur
    tax_base = car_eur + 262.5 + 1450 + 30 + 150
    total    = tax_base * 1.32 + 650
    return round(total / 10) * 10


def format_price(eur: int) -> str:
    return f"{eur:,} €".replace(",", " ")


def fetch_listings() -> list:
    headers   = {"x-api-key": LMN_API_KEY}
    all_items = []
    cursor    = None

    while True:
        params = {**SEARCH_PARAMS}
        if cursor:
            params["cursor"] = cursor

        try:
            res = requests.get(
                f"{LMN_API_BASE}/v1/vehicles",
                params=params,
                headers=headers,
                timeout=20,
            )
            if res.status_code != 200:
                print(f"  API error {res.status_code}: {res.text[:300]}")
                break

            data  = res.json()
            items = data.get("data", [])
            all_items.extend(items)
            cursor = data.get("next_cursor")
            print(f"  Fetched {len(items)} listings (total: {len(all_items)})")

            if not cursor or len(all_items) >= 600:
                break

        except Exception as exc:
            print(f"  Request failed: {exc}")
            break

    return all_items


FUEL_MAP = {
    "gasoline":        "Бензин",
    "diesel":          "Дизел",
    "hybrid":          "Хибрид (бензин)",
    "hybrid_diesel":   "Хибрид (дизел)",
    "electric":        "Електрически",
    "lpg":             "Газ (LPG)",
    "hydrogen":        "Водород",
}


def build_car_entry(item: dict, idx: int, usd_per_eur: float) -> dict | None:
    price_usd = (item.get("pricing") or {}).get("listing_price")
    if not price_usd:
        return None

    make       = item.get("make", "")
    model      = item.get("model", "")
    year       = item.get("year") or ""
    mileage_km = item.get("mileage_km") or 0
    fuel_raw   = (item.get("fuel") or "").lower()
    fuel       = FUEL_MAP.get(fuel_raw, fuel_raw.capitalize() if fuel_raw else "")

    # LMN dealer IDs are formatted as "encar_<numeric>"
    lmn_id    = item.get("id", "")
    car_id    = lmn_id[6:] if lmn_id.startswith("encar_") else lmn_id
    encar_url = f"https://fem.encar.com/cars/detail/{car_id}" if car_id else ""

    return {
        "id":         car_id or str(idx),
        "brand":      make,
        "model":      model,
        "year":       year,
        "mileage_km": mileage_km,
        "fuel":       fuel,
        "price":      format_price(calc_turnkey(price_usd, usd_per_eur)),
        "price_eur":  calc_turnkey(price_usd, usd_per_eur),
        "image":      item.get("thumbnail_url", ""),
        "encarUrl":   encar_url,
    }


def load_existing() -> list:
    if not os.path.exists(CARS_JSON):
        return []
    with open(CARS_JSON, encoding="utf-8") as f:
        return json.load(f)


def save(cars: list) -> None:
    with open(CARS_JSON, "w", encoding="utf-8") as f:
        json.dump(cars, f, ensure_ascii=False, indent=2)


def main() -> None:
    print("--- Cargo Logistics car listing updater (LMN API) ---\n")

    if not LMN_API_KEY:
        print("LMN_API_KEY not set — aborting.")
        return

    print("Fetching exchange rate (EUR/USD)...")
    usd_per_eur = get_exchange_rate()
    print(f"  1 EUR = {usd_per_eur:.4f} USD\n")

    existing = load_existing()

    print("Fetching dealer listings from LMN API...")
    raw = fetch_listings()
    print(f"  {len(raw)} total listings fetched\n")

    if len(raw) < 3:
        print(f"Too few results ({len(raw)}) — keeping existing cars.json unchanged.")
        return

    fresh       = []
    seen_models = {}

    for item in raw:
        if len(fresh) >= MAX_CARS:
            break

        model = item.get("model", "")
        make  = item.get("make", "")

        if model in EXCLUDE_MODELS:
            continue

        price_usd = (item.get("pricing") or {}).get("listing_price")
        if not price_usd:
            continue

        turnkey = calc_turnkey(price_usd, usd_per_eur)
        if turnkey > MAX_TURNKEY_EUR:
            continue

        entry = build_car_entry(item, len(fresh) + 1, usd_per_eur)
        if not entry:
            continue

        model_key = f"{make}_{model}"
        if seen_models.get(model_key, 0) >= 2:
            continue
        seen_models[model_key] = seen_models.get(model_key, 0) + 1

        fresh.append(entry)
        print(f"  [NEW] {entry['brand']} {entry['model']} — {entry['price']}")

    save(fresh)
    print(f"\nDone. Replaced {len(existing)} old listings with {len(fresh)} fresh ones.")


if __name__ == "__main__":
    main()
