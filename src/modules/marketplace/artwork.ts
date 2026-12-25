/**
 * Original SVG data-URI illustrations for fictional demonstration restaurants and menu items.
 * Zero external image dependencies, zero copyrighted assets, instant load in light and dark modes.
 */
function svgUri(svg: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const PALETTES: Record<string, { bg1: string; bg2: string; accent: string; plate: string; label: string }> = {
  'North Indian': { bg1: '#FEF2F2', bg2: '#FDE68A', accent: '#C2410C', plate: '#FFF7ED', label: 'NORTH INDIAN' },
  'South Indian': { bg1: '#ECFDF5', bg2: '#FEF3C7', accent: '#047857', plate: '#F0FDF4', label: 'SOUTH INDIAN' },
  Chinese: { bg1: '#FEF2F2', bg2: '#FECACA', accent: '#B91C1C', plate: '#FFF1F2', label: 'CHINESE' },
  Biryani: { bg1: '#FFFBEB', bg2: '#FCD34D', accent: '#92400E', plate: '#FEF3C7', label: 'BIRYANI' },
  Pizza: { bg1: '#FFF7ED', bg2: '#FCA5A5', accent: '#DC2626', plate: '#FEF2F2', label: 'PIZZA' },
  Burgers: { bg1: '#FFFBEB', bg2: '#FDBA74', accent: '#B45309', plate: '#FFF7ED', label: 'BURGERS' },
  Desserts: { bg1: '#FDF2F8', bg2: '#FBCFE8', accent: '#BE185D', plate: '#FFF1F2', label: 'DESSERTS' },
  'Healthy Meals': { bg1: '#ECFDF5', bg2: '#A7F3D0', accent: '#059669', plate: '#F0FDF4', label: 'HEALTHY BOWLS' },
};

function escapeXml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function restaurantBannerArt(cuisine: string, title: string): string {
  const p = PALETTES[cuisine] ?? PALETTES['North Indian']!;
  const shortTitle = escapeXml(title.replace(/\s*\(Demo\)\s*/i, '').slice(0, 24));
  const label = escapeXml(p.label);
  return svgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 320" width="640" height="320">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0%" stop-color="${p.bg1}"/><stop offset="100%" stop-color="${p.bg2}"/>` +
      `</linearGradient></defs>` +
      `<rect width="640" height="320" fill="url(#g)"/>` +
      `<circle cx="510" cy="160" r="108" fill="${p.plate}" opacity="0.92"/>` +
      `<circle cx="510" cy="160" r="82" fill="none" stroke="${p.accent}" stroke-width="5" stroke-dasharray="10 8" opacity="0.5"/>` +
      `<circle cx="510" cy="160" r="44" fill="${p.accent}" opacity="0.22"/>` +
      `<circle cx="486" cy="144" r="12" fill="${p.accent}" opacity="0.65"/>` +
      `<circle cx="534" cy="148" r="10" fill="${p.accent}" opacity="0.5"/>` +
      `<circle cx="512" cy="184" r="14" fill="${p.accent}" opacity="0.58"/>` +
      `<rect x="36" y="102" width="128" height="28" rx="14" fill="${p.accent}"/>` +
      `<text x="100" y="120" text-anchor="middle" font-family="system-ui,sans-serif" font-size="11" font-weight="700" fill="#ffffff" letter-spacing="1">${label}</text>` +
      `<text x="36" y="176" font-family="system-ui,sans-serif" font-size="30" font-weight="800" fill="#111827">${shortTitle}</text>` +
      `<text x="36" y="206" font-family="system-ui,sans-serif" font-size="13" font-weight="500" fill="#4B5563">Fictional demonstration catalog · Tomato Live</text>` +
      `</svg>`,
  );
}

export function dishThumbArt(cuisine: string, dishName: string, isVeg: boolean): string {
  const p = PALETTES[cuisine] ?? PALETTES['North Indian']!;
  const initials = escapeXml(
    dishName
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0] ?? '')
      .join('')
      .toUpperCase(),
  );
  const badgeColor = isVeg ? '#15803D' : '#B91C1C';
  return svgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 140" width="180" height="140">` +
      `<defs><linearGradient id="dg" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0%" stop-color="${p.bg1}"/><stop offset="100%" stop-color="${p.bg2}"/>` +
      `</linearGradient></defs>` +
      `<rect width="180" height="140" rx="14" fill="url(#dg)"/>` +
      `<circle cx="90" cy="70" r="44" fill="${p.plate}"/>` +
      `<circle cx="90" cy="70" r="36" fill="none" stroke="${p.accent}" stroke-width="2.5" opacity="0.35"/>` +
      `<text x="90" y="78" text-anchor="middle" font-family="system-ui,sans-serif" font-size="22" font-weight="800" fill="${p.accent}">${initials}</text>` +
      `<rect x="148" y="12" width="18" height="18" rx="4" fill="#ffffff" stroke="${badgeColor}" stroke-width="2"/>` +
      `<circle cx="157" cy="21" r="4.5" fill="${badgeColor}"/>` +
      `</svg>`,
  );
}
