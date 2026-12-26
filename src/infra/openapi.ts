// Post-processes generated OpenAPI 3.1 document without external type dependencies.

const BODYLESS_POST_PATHS = new Set([
  '/api/riders/{id}/offers/{offerId}/accept',
  '/api/riders/{id}/offers/{offerId}/decline',
  '/api/orders/{id}/track-ticket',
  '/api/restaurants/{id}/orders/ticket',
  '/api/auth/demo-admin',
  '/api/eval/orders/{id}/pay',
  '/api/notifications/{id}/read',
  '/api/notifications/read-all',
  '/api/notifications/ticket',
  '/api/admin/demo/sim/stop',
]);

const OPTIONAL_BODY_POST_PATHS = new Set([
  '/api/incidents/{id}/reassign',
  '/api/admin/incidents/{id}/analyze',
  '/api/admin/orders/{id}/reassign',
  '/api/admin/demo/sim/start',
]);

const SSE_STREAM_PATHS: Record<
  string,
  {
    events: string[];
    authNote: string;
    example: string;
  }
> = {
  '/api/orders/{id}/track': {
    events: ['replay', 'snapshot', 'status', 'dispatch', 'location', 'eta', 'rider_offline', 'auth_expired', 'done'],
    authNote:
      'Authenticate via `Authorization: Bearer <jwt>` or a single-use 20-second `?ticket=` from `POST /api/orders/{id}/track-ticket`.',
    example: [
      'id: 42',
      'event: snapshot',
      'data: {"order_id":"11111111-1111-4111-8111-111111111111","status":"PICKED_UP","payment_status":"SUCCEEDED","dispatch_status":"ASSIGNED","assigned_rider_id":"22222222-2222-4222-8222-222222222222","rider_location":{"lat":28.6155,"lng":77.209,"is_online":true,"is_stale":false,"gps_status":"ONLINE","age_seconds":2},"eta":{"eta_seconds":420,"eta_status":"LIVE","distance_km":1.9,"method":"haversine_road_factor"}}',
      '',
      'event: location',
      'data: {"order_id":"11111111-1111-4111-8111-111111111111","rider_id":"22222222-2222-4222-8222-222222222222","lat":28.617,"lng":77.211,"is_online":true,"is_stale":false,"gps_status":"ONLINE","updated_at":"2026-12-24T12:00:05.000Z"}',
      '',
    ].join('\n'),
  },
  '/api/restaurants/{id}/orders/stream': {
    events: ['snapshot', 'order', 'status', 'auth_expired'],
    authNote:
      'Authenticate via `Authorization: Bearer <jwt>` (owning restaurant or admin) or a single-use `?ticket=` from `POST /api/restaurants/{id}/orders/ticket`.',
    example: [
      'id: 1',
      'event: snapshot',
      'data: {"restaurant_id":"33333333-3333-4333-8333-333333333333","orders":[]}',
      '',
    ].join('\n'),
  },
  '/api/notifications/stream': {
    events: ['snapshot', 'notification', 'auth_expired'],
    authNote:
      'Authenticate via `Authorization: Bearer <jwt>` or a single-use 20-second `?ticket=` from `POST /api/notifications/ticket`.',
    example:
      'id: 1\nevent: snapshot\ndata: {"unread_count":1,"items":[{"id":"33333333-3333-4333-8333-333333333333","title":"Rider offline in transit","severity":"CRITICAL"}]}\n\n',
  },
  '/api/admin/ops/stream': {
    events: ['snapshot', 'ops'],
    authNote: 'Requires `Authorization: Bearer <admin-jwt>`.',
    example:
      'id: 1\nevent: snapshot\ndata: {"ordersByStatus":{"READY":2,"PICKED_UP":4},"ridersOnline":12,"invariants":{"doubleAssignments":0,"capacityViolations":0}}\n\n',
  },
};

const SHARED_ERROR_DESCRIPTIONS: Record<string, { name: string; description: string; exampleCode: string; exampleMessage: string }> = {
  '400': {
    name: 'BadRequestError',
    description: '400 Bad Request — Malformed JSON payload or missing required request header (e.g. `Idempotency-Key`).',
    exampleCode: 'MISSING_IDEMPOTENCY_KEY',
    exampleMessage: 'Idempotency-Key header is required for order creation',
  },
  '401': {
    name: 'UnauthorizedError',
    description: '401 Unauthorized — Missing, expired, invalid Bearer JWT, webhook HMAC signature, or SSE ticket.',
    exampleCode: 'MISSING_TOKEN',
    exampleMessage: 'Authorization: Bearer <token> header is required',
  },
  '403': {
    name: 'ForbiddenError',
    description: '403 Forbidden — Authenticated actor role or resource ownership prohibits this operation.',
    exampleCode: 'FORBIDDEN_ROLE',
    exampleMessage: 'Role is not permitted for this action',
  },
  '404': {
    name: 'NotFoundError',
    description: '404 Not Found — Target order, rider, restaurant, offer, incident, or route was not found.',
    exampleCode: 'ORDER_NOT_FOUND',
    exampleMessage: 'Order not found',
  },
  '409': {
    name: 'ConflictError',
    description: '409 Conflict — Illegal state transition, expired offer, idempotency payload mismatch, or concurrent state change.',
    exampleCode: 'INVALID_TRANSITION',
    exampleMessage: 'Order transition is not allowed from current state',
  },
  '415': {
    name: 'UnsupportedMediaTypeError',
    description: '415 Unsupported Media Type — Unsupported `Content-Type` header or non-empty `application/octet-stream` body.',
    exampleCode: 'UNSUPPORTED_MEDIA_TYPE',
    exampleMessage: 'Unsupported Content-Type header',
  },
  '422': {
    name: 'ValidationError',
    description: '422 Unprocessable Entity — Request schema validation failure or domain constraint violation (e.g. future client timestamp, mismatched order total).',
    exampleCode: 'VALIDATION_ERROR',
    exampleMessage: 'Request validation failed',
  },
  '429': {
    name: 'RateLimitError',
    description: '429 Too Many Requests — Actor or IP sliding-window rate limit exceeded.',
    exampleCode: 'RATE_LIMIT_EXCEEDED',
    exampleMessage: 'Rate limit exceeded. Retry in 15 second(s).',
  },
};

function buildErrorEnvelopeSchema(): Record<string, unknown> {
  return {
    type: 'object',
    required: ['error'],
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message', 'request_id'],
        properties: {
          code: { type: 'string', example: 'VALIDATION_ERROR' },
          message: { type: 'string', example: 'Request validation failed' },
          details: { type: 'object', additionalProperties: true },
          request_id: { type: 'string', example: 'req_4f7e8a9c-1b2d-4c3e-8f5a-6b7c8d9e0f1a' },
        },
      },
    },
  };
}

function attachSharedErrorResponses(
  path: string,
  method: string,
  op: Record<string, unknown>,
): void {
  const responses = (op.responses ?? {}) as Record<string, unknown>;
  op.responses = responses;

  const isPublicSystem = path === '/health' || path === '/ready' || path === '/metrics';
  const hasBearer = Array.isArray(op.security) && op.security.length > 0;
  const hasParam = path.includes('{');

  const codes = new Set<string>();
  if (!isPublicSystem) {
    codes.add('400');
    codes.add('429');
  }
  if (hasBearer || path === '/api/payments/webhook' || path === '/api/notifications/stream') {
    codes.add('401');
  }
  if (hasBearer) {
    codes.add('403');
  }
  if (hasParam) {
    codes.add('404');
  }
  if (method === 'post') {
    codes.add('415');
    codes.add('422');
    if (
      path.includes('/status') ||
      path.includes('/accept') ||
      path.includes('/decline') ||
      path === '/api/orders' ||
      path.includes('/reassign') ||
      path.includes('/transition') ||
      path === '/api/payments/webhook'
    ) {
      codes.add('409');
    }
  } else if (hasParam) {
    codes.add('422');
  }

  for (const code of codes) {
    if (!responses[code]) {
      responses[code] = { $ref: `#/components/responses/${code}` };
    }
  }
}

function enhanceCreateOrderOperation(op: Record<string, unknown>): void {
  const params = Array.isArray(op.parameters) ? [...(op.parameters as Array<Record<string, unknown>>)] : [];
  const hasIdempotencyParam = params.some(
    (p) => p.in === 'header' && String(p.name).toLowerCase() === 'idempotency-key',
  );
  if (!hasIdempotencyParam) {
    params.unshift({
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      description:
        'Unique idempotency key (1-128 chars). Missing header returns `400 MISSING_IDEMPOTENCY_KEY`; repeating the exact payload replays the original order (`Idempotency-Replayed: true`); reusing the key with a different payload returns `409 IDEMPOTENCY_KEY_CONFLICT`.',
      schema: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        default: 'swagger-order-0001',
      },
      example: 'swagger-order-0001',
    });
  }
  op.parameters = params;

  const requestBody = (op.requestBody ?? {}) as Record<string, unknown>;
  requestBody.required = true;
  requestBody.description =
    'Supply `restaurant_id`, delivery location (`delivery.lat` & `delivery.lng`, or `delivery_lat` & `delivery_lng`, otherwise defaults to customer/restaurant coords), and EITHER non-empty `items` OR numeric `total` (422 `ORDER_AMOUNT_REQUIRED` if neither is provided; 422 `ORDER_TOTAL_MISMATCH` if both differ).';

  const content = ((requestBody.content as Record<string, unknown> | undefined) ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const appJson = content['application/json'] ?? {};
  const schema = ((appJson.schema as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
  schema.anyOf = [
    { required: ['restaurant_id', 'items'] },
    { required: ['restaurant_id', 'total'] },
  ];

  const props = ((schema.properties as Record<string, unknown> | undefined) ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  if (props.delivery) {
    props.delivery.description =
      'Dropoff coordinates (`lat` and `lng` required whenever `delivery` object is supplied; `address` optional).';
    props.delivery.required = ['lat', 'lng'];
  }
  if (props.items) {
    props.items.description =
      'Non-empty line items (`name`, `qty`, `price`). Required unless numeric `total` is supplied.';
  }
  if (props.total) {
    props.total.description =
      'Order total in major currency units. Required if `items` is omitted; must equal `sum(price * qty)` if `items` is also sent.';
  }

  const orderExample = {
    restaurant_id: '11111111-1111-4111-8111-111111111111',
    items: [{ name: 'Paneer Tikka Bowl', qty: 2, price: 249.5 }],
    delivery: {
      lat: 28.6215,
      lng: 77.2142,
      address: 'Connaught Place Block B, New Delhi',
    },
    note: 'Ring bell once',
  };
  appJson.schema = schema;
  appJson.example = orderExample;
  appJson.examples = {
    withItems: {
      summary: 'Create order from items + delivery',
      value: orderExample,
    },
    withExplicitTotal: {
      summary: 'Create order from explicit total + delivery',
      value: {
        restaurant_id: '11111111-1111-4111-8111-111111111111',
        total: 499,
        delivery: {
          lat: 28.6215,
          lng: 77.2142,
          address: 'Connaught Place Block B, New Delhi',
        },
      },
    },
  };
  content['application/json'] = appJson;
  requestBody.content = content;
  op.requestBody = requestBody;

  const responses = (op.responses ?? {}) as Record<string, Record<string, unknown>>;
  if (responses['201']) {
    responses['201'].headers = {
      'Idempotency-Replayed': {
        description: 'Set to `"true"` when an identical retry replays the previously created order.',
        schema: { type: 'string', enum: ['true'] },
      },
    };
  }
}

/**
 * Post-processes the generated OpenAPI 3.1 document so Swagger UI (`/docs`) and
 * `/openapi.json` match runtime contracts accurately:
 * - Registers shared error schemas and responses (400, 401, 403, 404, 409, 415, 422, 429)
 * - Documents required `Idempotency-Key` header, `items`/`total` & `delivery` rules, and examples on `POST /api/orders`
 * - Documents `text/event-stream` SSE responses, event types, ticket auth, and snapshot-on-reconnect semantics
 * - Documents bodyless and optional-body POST endpoints' accepted content types cleanly
 */
export function enhanceOpenApiDocument<T extends object>(doc: T): T {
  const root = doc as unknown as Record<string, unknown>;
  const components = ((root.components as Record<string, unknown> | undefined) ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  root.components = components;

  const schemas = (components.schemas ?? {}) as Record<string, unknown>;
  schemas.ErrorResponse = buildErrorEnvelopeSchema();
  components.schemas = schemas;

  const compResponses = (components.responses ?? {}) as Record<string, unknown>;
  for (const [code, meta] of Object.entries(SHARED_ERROR_DESCRIPTIONS)) {
    compResponses[code] = {
      description: meta.description,
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/ErrorResponse' },
          example: {
            error: {
              code: meta.exampleCode,
              message: meta.exampleMessage,
              request_id: 'req_4f7e8a9c-1b2d-4c3e-8f5a-6b7c8d9e0f1a',
            },
          },
        },
      },
    };
  }
  components.responses = compResponses;

  const paths = (root.paths ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
  for (const [pathKey, pathItem] of Object.entries(paths)) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const op = pathItem[method];
      if (!op) continue;

      if (method === 'post' && pathKey === '/api/orders') {
        enhanceCreateOrderOperation(op);
      }

      if (method === 'post' && pathKey === '/api/payments/webhook') {
        const params = Array.isArray(op.parameters)
          ? [...(op.parameters as Array<Record<string, unknown>>)]
          : [];
        const sigParam = params.find(
          (p) => p.in === 'header' && String(p.name).toLowerCase() === 'x-signature',
        );
        if (sigParam) {
          sigParam.required = true;
          sigParam.description =
            'HMAC-SHA256 signature header in format `t=<unix_seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Missing or invalid signature returns `401`.';
        } else {
          params.push({
            name: 'X-Signature',
            in: 'header',
            required: true,
            description:
              'HMAC-SHA256 signature header in format `t=<unix_seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Missing or invalid signature returns `401`.',
            schema: { type: 'string' },
          });
        }
        op.parameters = params;
        op.requestBody = {
          required: true,
          description: 'Signed payment webhook JSON payload (verified over unmodified raw bytes).',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', description: 'Provider event ID (used for idempotent deduplication).' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: {
                        oneOf: [{ type: 'number', minimum: 0 }, { type: 'string' }],
                        description: 'Major currency amount matching the order total.',
                      },
                    },
                  },
                },
              },
              example: {
                id: 'evt_pay_12345',
                type: 'payment.succeeded',
                data: {
                  order_id: '11111111-1111-4111-8111-111111111111',
                  amount: 499,
                },
              },
            },
          },
        };
      }

      if (method === 'get' && SSE_STREAM_PATHS[pathKey]) {
        const sseMeta = SSE_STREAM_PATHS[pathKey]!;
        const params = Array.isArray(op.parameters)
          ? [...(op.parameters as Array<Record<string, unknown>>)]
          : [];
        if (!params.some((p) => p.in === 'header' && String(p.name).toLowerCase() === 'last-event-id')) {
          params.push({
            name: 'Last-Event-ID',
            in: 'header',
            required: false,
            description:
              'Optional browser EventSource cursor on reconnect. On `/api/orders/{id}/track`, valid numeric cursors belonging strictly to the same `order_id` replay up to 50 missed durable `order_events` as `event: replay` before emitting an authoritative `snapshot`; invalid or cross-order cursors silently fall back to `snapshot`.',
            schema: { type: 'string' },
          });
        }
        op.parameters = params;
        const responses = (op.responses ?? {}) as Record<string, unknown>;
        responses['200'] = {
          description: `Server-Sent Events (\`text/event-stream\`). Emits events: ${sseMeta.events.map((e) => `\`${e}\``).join(', ')}. ${sseMeta.authNote} Reconnect behavior: \`/api/orders/{id}/track\` replays up to 50 missed durable events (strictly scoped to \`order_id\`) via \`Last-Event-ID\`, followed by a fresh authoritative \`snapshot\`.`,
          content: {
            'text/event-stream': {
              schema: { type: 'string' },
              example: sseMeta.example,
            },
          },
        };
        op.responses = responses;
      }

      if (method === 'post' && BODYLESS_POST_PATHS.has(pathKey)) {
        op.requestBody = {
          required: false,
          description:
            'Bodyless action endpoint. Supports omitted body (no `Content-Type`), `application/json` with `{}` or empty body, and `application/octet-stream` strictly with 0 bytes (`Content-Length: 0`). Non-empty `application/octet-stream` fails with `415 UNSUPPORTED_MEDIA_TYPE`.',
          content: {
            'application/json': {
              schema: { type: 'object', additionalProperties: true },
              example: {},
            },
            'application/octet-stream': {
              schema: { type: 'string', format: 'binary', maxLength: 0 },
            },
          },
        };
      }

      if (method === 'post' && OPTIONAL_BODY_POST_PATHS.has(pathKey)) {
        const existingRb = (op.requestBody ?? {}) as Record<string, unknown>;
        const existingContent = ((existingRb.content as Record<string, unknown> | undefined) ?? {}) as Record<
          string,
          unknown
        >;
        op.requestBody = {
          required: false,
          description:
            'Optional JSON payload. Also supports omitted body, empty `application/json`, `{}` or 0-byte `application/octet-stream`. Non-empty `application/octet-stream` returns `415 UNSUPPORTED_MEDIA_TYPE`.',
          content: {
            ...existingContent,
            'application/octet-stream': {
              schema: { type: 'string', format: 'binary', maxLength: 0 },
            },
          },
        };
      }

      attachSharedErrorResponses(pathKey, method, op);
    }
  }

  return doc;
}
