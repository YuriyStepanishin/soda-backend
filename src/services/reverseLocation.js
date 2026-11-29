const locationCache = new Map();
let reverseGeocodeQueue = Promise.resolve();
let lastReverseLookup = 0;
function formatPhotoLocation(address = {}) {
  const locality = address.city || address.town || address.village || address.hamlet
    || address.municipality || address.city_district || address.suburb || address.county || '';
  const street = address.road || address.pedestrian || address.residential || '';
  const building = address.house_number || '';
  const formatted = [street && [street, building].filter(Boolean).join(', '), address.neighbourhood || '']
    .filter(Boolean).join(' · ');
  const settlement = [address.city, address.town, address.village, address.hamlet, address.isolated_dwelling]
    .find(name => typeof name === 'string' && name.trim());
  return { locality: String(locality), address: String(formatted), settlement: settlement?.trim() ?? '' };
}
async function lookupLocation(latitude, longitude) {
  const key = latitude.toFixed(4) + ',' + longitude.toFixed(4);
  const cached = locationCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  const lookup = async () => {
    const existing = locationCache.get(key);
    if (existing && existing.expires > Date.now()) return existing.value;
    const gap = Date.now() - lastReverseLookup;
    if (gap < 1200) await new Promise(resolve => setTimeout(resolve, 1200 - gap));
    lastReverseLookup = Date.now();
    const url = new URL('https://nominatim.openstreetmap.org/reverse');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('accept-language', 'uk');
    url.searchParams.set('zoom', '18');
    url.searchParams.set('lat', key.split(',')[0]);
    url.searchParams.set('lon', key.split(',')[1]);
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'SODA-sales/3.10.0 (https://soda-frontend-omega.vercel.app/)',
        'Referer': 'https://soda-frontend-omega.vercel.app/',
        'Accept': 'application/json',
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error('Geocoder temporarily unavailable');
    const json = await response.json();
    const result = formatPhotoLocation(json.address);
    locationCache.set(key, { value: result, expires: Date.now() + 30 * 86400 * 1000 });
    // Keep memory bounded: evict earliest inserted item.
    if (locationCache.size > 3000) locationCache.delete(locationCache.keys().next().value);
    return result;
  };
  const pending = reverseGeocodeQueue.then(lookup);
  reverseGeocodeQueue = pending.then(() => undefined, () => undefined);
  return pending;
}

async function respondWithLocation(coordinates, res, select) {
  const { latitude: rawLatitude, longitude: rawLongitude } = coordinates ?? {};
  const latitude = parseCoordinate(rawLatitude);
  const longitude = parseCoordinate(rawLongitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
      || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return res.status(400).json({ message: 'Некоректні координати.' });
  }

  try {
    return res.json(select(await lookupLocation(latitude, longitude)));
  } catch {
    return res.status(503).json({ message: 'Адресу визначити не вдалося.' });
  }
}

function parseCoordinate(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() ? Number(value) : NaN;
}

export function reversePhotoLocation(req, res) {
  return respondWithLocation(req.query, res, ({ locality, address }) => ({ locality, address }));
}

export function reverseSettlement(req, res) {
  res.set('Cache-Control', 'no-store');
  return respondWithLocation(req.body, res, ({ settlement }) => ({ settlement }));
}
