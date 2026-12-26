import { describe, expect, it } from 'vitest';
import { formatDeliveryAddress } from '../../src/modules/orders/service.js';

describe('formatDeliveryAddress (BUG-01)', () => {
  it('omits duplicate houseFlat and landmark already present in formattedAddress', () => {
    expect(
      formatDeliveryAddress({
        houseFlat: '42B',
        formattedAddress: '42B, Near Clock Tower, Mysuru',
        landmark: 'Clock Tower',
      }),
    ).toBe('42B, Near Clock Tower, Mysuru');
  });

  it('includes houseFlat and landmark when missing from formattedAddress', () => {
    expect(
      formatDeliveryAddress({
        houseFlat: 'Flat 302',
        formattedAddress: 'MG Road, Bengaluru',
        landmark: 'Metro Station',
      }),
    ).toBe('Flat 302, MG Road, Bengaluru, Near Metro Station');
  });

  it('handles case-insensitive duplicates and null/blank fields', () => {
    expect(
      formatDeliveryAddress({
        houseFlat: '12a',
        formattedAddress: '12A, Civil Lines, Patna',
        landmark: 'civil lines',
      }),
    ).toBe('12A, Civil Lines, Patna');

    expect(
      formatDeliveryAddress({
        houseFlat: '   ',
        formattedAddress: '',
        landmark: null,
      }),
    ).toBeNull();
  });
});
