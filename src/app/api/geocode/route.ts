import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export interface GeocodeCoords {
  lat: number;
  lng: number;
}

const REQUEST_TIMEOUT_MS = 8000;
const GOOGLE_BLOCK_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_SIZE = 500;

const geocodeCache = new Map<string, GeocodeCoords>();
let googleGeocodeBlockedUntil = 0;

function setCache(key: string, value: GeocodeCoords) {
  if (geocodeCache.size >= MAX_CACHE_SIZE) {
    const oldest = geocodeCache.keys().next().value;
    if (oldest) geocodeCache.delete(oldest);
  }
  geocodeCache.set(key, value);
}

function expandAbbreviations(address: string): string {
  return address
    .replace(/\bFt\.?\s+/gi, 'Fort ')
    .replace(/\bSt\.?\s+/gi, 'Saint ')
    .replace(/\bMt\.?\s+/gi, 'Mount ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchWithTimeout(url: string, init?: RequestInit) {
  return fetch(url, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

async function geocodeAddress(rawAddress: string): Promise<GeocodeCoords | null> {
  const address = (rawAddress || '').trim();
  if (!address) return null;

  const coordMatch = address.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (coordMatch) {
    return { lat: parseFloat(coordMatch[1]), lng: parseFloat(coordMatch[2]) };
  }

  const cacheKey = address.toLowerCase();
  const cached = geocodeCache.get(cacheKey);
  if (cached) return cached;

  // 1. Google Maps Geocoding (when configured and billing active)
  const apiKey = process.env.GOOGLE_MAPS_API_KEY || process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY;
  if (apiKey && !apiKey.includes('pega-tu-clave-aqui') && Date.now() > googleGeocodeBlockedUntil) {
    try {
      const res = await fetchWithTimeout(
        `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${apiKey}`
      );
      if (res.ok) {
        const data = await res.json();
        if (data.status === 'REQUEST_DENIED' || data.status === 'OVER_QUERY_LIMIT') {
          googleGeocodeBlockedUntil = Date.now() + GOOGLE_BLOCK_TTL_MS;
        } else if (data.status === 'OK' && data.results?.[0]?.geometry?.location) {
          const loc = data.results[0].geometry.location;
          const coords = { lat: Number(loc.lat), lng: Number(loc.lng) };
          setCache(cacheKey, coords);
          return coords;
        }
      }
    } catch {
      // Fall through to Nominatim
    }
  }

  // 2. OpenStreetMap Nominatim (US first, with abbreviation expansion, then global)
  const expanded = expandAbbreviations(address);
  const queries = [
    `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=${encodeURIComponent(address)}`,
    ...(expanded.toLowerCase() !== address.toLowerCase()
      ? [`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=${encodeURIComponent(expanded)}`]
      : []),
    `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(address)}`,
  ];

  for (const url of queries) {
    try {
      const res = await fetchWithTimeout(url, {
        headers: { 'User-Agent': 'NorthstarFleetDashboard/1.0' },
      });
      if (res.ok) {
        const items = await res.json();
        if (Array.isArray(items) && items.length > 0 && items[0].lat && items[0].lon) {
          const coords = { lat: Number(items[0].lat), lng: Number(items[0].lon) };
          if (Number.isFinite(coords.lat) && Number.isFinite(coords.lng)) {
            setCache(cacheKey, coords);
            return coords;
          }
        }
      }
    } catch {
      // Try next query
    }
  }

  // 3. Photon fallback
  for (const q of expanded !== address ? [address, expanded] : [address]) {
    try {
      const res = await fetchWithTimeout(
        `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=1`,
        { headers: { 'User-Agent': 'NorthstarFleetDashboard/1.0' } }
      );
      if (res.ok) {
        const data = await res.json();
        const coordsArr = data?.features?.[0]?.geometry?.coordinates;
        if (Array.isArray(coordsArr) && coordsArr.length >= 2) {
          const coords = { lat: Number(coordsArr[1]), lng: Number(coordsArr[0]) };
          if (Number.isFinite(coords.lat) && Number.isFinite(coords.lng)) {
            setCache(cacheKey, coords);
            return coords;
          }
        }
      }
    } catch {
      // Ignore and try next
    }
  }

  return null;
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const addresses: string[] = Array.isArray(body?.addresses) ? body.addresses : [];
    const results: Record<string, GeocodeCoords | null> = {};

    for (const addr of addresses) {
      const trimmed = String(addr || '').trim();
      if (!trimmed || trimmed in results) continue;
      results[trimmed] = await geocodeAddress(trimmed);
    }

    return NextResponse.json({ results });
  } catch (error: any) {
    console.error('Geocode POST error:', error);
    return NextResponse.json({ error: error.message || 'Geocoding failed' }, { status: 500 });
  }
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const address = searchParams.get('address');
    if (!address) {
      return NextResponse.json({ error: 'Missing address parameter' }, { status: 400 });
    }
    const coords = await geocodeAddress(address);
    if (!coords) {
      return NextResponse.json({ error: 'Address not found' }, { status: 404 });
    }
    return NextResponse.json(coords);
  } catch (error: any) {
    console.error('Geocode GET error:', error);
    return NextResponse.json({ error: error.message || 'Geocoding failed' }, { status: 500 });
  }
}
