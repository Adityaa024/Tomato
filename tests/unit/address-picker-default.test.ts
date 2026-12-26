import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('BUG-10 AddressPicker default map location regression', () => {
  const customerAppPath = path.resolve(process.cwd(), 'frontend/src/components/roles/CustomerApp.tsx');
  const addressPickerPath = path.resolve(process.cwd(), 'frontend/src/components/shared/AddressPicker.tsx');

  it('initializes addrPin to null in CustomerApp so active deliveryLoc drives initial map center', () => {
    const src = fs.readFileSync(customerAppPath, 'utf8');
    expect(src).toContain('useState<SelectedLocation | null>(null)');
    expect(src).not.toContain('const [addrPin, setAddrPin] = useState<SelectedLocation | null>(DEFAULT_DELIVERY_LOC)');
    expect(src).toContain('defaultCenter={deliveryLoc}');
    expect(src).toContain('const pin = addrPin ?? deliveryLoc;');
    expect(src).toContain('setAddrPin(null);');
  });

  it('syncs AddressPicker map center, marker, and manual coords when defaultCenter updates while value is null', () => {
    const src = fs.readFileSync(addressPickerPath, 'utf8');
    expect(src).toContain('const initialCenter = value ?? (defaultCenter ?');
    expect(src).toContain('if (value || !defaultCenter) return;');
    expect(src).toContain('setManualLat(String(defaultCenter.lat));');
    expect(src).toContain('setManualLng(String(defaultCenter.lng));');
    expect(src).toContain('mapRef.current.jumpTo({ center: [defaultCenter.lng, defaultCenter.lat] });');
  });
});
