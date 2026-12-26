import { describe, expect, it } from 'vitest';
import { enhanceOpenApiDocument } from '../../src/infra/openapi.js';
import { formatSseFrame } from '../../src/modules/tracking/routes.js';

describe('Judge audit surgical fixes', () => {
  it('formatSseFrame omits id: line for ephemeral events and preserves durable DB event IDs', () => {
    const durable = formatSseFrame(83815, 'snapshot', { ok: true });
    expect(durable).toBe('id: 83815\nevent: snapshot\ndata: {"ok":true}\n\n');

    const ephemeralLocation = formatSseFrame(undefined, 'location', { lat: 28.6, lng: 77.2 });
    expect(ephemeralLocation).toBe('event: location\ndata: {"lat":28.6,"lng":77.2}\n\n');
    expect(ephemeralLocation).not.toContain('id:');

    const invalidZero = formatSseFrame(0, 'done', { status: 'DELIVERED' });
    expect(invalidZero).not.toContain('id:');
  });

  it('enhanceOpenApiDocument documents payment webhook requestBody, required X-Signature, bodyless tolerance, and SSE example', () => {
    const doc = enhanceOpenApiDocument({
      openapi: '3.1.0',
      info: { title: 'Test', version: '1.0.0' },
      paths: {
        '/api/payments/webhook': {
          post: {
            parameters: [{ name: 'x-signature', in: 'header', required: false, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/api/riders/{id}/offers/{offerId}/accept': {
          post: { responses: { '200': { description: 'OK' } } },
        },
        '/api/orders/{id}/track': {
          get: { responses: { '200': { description: 'OK' } } },
        },
      },
    }) as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };

    const webhook = doc.paths['/api/payments/webhook']!.post!;
    const webhookParams = webhook.parameters as Array<Record<string, unknown>>;
    expect(webhookParams.find((p) => String(p.name).toLowerCase() === 'x-signature')?.required).toBe(true);
    const webhookRb = webhook.requestBody as { required: boolean; content: Record<string, { schema: { required: string[] } }> };
    expect(webhookRb.required).toBe(true);
    expect(webhookRb.content['application/json']!.schema.required).toEqual(['id', 'type', 'data']);

    const acceptRb = doc.paths['/api/riders/{id}/offers/{offerId}/accept']!.post!.requestBody as {
      content: Record<string, { schema: { additionalProperties: boolean } }>;
    };
    expect(acceptRb.content['application/json']!.schema.additionalProperties).toBe(true);

    const sseResp = (doc.paths['/api/orders/{id}/track']!.get!.responses as Record<string, { content: Record<string, { example: string }> }>)['200']!;
    const sseExample = sseResp.content['text/event-stream']!.example;
    expect(sseExample).toContain('id: 42\nevent: snapshot');
    expect(sseExample).toContain('\n\nevent: location\n');
    expect(sseExample).not.toContain('id: 2\nevent: location');
  });
});
