import { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { ChevronDown, ChevronRight, LocateFixed, Loader2, MapPin, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { getMapStyleUrl } from '@/lib/labels';
import { cn } from '@/lib/utils';

maplibregl.setWorkerUrl(workerUrl);

export interface SelectedLocation {
  lat: number;
  lng: number;
  formattedAddress: string;
  city?: string;
}

interface SearchResult {
  id: string;
  label: string;
  city?: string;
  lat: number;
  lng: number;
}

interface AddressPickerProps {
  dark?: boolean;
  value: SelectedLocation | null;
  onChange: (loc: SelectedLocation) => void;
  placeholder?: string;
  compact?: boolean;
  heightClass?: string;
  showDevCoords?: boolean;
  defaultCenter?: { lat: number; lng: number; formattedAddress?: string; city?: string } | null;
}

const DEFAULT_FALLBACK: SelectedLocation = {
  lat: 28.6289,
  lng: 77.2191,
  formattedAddress: 'Connaught Place, New Delhi',
  city: 'New Delhi',
};

async function searchPlaces(query: string, signal: AbortSignal): Promise<SearchResult[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  // Primary: Photon (OpenStreetMap, free, CORS-friendly, no key required)
  try {
    const res = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=6&lang=en`, {
      signal,
    });
    if (res.ok) {
      const json = (await res.json()) as {
        features?: Array<{
          geometry?: { coordinates?: [number, number] };
          properties?: {
            osm_id?: number;
            name?: string;
            street?: string;
            district?: string;
            city?: string;
            state?: string;
            postcode?: string;
            country?: string;
          };
        }>;
      };
      const results: SearchResult[] = [];
      for (const f of json.features ?? []) {
        const coords = f.geometry?.coordinates;
        if (!coords || coords.length < 2) continue;
        const p = f.properties ?? {};
        const label = [p.name, p.street, p.district, p.city, p.state, p.postcode]
          .filter((part, idx, arr) => Boolean(part) && arr.indexOf(part) === idx)
          .join(', ');
        if (!label) continue;
        results.push({
          id: `${p.osm_id ?? ''}-${coords[0]}-${coords[1]}`,
          label,
          city: p.city || p.state || undefined,
          lat: Number(coords[1].toFixed(6)),
          lng: Number(coords[0].toFixed(6)),
        });
      }
      if (results.length > 0) return results;
    }
  } catch {
    if (signal.aborted) return [];
  }

  // Fallback: Nominatim OpenStreetMap search
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`,
      { signal, headers: { Accept: 'application/json' } },
    );
    if (!res.ok) return [];
    const arr = (await res.json()) as Array<{
      place_id: number;
      display_name: string;
      lat: string;
      lon: string;
    }>;
    return arr.map((item) => ({
      id: `nom-${item.place_id}`,
      label: item.display_name,
      lat: Number(Number(item.lat).toFixed(6)),
      lng: Number(Number(item.lon).toFixed(6)),
    }));
  } catch {
    return [];
  }
}

async function reverseGeocode(lat: number, lng: number): Promise<{ address: string; city?: string } | null> {
  try {
    const res = await fetch(
      `https://photon.komoot.io/reverse?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&lang=en`,
    );
    if (res.ok) {
      const json = (await res.json()) as {
        features?: Array<{
          properties?: {
            name?: string;
            street?: string;
            district?: string;
            city?: string;
            state?: string;
            postcode?: string;
          };
        }>;
      };
      const p = json.features?.[0]?.properties;
      if (p) {
        const address = [p.name, p.street, p.district, p.city, p.state, p.postcode]
          .filter((part, idx, arr) => Boolean(part) && arr.indexOf(part) === idx)
          .join(', ');
        if (address) return { address, city: p.city || p.state || undefined };
      }
    }
  } catch {
    // Graceful fallback handled below
  }
  return null;
}

export function AddressPicker({
  dark = false,
  value,
  onChange,
  placeholder = 'Search locality, street, city, or PIN code…',
  compact = false,
  heightClass = 'h-48',
  showDevCoords = true,
  defaultCenter = null,
}: AddressPickerProps) {
  const initialCenter = value ?? (defaultCenter ? {
    lat: defaultCenter.lat,
    lng: defaultCenter.lng,
    formattedAddress: defaultCenter.formattedAddress ?? DEFAULT_FALLBACK.formattedAddress,
    city: defaultCenter.city,
  } : DEFAULT_FALLBACK);
  const [query, setQuery] = useState(value?.formattedAddress ?? '');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [locating, setLocating] = useState(false);
  const [geoMessage, setGeoMessage] = useState<string | null>(null);
  const [showDev, setShowDev] = useState(false);
  const [manualLat, setManualLat] = useState(String(initialCenter.lat));
  const [manualLng, setManualLng] = useState(String(initialCenter.lng));

  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markerRef = useRef<maplibregl.Marker | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const activeCoords = initialCenter;

  // Keep query text synced when parent selects a saved address
  useEffect(() => {
    if (value?.formattedAddress) {
      setManualLat(String(value.lat));
      setManualLng(String(value.lng));
    }
  }, [value?.lat, value?.lng, value?.formattedAddress]);

  // Debounced autocomplete search
  useEffect(() => {
    if (query.trim().length < 2 || query.trim() === value?.formattedAddress?.trim()) {
      setResults([]);
      return;
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(async () => {
      setSearching(true);
      setGeoMessage(null);
      const hits = await searchPlaces(query, ctrl.signal);
      if (!ctrl.signal.aborted) {
        setResults(hits);
        if (hits.length === 0) {
          setGeoMessage('No matching places found — you can drag or tap the map pin directly.');
        }
        setSearching(false);
      }
    }, 350);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [query, value?.formattedAddress]);

  async function applyPin(lat: number, lng: number, explicitLabel?: string, explicitCity?: string) {
    const cleanLat = Number(lat.toFixed(6));
    const cleanLng = Number(lng.toFixed(6));
    let label = explicitLabel;
    let city = explicitCity;
    if (!label) {
      const rev = await reverseGeocode(cleanLat, cleanLng);
      label = rev?.address ?? 'Pinned map location';
      city = rev?.city;
    }
    setQuery(label);
    setResults([]);
    setGeoMessage(null);
    onChangeRef.current({ lat: cleanLat, lng: cleanLng, formattedAddress: label, city });
  }

  // Initialize interactive MapLibre map with draggable pin
  useEffect(() => {
    if (!mapContainerRef.current) return;
    const map = new maplibregl.Map({
      container: mapContainerRef.current,
      style: getMapStyleUrl(dark),
      center: [activeCoords.lng, activeCoords.lat],
      zoom: 13,
      attributionControl: { compact: true },
    });

    const marker = new maplibregl.Marker({ color: '#E23744', draggable: true })
      .setLngLat([activeCoords.lng, activeCoords.lat])
      .addTo(map);

    marker.on('dragend', () => {
      const pos = marker.getLngLat();
      void applyPin(pos.lat, pos.lng);
    });

    map.on('click', (e) => {
      marker.setLngLat(e.lngLat);
      void applyPin(e.lngLat.lat, e.lngLat.lng);
    });

    mapRef.current = map;
    markerRef.current = marker;

    const ro = new ResizeObserver(() => map.resize());
    ro.observe(mapContainerRef.current);

    return () => {
      ro.disconnect();
      marker.remove();
      map.remove();
      mapRef.current = null;
      markerRef.current = null;
    };
  }, []);

  const mapStyleInitRef = useRef(dark);
  useEffect(() => {
    if (mapStyleInitRef.current === dark) return;
    mapStyleInitRef.current = dark;
    if (mapRef.current) {
      mapRef.current.setStyle(getMapStyleUrl(dark));
    }
  }, [dark]);

  useEffect(() => {
    if (mapRef.current && markerRef.current && value) {
      markerRef.current.setLngLat([value.lng, value.lat]);
      mapRef.current.easeTo({ center: [value.lng, value.lat], duration: 450 });
    }
  }, [value?.lat, value?.lng]);

  // Keep map & manual coordinate fields synced to active defaultCenter before user picks a pin.
  useEffect(() => {
    if (value || !defaultCenter) return;
    setManualLat(String(defaultCenter.lat));
    setManualLng(String(defaultCenter.lng));
    if (mapRef.current && markerRef.current) {
      markerRef.current.setLngLat([defaultCenter.lng, defaultCenter.lat]);
      mapRef.current.jumpTo({ center: [defaultCenter.lng, defaultCenter.lat] });
    }
  }, [value, defaultCenter?.lat, defaultCenter?.lng]);

  function handleUseGps() {
    if (!navigator.geolocation) {
      setGeoMessage('Browser GPS is unavailable here. Search a place or drop a pin on the map.');
      return;
    }
    setLocating(true);
    setGeoMessage(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        void applyPin(pos.coords.latitude, pos.coords.longitude);
      },
      () => {
        setLocating(false);
        setGeoMessage('Location permission denied. Search your locality or drag the map pin.');
      },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  }

  return (
    <div className="space-y-2.5">
      <div className="relative flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="h-4 w-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={placeholder}
            aria-label="Search address"
            className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] pl-9 pr-8 text-xs text-gray-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
          />
          {searching && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400 absolute right-2.5 top-1/2 -translate-y-1/2" />
          )}
        </div>
        <Button type="button" size="xs" variant="outline" onClick={handleUseGps} disabled={locating} className="h-9 shrink-0">
          {locating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LocateFixed className="h-3.5 w-3.5 text-[#E23744]" />}
          <span className="hidden sm:inline">Use GPS</span>
        </Button>

        {results.length > 0 && (
          <ul className="absolute left-0 right-0 top-10 z-30 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] shadow-lg max-h-52 overflow-y-auto divide-y divide-[var(--border-color)]">
            {results.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => void applyPin(item.lat, item.lng, item.label, item.city)}
                  className="w-full px-3 py-2 text-left text-xs text-gray-800 dark:text-gray-100 hover:bg-[var(--bg-muted)] flex items-start gap-2 cursor-pointer"
                >
                  <MapPin className="h-3.5 w-3.5 text-[#E23744] shrink-0 mt-0.5" />
                  <span className="line-clamp-2">{item.label}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {geoMessage && (
        <p className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 rounded-lg px-2.5 py-1.5">
          {geoMessage}
        </p>
      )}

      <div className={cn('relative w-full rounded-xl overflow-hidden border border-[var(--border-color)] bg-[var(--bg-muted)]', heightClass)}>
        <div ref={mapContainerRef} className="w-full h-full" />
        <div className="pointer-events-none absolute top-2 left-2 rounded-md bg-white/92 dark:bg-[#171A21]/92 px-2 py-1 text-[10px] font-medium text-gray-700 dark:text-gray-200 border border-[var(--border-color)] shadow-xs">
          Tap map or drag pin to adjust exact doorstep
        </div>
      </div>

      {value && !compact && (
        <div className="flex items-start gap-2 rounded-lg bg-[var(--bg-muted)] px-3 py-2 text-xs text-gray-700 dark:text-gray-200">
          <MapPin className="h-3.5 w-3.5 text-[#E23744] shrink-0 mt-0.5" />
          <span className="line-clamp-2">{value.formattedAddress}</span>
        </div>
      )}

      {showDevCoords && (
        <div>
          <button
            type="button"
            onClick={() => setShowDev((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] text-gray-400 hover:text-gray-600 cursor-pointer"
          >
            {showDev ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            Developer tools (coordinates)
          </button>
          {showDev && (
            <div className="mt-1.5 grid grid-cols-3 gap-2 text-[11px]">
              <input
                value={manualLat}
                onChange={(e) => setManualLat(e.target.value)}
                aria-label="Manual latitude"
                className="h-8 rounded border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 font-mono"
              />
              <input
                value={manualLng}
                onChange={(e) => setManualLng(e.target.value)}
                aria-label="Manual longitude"
                className="h-8 rounded border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 font-mono"
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  const lat = Number(manualLat);
                  const lng = Number(manualLng);
                  if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -85.05112878 && lat <= 85.05112878 && lng >= -180 && lng <= 180) {
                    void applyPin(lat, lng);
                  } else {
                    setGeoMessage('Enter valid latitude (-85.0511 to 85.0511) and longitude (-180 to 180).');
                  }
                }}
              >
                Apply Pin
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
