import { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import { ArcLayer, PathLayer, ScatterplotLayer } from '@deck.gl/layers';
import { Crosshair, RotateCcw } from 'lucide-react';
import { getMapStyleUrl, friendlyPartnerRef } from '@/lib/labels';
import { haversineKm } from '@/lib/utils';
import type { RiderTrailSample } from '@/hooks/useOpsStream';
import type { ActiveBatch, AdminOrder, AdminRider, DemandZoneSnapshot, GeoPoint, RestaurantInfo, RouteStop } from '@/types/api';

maplibregl.setWorkerUrl(workerUrl);

const DEFAULT_CENTER: [number, number] = [77.209, 28.6139];

interface DeliveryMapProps {
  dark: boolean;
  className?: string;
  // Single-order tracking mode (Customer / Rider)
  pickup?: GeoPoint | null;
  dropoff?: GeoPoint | null;
  riderLocation?: (GeoPoint & { isOnline?: boolean }) | null;
  routeStops?: RouteStop[] | null;
  searching?: boolean;
  // Fleet overview mode (Admin)
  riders?: AdminRider[];
  riderTrails?: Record<string, RiderTrailSample[]>;
  orders?: AdminOrder[];
  restaurants?: RestaurantInfo[];
  activeBatches?: ActiveBatch[];
  demandZones?: DemandZoneSnapshot[];
  showHeatmap?: boolean;
  selectedOrderId?: string | null;
  showFollowButton?: boolean;
  defaultCenter?: GeoPoint | null;
}

export function DeliveryMap({
  dark,
  className = 'h-80 w-full',
  pickup,
  dropoff,
  riderLocation,
  routeStops,
  searching = false,
  riders,
  riderTrails,
  orders,
  restaurants,
  activeBatches,
  demandZones,
  showHeatmap = false,
  selectedOrderId,
  showFollowButton = false,
  defaultCenter,
}: DeliveryMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const overlayRef = useRef<MapLibreOverlay | null>(null);
  const searchElRef = useRef<HTMLDivElement | null>(null);
  const searchMarkerRef = useRef<maplibregl.Marker | null>(null);
  const autoFittedRef = useRef(false);
  const lastFitKeyRef = useRef('');
  const [ready, setReady] = useState(false);
  const [styleTick, setStyleTick] = useState(0);
  const [follow, setFollow] = useState(false);
  const [hovered, setHovered] = useState<{ x: number; y: number; text: string } | null>(null);

  const isFleetMode = Boolean(riders);

  // Initialize MapLibre once
  useEffect(() => {
    if (!containerRef.current) return;
    const center: [number, number] = riderLocation
      ? [riderLocation.lng, riderLocation.lat]
      : pickup
        ? [pickup.lng, pickup.lat]
        : defaultCenter
          ? [defaultCenter.lng, defaultCenter.lat]
          : DEFAULT_CENTER;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: getMapStyleUrl(dark),
      center,
      zoom: isFleetMode ? 12.8 : 13.5,
      attributionControl: { compact: true },
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: false, showZoom: true }), 'top-right');

    const overlay = new MapLibreOverlay({ interleaved: true, layers: [] });
    map.on('load', () => {
      map.addControl(overlay as unknown as maplibregl.IControl);
      setReady(true);
    });
    map.on('style.load', () => {
      setStyleTick((v) => v + 1);
    });
    map.on('dragstart', () => {
      setFollow(false);
    });

    mapRef.current = map;
    overlayRef.current = overlay;

    const ro = new ResizeObserver(() => map.resize());
    ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
      searchMarkerRef.current?.remove();
      searchMarkerRef.current = null;
      try {
        overlay.finalize();
      } catch {
        // ignore
      }
      map.remove();
      mapRef.current = null;
      overlayRef.current = null;
      setReady(false);
    };
  }, []);

  // Switch basemap seamlessly when theme changes
  const lastDarkRef = useRef(dark);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || lastDarkRef.current === dark) return;
    lastDarkRef.current = dark;
    map.setStyle(getMapStyleUrl(dark));
  }, [dark]);

  // Update GPU layers
  useEffect(() => {
    const overlay = overlayRef.current;
    const map = mapRef.current;
    if (!ready || !overlay || !map) return;

    if (isFleetMode && riders) {
      const ridersById = new Map(riders.map((r) => [r.id, r]));
      const restMap = new Map<string, { id: string; name: string; lat: number; lng: number }>();
      for (const r of restaurants ?? []) restMap.set(r.id, r);
      for (const o of orders ?? []) {
        if (!restMap.has(o.restaurant_id)) {
          restMap.set(o.restaurant_id, {
            id: o.restaurant_id,
            name: o.restaurant_name,
            lat: o.pickup.lat,
            lng: o.pickup.lng,
          });
        }
      }
      const restList = Array.from(restMap.values());

      const trails = Object.entries(riderTrails ?? {})
        .filter(([, pts]) => pts.length >= 2)
        .map(([rid, pts]) => ({
          path: pts.map((p) => [p.lng, p.lat] as [number, number]),
          busy: Boolean(ridersById.get(rid)?.active_count),
        }));

      const arcs: Array<{ source: [number, number]; target: [number, number]; kind: string }> = [];
      for (const o of orders ?? []) {
        if (o.status === 'DELIVERED' || o.status === 'CANCELLED') continue;
        if (o.assigned_rider_id) {
          const r = ridersById.get(o.assigned_rider_id);
          if (r?.location) {
            const dest = o.status === 'PICKED_UP' ? o.dropoff : o.pickup;
            arcs.push({
              source: [r.location.lng, r.location.lat],
              target: [dest.lng, dest.lat],
              kind: selectedOrderId === o.id ? 'selected' : 'active',
            });
          }
        } else if (o.pending_offer) {
          const r = ridersById.get(o.pending_offer.rider_id);
          if (r?.location) {
            arcs.push({
              source: [r.location.lng, r.location.lat],
              target: [o.pickup.lng, o.pickup.lat],
              kind: 'offer',
            });
          }
        }
      }
      for (const b of activeBatches ?? []) {
        for (let i = 0; i < b.route_stops.length - 1; i++) {
          arcs.push({
            source: [b.route_stops[i]!.lng, b.route_stops[i]!.lat],
            target: [b.route_stops[i + 1]!.lng, b.route_stops[i + 1]!.lat],
            kind: 'batch',
          });
        }
      }

      const riderPts = riders.filter((r) => r.location !== null);

      const heatLayers =
        showHeatmap && demandZones && demandZones.length > 0
          ? [
              new ScatterplotLayer<DemandZoneSnapshot>({
                id: 'demand-heatmap',
                data: demandZones,
                getPosition: (z) => [z.center.lng, z.center.lat],
                getRadius: (z) => Math.max(800, z.radius_km * 1000),
                radiusUnits: 'meters',
                getFillColor: (z) => {
                  if (z.severity === 'CRITICAL') return [226, 55, 68, 92];
                  if (z.severity === 'HIGH') return [249, 115, 22, 74];
                  if (z.severity === 'MEDIUM') return [245, 158, 11, 52];
                  return [16, 185, 129, 36];
                },
                getLineColor: (z) => {
                  if (z.severity === 'CRITICAL') return [226, 55, 68, 200];
                  if (z.severity === 'HIGH') return [249, 115, 22, 160];
                  if (z.severity === 'MEDIUM') return [245, 158, 11, 130];
                  return [16, 185, 129, 100];
                },
                stroked: true,
                lineWidthUnits: 'pixels',
                getLineWidth: 1.5,
                pickable: true,
                onHover: (info) => {
                  if (info.object) {
                    const z = info.object;
                    setHovered({
                      x: info.x,
                      y: info.y,
                      text: `${z.area_label} · ${z.severity} · ${z.waiting_orders} waiting / ${z.online_riders} online`,
                    });
                  } else {
                    setHovered(null);
                  }
                },
              }),
            ]
          : [];

      overlay.setProps({
        layers: [
          ...heatLayers,
          new PathLayer({
            id: 'fleet-trails',
            data: trails,
            getPath: (d) => d.path,
            getColor: (d) => (d.busy ? [37, 99, 235, 110] : [5, 150, 105, 85]),
            getWidth: 2,
            widthUnits: 'pixels',
            capRounded: true,
          }),
          new ArcLayer({
            id: 'fleet-arcs',
            data: arcs,
            getSourcePosition: (d) => d.source,
            getTargetPosition: (d) => d.target,
            getSourceColor: (d) =>
              d.kind === 'offer'
                ? [217, 119, 6, 200]
                : d.kind === 'batch'
                  ? [124, 58, 237, 180]
                  : d.kind === 'selected'
                    ? [226, 55, 68, 255]
                    : [37, 99, 235, 130],
            getTargetColor: (d) =>
              d.kind === 'offer' ? [217, 119, 6, 120] : [5, 150, 105, 160],
            getWidth: (d) => (d.kind === 'selected' ? 3 : 2),
            getHeight: 0.16,
          }),
          new ScatterplotLayer({
            id: 'fleet-restaurants',
            data: restList,
            getPosition: (d) => [d.lng, d.lat],
            getRadius: 6,
            radiusUnits: 'pixels',
            getFillColor: [255, 255, 255, 255],
            getLineColor: [226, 55, 68, 255],
            lineWidthUnits: 'pixels',
            getLineWidth: 2.5,
            stroked: true,
            pickable: true,
            onHover: (info) => {
              if (info.object) {
                setHovered({ x: info.x, y: info.y, text: info.object.name });
              } else {
                setHovered(null);
              }
            },
          }),
          new ScatterplotLayer({
            id: 'fleet-riders',
            data: riderPts,
            getPosition: (d) => [d.location!.lng, d.location!.lat],
            getRadius: (d) => (d.active_count > 0 ? 6.5 : 5.5),
            radiusUnits: 'pixels',
            getFillColor: (d) => {
              if (!d.is_online) return [220, 38, 38, 170];
              if (d.active_count > 0) return [37, 99, 235, 240];
              if (d.reserved_count > 0) return [217, 119, 6, 240];
              return [5, 150, 105, 240];
            },
            getLineColor: [255, 255, 255, 255],
            lineWidthUnits: 'pixels',
            getLineWidth: 1.5,
            stroked: true,
            pickable: true,
            onHover: (info) => {
              if (info.object) {
                const r = info.object;
                const label = !r.is_online
                  ? 'Offline'
                  : r.active_count > 0
                    ? `Delivering (${r.active_count}/${r.capacity})`
                    : r.reserved_count > 0
                      ? 'Pending offer'
                      : 'Available';
                setHovered({ x: info.x, y: info.y, text: `${friendlyPartnerRef(r.id)} · ${label}` });
              } else {
                setHovered(null);
              }
            },
          }),
        ],
      });

      if (!autoFittedRef.current && (riderPts.length > 0 || restList.length > 0)) {
        const bounds = new maplibregl.LngLatBounds();
        for (const r of riderPts) bounds.extend([r.location!.lng, r.location!.lat]);
        for (const rest of restList) bounds.extend([rest.lng, rest.lat]);
        map.fitBounds(bounds, { padding: 56, maxZoom: 14, duration: 500 });
        autoFittedRef.current = true;
      }
      return;
    }

    // Single-order tracking mode (Customer / Rider)
    const pts: Array<{ pos: [number, number]; color: [number, number, number, number]; r: number }> = [];
    const arcs: Array<{ source: [number, number]; target: [number, number]; color: [number, number, number, number] }> = [];

    if (pickup) pts.push({ pos: [pickup.lng, pickup.lat], color: [226, 55, 68, 255], r: 7 });
    if (dropoff) pts.push({ pos: [dropoff.lng, dropoff.lat], color: [5, 150, 105, 255], r: 7 });
    if (riderLocation) {
      pts.push({
        pos: [riderLocation.lng, riderLocation.lat],
        color: riderLocation.isOnline === false ? [220, 38, 38, 230] : [37, 99, 235, 255],
        r: 8.5,
      });
    }

    if (routeStops && routeStops.length >= 2) {
      for (let i = 0; i < routeStops.length - 1; i++) {
        arcs.push({
          source: [routeStops[i]!.lng, routeStops[i]!.lat],
          target: [routeStops[i + 1]!.lng, routeStops[i + 1]!.lat],
          color: [37, 99, 235, 210],
        });
      }
    } else if (riderLocation && pickup && dropoff) {
      arcs.push({
        source: [riderLocation.lng, riderLocation.lat],
        target: [pickup.lng, pickup.lat],
        color: [37, 99, 235, 210],
      });
      arcs.push({
        source: [pickup.lng, pickup.lat],
        target: [dropoff.lng, dropoff.lat],
        color: [5, 150, 105, 190],
      });
    } else if (pickup && dropoff) {
      arcs.push({
        source: [pickup.lng, pickup.lat],
        target: [dropoff.lng, dropoff.lat],
        color: [226, 55, 68, 180],
      });
    }

    overlay.setProps({
      layers: [
        new ArcLayer({
          id: 'single-arcs',
          data: arcs,
          getSourcePosition: (d) => d.source,
          getTargetPosition: (d) => d.target,
          getSourceColor: (d) => d.color,
          getTargetColor: (d) => d.color,
          getWidth: 3,
          getHeight: 0.18,
        }),
        new ScatterplotLayer({
          id: 'single-pts',
          data: pts,
          getPosition: (d) => d.pos,
          getRadius: (d) => d.r,
          radiusUnits: 'pixels',
          getFillColor: (d) => d.color,
          getLineColor: [255, 255, 255, 255],
          lineWidthUnits: 'pixels',
          getLineWidth: 2,
          stroked: true,
        }),
      ],
    });

    const fitKey = `${pickup?.lat ?? ''},${pickup?.lng ?? ''}|${dropoff?.lat ?? ''},${dropoff?.lng ?? ''}|${selectedOrderId ?? ''}`;
    if (pts.length > 0 && !follow && lastFitKeyRef.current !== fitKey) {
      const bounds = new maplibregl.LngLatBounds();
      for (const p of pts) bounds.extend(p.pos);
      map.fitBounds(bounds, {
        padding: { top: 52, right: 44, bottom: 72, left: 44 },
        maxZoom: 14.5,
        duration: 400,
      });
      lastFitKeyRef.current = fitKey;
    }
  }, [
    ready,
    styleTick,
    isFleetMode,
    riders,
    riderTrails,
    orders,
    restaurants,
    activeBatches,
    demandZones,
    showHeatmap,
    selectedOrderId,
    pickup,
    dropoff,
    riderLocation,
    routeStops,
    follow,
  ]);

  // Selective search ring when an order is waiting for a delivery partner
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    if (searching && pickup) {
      if (!searchElRef.current) {
        const el = document.createElement('div');
        el.className = 'relative w-0 h-0 pointer-events-none';
        el.innerHTML = '<div class="search-ring"></div><div class="search-ring delay"></div>';
        searchElRef.current = el;
      }
      if (!searchMarkerRef.current) {
        searchMarkerRef.current = new maplibregl.Marker({ element: searchElRef.current, anchor: 'center' })
          .setLngLat([pickup.lng, pickup.lat])
          .addTo(map);
      } else {
        searchMarkerRef.current.setLngLat([pickup.lng, pickup.lat]);
      }
    } else if (searchMarkerRef.current) {
      searchMarkerRef.current.remove();
      searchMarkerRef.current = null;
    }
  }, [ready, searching, pickup]);

  // Optional follow-rider camera
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready || !follow || !riderLocation) return;
    map.easeTo({ center: [riderLocation.lng, riderLocation.lat], duration: 600 });
  }, [ready, follow, riderLocation?.lat, riderLocation?.lng]);

  function handleResetView() {
    const map = mapRef.current;
    if (!map) return;
    setFollow(false);
    const bounds = new maplibregl.LngLatBounds();
    let has = false;
    if (isFleetMode && riders) {
      for (const r of riders) {
        if (r.location) {
          bounds.extend([r.location.lng, r.location.lat]);
          has = true;
        }
      }
      if (restaurants) {
        for (const rest of restaurants) {
          bounds.extend([rest.lng, rest.lat]);
          has = true;
        }
      }
    } else {
      if (pickup) { bounds.extend([pickup.lng, pickup.lat]); has = true; }
      if (dropoff) { bounds.extend([dropoff.lng, dropoff.lat]); has = true; }
      if (riderLocation) { bounds.extend([riderLocation.lng, riderLocation.lat]); has = true; }
    }
    if (has) map.fitBounds(bounds, { padding: 54, maxZoom: 14.5, duration: 450 });
  }

  return (
    <div className={`relative overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-muted)] ${className}`}>
      <div ref={containerRef} className="absolute inset-0 w-full h-full" aria-label="Live delivery map" />

      {hovered && (
        <div
          className="pointer-events-none absolute z-20 rounded-md bg-white dark:bg-[#171A21] border border-[var(--border-color)] shadow-sm px-2 py-1 text-xs font-medium text-gray-900 dark:text-white max-w-[220px] truncate"
          style={{
            left: Math.min(Math.max(8, hovered.x + 10), Math.max(8, (containerRef.current?.clientWidth ?? 400) - 200)),
            top: Math.max(8, hovered.y - 32),
          }}
        >
          {hovered.text}
        </div>
      )}

      {/* Compact Map Actions */}
      <div className="absolute top-3 left-3 z-10 flex items-center gap-1.5">
        <button
          type="button"
          onClick={handleResetView}
          className="inline-flex items-center gap-1 rounded-lg bg-white/95 dark:bg-[#171A21]/95 border border-[var(--border-color)] shadow-xs px-2.5 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 cursor-pointer"
        >
          <RotateCcw className="h-3.5 w-3.5" /> Reset View
        </button>
        {showFollowButton && riderLocation && (
          <button
            type="button"
            onClick={() => setFollow((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-lg border shadow-xs px-2.5 py-1.5 text-xs font-medium cursor-pointer ${
              follow
                ? 'bg-[#E23744] text-white border-[#E23744]'
                : 'bg-white/95 dark:bg-[#171A21]/95 border-[var(--border-color)] text-gray-700 dark:text-gray-200'
            }`}
          >
            <Crosshair className="h-3.5 w-3.5" /> Follow Partner
          </button>
        )}
      </div>

      {/* Clean Plain-English Legend (kept clear of MapLibre bottom-right attribution) */}
      <div className="absolute bottom-8 left-3 sm:bottom-3 z-10 max-w-[calc(100%-24px)] sm:max-w-[calc(100%-210px)] rounded-lg bg-white/92 dark:bg-[#171A21]/92 backdrop-blur border border-[var(--border-color)] shadow-xs px-2 py-1 text-[10px] text-gray-600 dark:text-gray-300 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
        {isFleetMode ? (
          <>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-emerald-600" /> Available
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-blue-600" /> Delivering
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-amber-500" /> Offering
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-red-600" /> Offline
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-white border-2 border-[#E23744]" /> Kitchen
            </span>
          </>
        ) : (
          <>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-[#E23744]" /> Restaurant
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-blue-600" /> Partner
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-emerald-600" /> Drop-off
            </span>
          </>
        )}
        {(() => {
          if (isFleetMode || !pickup || !dropoff) {
            return <span className="text-[10px] text-gray-400">· Straight-line est.</span>;
          }
          const km = haversineKm(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng);
          if (km < 0.05) return null;
          const text = km >= 10 ? `${Math.round(km).toLocaleString()} km` : `${km.toFixed(1)} km`;
          return (
            <span className={`text-[10px] ${km > 25 ? 'font-semibold text-red-600 dark:text-red-400' : 'text-gray-400'}`}>
              · ~{text} straight-line{km > 25 ? ' (out of range)' : ''}
            </span>
          );
        })()}
      </div>
    </div>
  );
}
