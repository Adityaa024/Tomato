import { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import { ArcLayer, ScatterplotLayer } from '@deck.gl/layers';
import type { GeoPoint, RouteStop } from '@/types/api';

maplibregl.setWorkerUrl(workerUrl);

const DARK_STYLE_URL = 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';

interface MiniOrderMapProps {
  pickup?: GeoPoint | null;
  dropoff?: GeoPoint | null;
  riderLocation?: (GeoPoint & { isOnline?: boolean }) | null;
  routeStops?: RouteStop[] | null;
  className?: string;
}

export function MiniOrderMap({
  pickup,
  dropoff,
  riderLocation,
  routeStops,
  className = 'h-64 w-full',
}: MiniOrderMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const overlayRef = useRef<MapLibreOverlay | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!containerRef.current) return;
    const center: [number, number] = riderLocation
      ? [riderLocation.lng, riderLocation.lat]
      : pickup
        ? [pickup.lng, pickup.lat]
        : [77.209, 28.6139];

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: DARK_STYLE_URL,
      center,
      zoom: 13.5,
      attributionControl: { compact: true },
    });

    const overlay = new MapLibreOverlay({ interleaved: true, layers: [] });
    map.on('load', () => {
      map.addControl(overlay as unknown as maplibregl.IControl);
      setReady(true);
    });

    mapRef.current = map;
    overlayRef.current = overlay;
    const ro = new ResizeObserver(() => map.resize());
    ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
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

  useEffect(() => {
    const map = mapRef.current;
    const overlay = overlayRef.current;
    if (!ready || !map || !overlay) return;

    const points: Array<{ pos: [number, number]; color: [number, number, number, number]; radius: number }> = [];
    const arcs: Array<{ source: [number, number]; target: [number, number]; color: [number, number, number, number] }> = [];

    if (pickup) points.push({ pos: [pickup.lng, pickup.lat], color: [245, 158, 11, 240], radius: 7 });
    if (dropoff) points.push({ pos: [dropoff.lng, dropoff.lat], color: [16, 185, 129, 240], radius: 7 });
    if (riderLocation) {
      points.push({
        pos: [riderLocation.lng, riderLocation.lat],
        color: riderLocation.isOnline === false ? [239, 68, 68, 220] : [59, 130, 246, 255],
        radius: 8,
      });
    }

    if (routeStops && routeStops.length >= 2) {
      for (let i = 0; i < routeStops.length - 1; i++) {
        arcs.push({
          source: [routeStops[i]!.lng, routeStops[i]!.lat],
          target: [routeStops[i + 1]!.lng, routeStops[i + 1]!.lat],
          color: [168, 85, 247, 210],
        });
      }
    } else if (riderLocation && pickup && dropoff) {
      arcs.push({
        source: [riderLocation.lng, riderLocation.lat],
        target: [pickup.lng, pickup.lat],
        color: [59, 130, 246, 210],
      });
      arcs.push({
        source: [pickup.lng, pickup.lat],
        target: [dropoff.lng, dropoff.lat],
        color: [16, 185, 129, 210],
      });
    } else if (pickup && dropoff) {
      arcs.push({
        source: [pickup.lng, pickup.lat],
        target: [dropoff.lng, dropoff.lat],
        color: [245, 158, 11, 180],
      });
    }

    overlay.setProps({
      layers: [
        new ArcLayer({
          id: 'mini-arcs',
          data: arcs,
          getSourcePosition: (d) => d.source,
          getTargetPosition: (d) => d.target,
          getSourceColor: (d) => d.color,
          getTargetColor: (d) => d.color,
          getWidth: 2.5,
          getHeight: 0.2,
        }),
        new ScatterplotLayer({
          id: 'mini-points',
          data: points,
          getPosition: (d) => d.pos,
          getRadius: (d) => d.radius,
          radiusUnits: 'pixels',
          getFillColor: (d) => d.color,
          getLineColor: [9, 9, 11, 255],
          lineWidthUnits: 'pixels',
          getLineWidth: 2,
          stroked: true,
        }),
      ],
    });

    if (points.length > 0) {
      const bounds = new maplibregl.LngLatBounds();
      for (const p of points) bounds.extend(p.pos);
      map.fitBounds(bounds, { padding: 48, maxZoom: 14.5, duration: 400 });
    }
  }, [ready, pickup, dropoff, riderLocation, routeStops]);

  return (
    <div className={`relative rounded-md border border-[#27272A] overflow-hidden bg-[#09090B] ${className}`}>
      <div ref={containerRef} className="absolute inset-0 w-full h-full" />
      <div className="pointer-events-none absolute bottom-1.5 left-2 rounded bg-[#09090B]/85 px-1.5 py-0.5 text-[9px] text-zinc-400">
        Amber: Pickup · Blue: Rider · Green: Dropoff (straight-line vector)
      </div>
    </div>
  );
}
