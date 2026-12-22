import { useEffect, useMemo, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import { ArcLayer, PathLayer, ScatterplotLayer } from '@deck.gl/layers';
import {
  Crosshair,
  Layers,
  Navigation,
  Radio,
  RotateCcw,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn, formatCoord, formatEta, shortId, statusColorClasses } from '@/lib/utils';
import type { RiderTrailSample } from '@/hooks/useOpsStream';
import type { TrackingStreamState } from '@/hooks/useOrderTracking';
import type { ActiveBatch, AdminOrder, AdminRider, RestaurantInfo } from '@/types/api';

// MapLibre v6 + Vite worker registration (prevents blank canvas / worker load errors).
maplibregl.setWorkerUrl(workerUrl);

const DARK_STYLE_URL = 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';
const DEFAULT_CENTER: [number, number] = [77.209, 28.6139]; // [lng, lat]
const DEFAULT_ZOOM = 12.6;

interface LiveCityMapProps {
  riders: AdminRider[];
  riderTrails: Record<string, RiderTrailSample[]>;
  orders: AdminOrder[];
  restaurants: RestaurantInfo[];
  activeBatches: ActiveBatch[];
  selectedOrder: AdminOrder | null;
  tracking: TrackingStreamState;
  onSelectOrder: (orderId: string | null) => void;
}

interface ArcDatum {
  source: [number, number];
  target: [number, number];
  kind: 'pending_offer' | 'active_delivery' | 'selected_leg' | 'batch_leg';
}

interface TrailDatum {
  path: Array<[number, number]>;
  busy: boolean;
}

export function LiveCityMap({
  riders,
  riderTrails,
  orders,
  restaurants,
  activeBatches,
  selectedOrder,
  tracking,
  onSelectOrder,
}: LiveCityMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const overlayRef = useRef<MapLibreOverlay | null>(null);
  const radarElRef = useRef<HTMLDivElement | null>(null);
  const radarMarkerRef = useRef<maplibregl.Marker | null>(null);
  const hasAutoFitRef = useRef(false);

  const [mapReady, setMapReady] = useState(false);
  const [tileError, setTileError] = useState<string | null>(null);
  const [webglError, setWebglError] = useState<string | null>(null);
  const [followRider, setFollowRider] = useState(false);
  const [showTrails, setShowTrails] = useState(true);
  const [showBatches, setShowBatches] = useState(true);
  const [hoveredTip, setHoveredTip] = useState<{ x: number; y: number; text: string } | null>(null);

  // Deduplicate restaurants from snapshot + orders
  const uniqueRestaurants = useMemo(() => {
    const map = new Map<string, { id: string; name: string; lat: number; lng: number }>();
    for (const r of restaurants) map.set(r.id, r);
    for (const o of orders) {
      if (!map.has(o.restaurant_id)) {
        map.set(o.restaurant_id, {
          id: o.restaurant_id,
          name: o.restaurant_name,
          lat: o.pickup.lat,
          lng: o.pickup.lng,
        });
      }
    }
    return Array.from(map.values());
  }, [restaurants, orders]);

  // Initialize MapLibre v6 + deck.gl MapLibreOverlay once
  useEffect(() => {
    if (!containerRef.current) return;

    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
      if (!gl) {
        setWebglError('WebGL is unavailable in this browser; live GPU map cannot initialize.');
        return;
      }
    } catch {
      setWebglError('Unable to probe WebGL context.');
      return;
    }

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: DARK_STYLE_URL,
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      pitch: 0,
      attributionControl: { compact: true },
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: true, showZoom: true }), 'top-right');

    const overlay = new MapLibreOverlay({
      interleaved: true,
      layers: [],
    });

    map.on('load', () => {
      map.addControl(overlay as unknown as maplibregl.IControl);
      setMapReady(true);
      setTileError(null);
    });

    map.on('error', (e: { error?: { message?: string } }) => {
      if (e?.error?.message?.toLowerCase().includes('style') || e?.error?.message?.toLowerCase().includes('fetch')) {
        setTileError('Vector basemap tiles failed to load; showing live overlay coordinates.');
      }
    });

    mapRef.current = map;
    overlayRef.current = overlay;

    const ro = new ResizeObserver(() => {
      map.resize();
    });
    ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
      radarMarkerRef.current?.remove();
      radarMarkerRef.current = null;
      try {
        overlay.finalize();
      } catch {
        // ignore cleanup races
      }
      map.remove();
      mapRef.current = null;
      overlayRef.current = null;
      setMapReady(false);
    };
  }, []);

  // Build GPU deck.gl layers
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay || !mapReady) return;

    const ridersById = new Map(riders.map((r) => [r.id, r]));

    // 1. Fleet trails (GPU PathLayer — lightweight, zero DOM overhead for 100+ riders)
    const trailsData: TrailDatum[] = [];
    if (showTrails) {
      for (const [rid, samples] of Object.entries(riderTrails)) {
        if (samples.length < 2) continue;
        const r = ridersById.get(rid);
        trailsData.push({
          path: samples.map((s) => [s.lng, s.lat]),
          busy: Boolean(r && r.active_count > 0),
        });
      }
    }

    // 2. Dispatch & Delivery Arcs (straight-line estimated vectors, labeled honestly in legend)
    const arcs: ArcDatum[] = [];
    for (const o of orders) {
      if (o.status === 'DELIVERED' || o.status === 'CANCELLED') continue;
      if (o.pending_offer) {
        const offeredRider = ridersById.get(o.pending_offer.rider_id);
        if (offeredRider?.location) {
          arcs.push({
            source: [offeredRider.location.lng, offeredRider.location.lat],
            target: [o.pickup.lng, o.pickup.lat],
            kind: 'pending_offer',
          });
        }
      }
      if (o.assigned_rider_id) {
        const ar = ridersById.get(o.assigned_rider_id);
        if (ar?.location) {
          const isSelected = selectedOrder?.id === o.id;
          if (o.status === 'PICKED_UP') {
            arcs.push({
              source: [ar.location.lng, ar.location.lat],
              target: [o.dropoff.lng, o.dropoff.lat],
              kind: isSelected ? 'selected_leg' : 'active_delivery',
            });
          } else {
            arcs.push({
              source: [ar.location.lng, ar.location.lat],
              target: [o.pickup.lng, o.pickup.lat],
              kind: isSelected ? 'selected_leg' : 'active_delivery',
            });
          }
        }
      }
    }

    if (showBatches) {
      for (const b of activeBatches) {
        for (let i = 0; i < b.route_stops.length - 1; i++) {
          const a = b.route_stops[i]!;
          const c = b.route_stops[i + 1]!;
          arcs.push({
            source: [a.lng, a.lat],
            target: [c.lng, c.lat],
            kind: 'batch_leg',
          });
        }
      }
    }

    // Include live SSE rider position override for selected order
    const liveSelectedLoc = tracking.snapshot?.rider_location;
    const riderPoints = riders
      .filter((r) => r.location !== null)
      .map((r) => {
        if (liveSelectedLoc && liveSelectedLoc.rider_id === r.id) {
          return {
            ...r,
            is_online: liveSelectedLoc.is_online,
            location: { lat: liveSelectedLoc.lat, lng: liveSelectedLoc.lng },
          };
        }
        return r;
      });

    const layers = [
      ...(showTrails
        ? [
            new PathLayer<TrailDatum>({
              id: 'fleet-trails',
              data: trailsData,
              getPath: (d) => d.path,
              getColor: (d) => (d.busy ? [59, 130, 246, 130] : [16, 185, 129, 95]),
              getWidth: 2,
              widthUnits: 'pixels',
              capRounded: true,
              jointRounded: true,
            }),
          ]
        : []),

      new ArcLayer<ArcDatum>({
        id: 'dispatch-arcs',
        data: arcs,
        getSourcePosition: (d) => d.source,
        getTargetPosition: (d) => d.target,
        getSourceColor: (d) => {
          if (d.kind === 'pending_offer') return [245, 158, 11, 210];
          if (d.kind === 'batch_leg') return [168, 85, 247, 190];
          if (d.kind === 'selected_leg') return [96, 165, 250, 255];
          return [59, 130, 246, 115];
        },
        getTargetColor: (d) => {
          if (d.kind === 'pending_offer') return [245, 158, 11, 140];
          if (d.kind === 'batch_leg') return [59, 130, 246, 190];
          if (d.kind === 'selected_leg') return [16, 185, 129, 255];
          return [59, 130, 246, 60];
        },
        getWidth: (d) => (d.kind === 'selected_leg' ? 3 : d.kind === 'pending_offer' ? 2 : 1.5),
        getHeight: (d) => (d.kind === 'selected_leg' ? 0.25 : 0.14),
        pickable: false,
      }),

      new ScatterplotLayer<(typeof uniqueRestaurants)[number]>({
        id: 'restaurants',
        data: uniqueRestaurants,
        getPosition: (d) => [d.lng, d.lat],
        getRadius: 5,
        radiusUnits: 'pixels',
        getFillColor: [24, 24, 27, 240],
        getLineColor: [245, 158, 11, 230],
        lineWidthUnits: 'pixels',
        getLineWidth: 2,
        stroked: true,
        pickable: true,
        onHover: (info) => {
          if (info.object) {
            setHoveredTip({ x: info.x, y: info.y, text: `Restaurant: ${info.object.name}` });
          } else {
            setHoveredTip(null);
          }
        },
      }),

      ...(selectedOrder
        ? [
            new ScatterplotLayer<AdminOrder>({
              id: 'selected-dropoff',
              data: [selectedOrder],
              getPosition: (d) => [d.dropoff.lng, d.dropoff.lat],
              getRadius: 7,
              radiusUnits: 'pixels',
              getFillColor: [16, 185, 129, 220],
              getLineColor: [9, 9, 11, 255],
              lineWidthUnits: 'pixels',
              getLineWidth: 2,
              stroked: true,
            }),
          ]
        : []),

      new ScatterplotLayer<AdminRider>({
        id: 'fleet-riders',
        data: riderPoints,
        getPosition: (d) => [d.location!.lng, d.location!.lat],
        getRadius: (d) => {
          const isSelectedRider = selectedOrder?.assigned_rider_id === d.id;
          if (isSelectedRider) return 8;
          return d.active_count > 0 ? 5.5 : 4.5;
        },
        radiusUnits: 'pixels',
        getFillColor: (d) => {
          if (!d.is_online) return [239, 68, 68, 165]; // red: offline / stale >60s
          if (d.active_count >= 2) return [59, 130, 246, 255]; // blue: batched busy
          if (d.active_count > 0) return [96, 165, 250, 240]; // blue: busy
          if (d.reserved_count > 0) return [245, 158, 11, 240]; // amber: pending offer reserved
          return [16, 185, 129, 240]; // emerald: free & online
        },
        getLineColor: (d) =>
          selectedOrder?.assigned_rider_id === d.id ? [255, 255, 255, 255] : [9, 9, 11, 220],
        lineWidthUnits: 'pixels',
        getLineWidth: (d) => (selectedOrder?.assigned_rider_id === d.id ? 2 : 1),
        stroked: true,
        pickable: true,
        onHover: (info) => {
          if (info.object) {
            const r = info.object;
            const stateLabel = !r.is_online
              ? `OFFLINE (${r.last_ping_age_seconds ?? '>60'}s)`
              : r.active_count > 0
                ? `BUSY ${r.active_count}/${r.capacity}`
                : r.reserved_count > 0
                  ? `RESERVED ${r.reserved_count}/${r.capacity}`
                  : `FREE 0/${r.capacity}`;
            setHoveredTip({ x: info.x, y: info.y, text: `Rider ${shortId(r.id, 6)} · ${stateLabel}` });
          } else {
            setHoveredTip(null);
          }
        },
      }),
    ];

    overlay.setProps({ layers });
  }, [
    mapReady,
    riders,
    riderTrails,
    orders,
    uniqueRestaurants,
    activeBatches,
    selectedOrder,
    tracking.snapshot,
    showTrails,
    showBatches,
  ]);

  // Auto-fit once when real riders/restaurants first arrive
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || hasAutoFitRef.current) return;
    const pts: Array<[number, number]> = [];
    for (const r of riders) {
      if (r.location) pts.push([r.location.lng, r.location.lat]);
    }
    for (const rest of uniqueRestaurants) pts.push([rest.lng, rest.lat]);
    if (pts.length === 0) return;

    const bounds = new maplibregl.LngLatBounds();
    for (const p of pts) bounds.extend(p);
    map.fitBounds(bounds, { padding: 64, maxZoom: 13.8, duration: 600 });
    hasAutoFitRef.current = true;
  }, [mapReady, riders, uniqueRestaurants]);

  // Selective MapRadar ONLY for a single selected READY order searching for a rider
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    const shouldRadar = Boolean(
      selectedOrder &&
        selectedOrder.status === 'READY' &&
        !selectedOrder.assigned_rider_id &&
        (selectedOrder.dispatch_status === 'WAITING' || selectedOrder.dispatch_status === 'OFFERED'),
    );

    if (shouldRadar && selectedOrder) {
      if (!radarElRef.current) {
        const el = document.createElement('div');
        el.className = 'relative w-0 h-0 pointer-events-none';
        el.innerHTML = '<div class="radar-ring"></div><div class="radar-ring delayed"></div>';
        radarElRef.current = el;
      }
      if (!radarMarkerRef.current) {
        radarMarkerRef.current = new maplibregl.Marker({ element: radarElRef.current, anchor: 'center' })
          .setLngLat([selectedOrder.pickup.lng, selectedOrder.pickup.lat])
          .addTo(map);
      } else {
        radarMarkerRef.current.setLngLat([selectedOrder.pickup.lng, selectedOrder.pickup.lat]);
      }
    } else if (radarMarkerRef.current) {
      radarMarkerRef.current.remove();
      radarMarkerRef.current = null;
    }
  }, [mapReady, selectedOrder]);

  // Optional MapCameraFollow for selected rider tracking
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !followRider) return;
    const loc = tracking.snapshot?.rider_location;
    if (!loc) return;
    map.easeTo({ center: [loc.lng, loc.lat], duration: 700 });
  }, [mapReady, followRider, tracking.snapshot?.rider_location?.lat, tracking.snapshot?.rider_location?.lng]);

  // Focus selected order when user clicks a new order
  const lastFocusedOrderRef = useRef<string | null>(null);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !selectedOrder) return;
    if (lastFocusedOrderRef.current === selectedOrder.id) return;
    lastFocusedOrderRef.current = selectedOrder.id;
    const bounds = new maplibregl.LngLatBounds();
    bounds.extend([selectedOrder.pickup.lng, selectedOrder.pickup.lat]);
    bounds.extend([selectedOrder.dropoff.lng, selectedOrder.dropoff.lat]);
    map.fitBounds(bounds, { padding: 110, maxZoom: 14.5, duration: 550 });
  }, [mapReady, selectedOrder]);

  function handleResetView() {
    const map = mapRef.current;
    if (!map) return;
    setFollowRider(false);
    const pts: Array<[number, number]> = [];
    for (const r of riders) if (r.location) pts.push([r.location.lng, r.location.lat]);
    for (const rest of uniqueRestaurants) pts.push([rest.lng, rest.lat]);
    if (pts.length > 0) {
      const bounds = new maplibregl.LngLatBounds();
      for (const p of pts) bounds.extend(p);
      map.fitBounds(bounds, { padding: 64, maxZoom: 13.8, duration: 550 });
    } else {
      map.flyTo({ center: DEFAULT_CENTER, zoom: DEFAULT_ZOOM, duration: 500 });
    }
  }

  const snap = tracking.snapshot;
  const activeStatus = snap?.status ?? selectedOrder?.status;
  const statusStyles = activeStatus ? statusColorClasses(activeStatus) : null;

  return (
    <section className="relative flex-1 min-h-[360px] h-full bg-[#09090B] overflow-hidden">
      <div ref={containerRef} className="absolute inset-0 w-full h-full" aria-label="Live city dispatch map" />

      {/* WebGL unavailable fallback */}
      {webglError && (
        <div className="absolute inset-0 flex items-center justify-center bg-[#09090B]/95 p-6 text-center z-20">
          <div className="max-w-sm border border-[#27272A] bg-[#18181B] rounded-lg p-5">
            <p className="text-sm font-medium text-red-400">WebGL Map Unavailable</p>
            <p className="mt-1 text-xs text-zinc-400">{webglError}</p>
          </div>
        </div>
      )}

      {/* Tile warning */}
      {tileError && (
        <div className="absolute top-3 left-3 z-10 rounded border border-amber-500/30 bg-[#18181B]/95 px-2.5 py-1 text-[10px] text-amber-300">
          {tileError}
        </div>
      )}

      {/* Hover tooltip */}
      {hoveredTip && (
        <div
          className="pointer-events-none absolute z-30 rounded border border-[#27272A] bg-[#09090B]/95 px-2 py-1 text-[10px] font-mono-tabular text-zinc-100"
          style={{ left: hoveredTip.x + 12, top: hoveredTip.y - 26 }}
        >
          {hoveredTip.text}
        </div>
      )}

      {/* Top-left compact map layer toggles */}
      <div className="absolute top-3 left-3 z-10 flex items-center gap-1.5 flex-wrap">
        <Button
          size="xs"
          variant={showTrails ? 'default' : 'outline'}
          onClick={() => setShowTrails((v) => !v)}
          title="Toggle GPU rider movement trails"
        >
          <Navigation className="h-3 w-3" /> Trails
        </Button>
        <Button
          size="xs"
          variant={showBatches ? 'default' : 'outline'}
          onClick={() => setShowBatches((v) => !v)}
          title="Toggle active batch routes"
        >
          <Layers className="h-3 w-3" /> Batches ({activeBatches.length})
        </Button>
        <Button size="xs" variant="outline" onClick={handleResetView} title="Fit fleet bounds">
          <RotateCcw className="h-3 w-3" /> Fit Fleet
        </Button>
      </div>

      {/* Bottom-left compact legend (clearly notes straight-line vector estimation) */}
      <div className="hidden sm:flex absolute bottom-3 left-3 z-10 flex-col gap-1.5 rounded-md border border-[#27272A] bg-[#18181B]/92 backdrop-blur px-2.5 py-2 text-[10px] text-zinc-300">
        <div className="flex items-center gap-3 flex-wrap">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-emerald-400" /> Free
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-blue-400" /> Busy
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-amber-400" /> Offer
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-red-400" /> Offline (&gt;60s)
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-[#18181B] border-2 border-amber-400" /> Restaurant
          </span>
        </div>
        <div className="text-[9px] text-zinc-500">
          Arcs represent approximate straight-line dispatch vectors (Haversine ETA, not live turn-by-turn routing).
        </div>
      </div>

      {/* Selected Order Live Tracking Overlay Card */}
      {selectedOrder && (
        <div className="absolute bottom-3 right-3 z-10 w-[min(320px,calc(100%-24px))] rounded-md border border-[#27272A] bg-[#18181B]/95 backdrop-blur p-3 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="font-mono-tabular text-xs font-semibold text-zinc-100">
                  #{shortId(selectedOrder.id)}
                </span>
                {statusStyles && activeStatus && (
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[9px] font-medium border uppercase',
                      statusStyles.bg,
                      statusStyles.text,
                      statusStyles.border,
                    )}
                  >
                    {activeStatus}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-zinc-400 truncate mt-0.5">{selectedOrder.restaurant_name}</p>
            </div>
            <div className="flex items-center gap-1">
              <Button
                size="icon"
                variant={followRider ? 'emerald' : 'ghost'}
                onClick={() => setFollowRider((v) => !v)}
                aria-label="Follow selected rider"
                title="Follow assigned rider camera"
              >
                <Crosshair className="h-3.5 w-3.5" />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                onClick={() => {
                  setFollowRider(false);
                  onSelectOrder(null);
                }}
                aria-label="Close order tracking"
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-1.5 rounded border border-[#27272A] bg-[#09090B] p-2 text-[10px]">
            <div>
              <div className="text-zinc-500 uppercase text-[9px]">Live ETA</div>
              <div className="font-mono-tabular text-zinc-100 font-semibold mt-0.5">
                {formatEta(snap?.eta.eta_seconds)}
              </div>
            </div>
            <div>
              <div className="text-zinc-500 uppercase text-[9px]">Distance</div>
              <div className="font-mono-tabular text-zinc-100 font-semibold mt-0.5">
                {snap?.eta.distance_km !== null && snap?.eta.distance_km !== undefined
                  ? `${snap.eta.distance_km.toFixed(2)} km`
                  : '—'}
              </div>
            </div>
            <div>
              <div className="text-zinc-500 uppercase text-[9px]">SSE Stream</div>
              <div
                className={cn(
                  'font-mono-tabular font-semibold mt-0.5 uppercase',
                  tracking.connectionState === 'live'
                    ? 'text-emerald-400'
                    : tracking.connectionState === 'reconnecting'
                      ? 'text-amber-400'
                      : 'text-zinc-400',
                )}
              >
                {tracking.connectionState}
              </div>
            </div>
          </div>

          {snap?.rider_location ? (
            <div className="flex items-center justify-between text-[10px] font-mono-tabular">
              <span className="text-zinc-400 flex items-center gap-1">
                <Radio
                  className={cn(
                    'h-3 w-3',
                    snap.rider_location.is_online ? 'text-emerald-400' : 'text-red-400',
                  )}
                />
                {formatCoord(snap.rider_location.lat)}, {formatCoord(snap.rider_location.lng)}
              </span>
              <Badge variant={snap.rider_location.is_online ? 'emerald' : 'red'}>
                {snap.rider_location.is_online
                  ? `Fresh ${snap.rider_location.age_seconds ?? 0}s`
                  : `Stale ${snap.rider_location.age_seconds ?? '>60'}s`}
              </Badge>
            </div>
          ) : (
            <div className="text-[10px] text-zinc-500">
              {selectedOrder.status === 'READY'
                ? 'Searching nearest online rider within expanding radius…'
                : 'No live rider assigned yet.'}
            </div>
          )}

          {tracking.events.length > 0 && (
            <div className="max-h-20 overflow-y-auto border-t border-[#27272A] pt-1.5 space-y-0.5">
              {tracking.events.slice(0, 4).map((ev) => (
                <div key={ev.id} className="flex items-center justify-between gap-2 text-[9px] font-mono-tabular">
                  <span className="text-emerald-400 uppercase shrink-0">{ev.type}</span>
                  <span className="text-zinc-400 truncate">{ev.summary}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
