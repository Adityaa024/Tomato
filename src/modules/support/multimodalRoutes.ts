import { and, asc, desc, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import {
  COMPLAINT_CATEGORIES,
  complaintEvidence,
  incidentEvents,
  incidents,
  orders,
  REFUND_STATUSES,
  supportConversations,
  supportMessages,
} from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { AppError, Errors } from '../../infra/errors.js';
import { authenticateRequest, requireRoles } from '../auth/guard.js';
import { defaultSeverityForCategory } from '../incidents/stateMachine.js';
import { orderIdParamSchema } from '../orders/schemas.js';
import { assertCanReadOrder } from '../orders/service.js';
import { TOMATO_DEMO_REFUND_POLICY } from '../refunds/policy.js';
import {
  appealRefund,
  listAdminRefunds,
  listOrderRefunds,
  requestMockRefund,
  transitionRefundState,
} from '../refunds/service.js';
import { authorizeTrackingOrder } from '../tracking/service.js';
import { detectComplaintFromText } from './classifier.js';
import {
  analyzeEvidenceWithGemini,
  readPrivateEvidenceBuffer,
  sanitizeAndStoreEvidence,
} from './evidence.js';
import { askOrderSupport } from './service.js';

const idParam = z.object({ id: z.uuid() });
const orderIdParam = z.object({ orderId: z.uuid() });
const refundIdParam = z.object({ refundId: z.uuid() });

async function getOrCreateConversation(orderId: string, customerId: string) {
  const db = getDb();
  const [existing] = await db
    .select()
    .from(supportConversations)
    .where(and(eq(supportConversations.orderId, orderId), eq(supportConversations.customerId, customerId)))
    .limit(1);
  if (existing) return existing;
  const [created] = await db
    .insert(supportConversations)
    .values({ orderId, customerId })
    .returning();
  return created!;
}

async function authorizeCustomerSupportAccess(claims: { actorId: string; role: string }, orderId: string) {
  const db = getDb();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) throw Errors.notFound('ORDER_NOT_FOUND', `Order ${orderId} not found`);
  if (claims.role !== 'admin' && (claims.role !== 'customer' || order.customerId !== claims.actorId)) {
    throw Errors.forbidden(
      'FORBIDDEN_ORDER_ACCESS',
      'Private customer support conversations and evidence are restricted to the owning customer or administrator',
    );
  }
  return order;
}

export const multimodalSupportRoutes: FastifyPluginAsyncZod = async (app) => {
  // Documented Tomato demonstration refund policy
  app.get(
    '/api/refunds/policy',
    {
      schema: {
        tags: ['Support'],
        summary: 'Public Tomato Live demonstration refund policy (simulated mock payments)',
      },
    },
    async () => TOMATO_DEMO_REFUND_POLICY,
  );

  // Get full conversational history + evidence + refunds for an authorized order
  app.get(
    '/api/support/conversations/:orderId',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Support'],
        summary: 'Fetch persisted support conversation, uploaded evidence metadata, and refund status for an order',
        security: [{ bearerAuth: [] }],
        params: orderIdParam,
      },
    },
    async (req) => {
      const claims = req.auth!;
      const order = await authorizeCustomerSupportAccess(claims, req.params.orderId);
      const db = getDb();

      const [conv] = await db
        .select()
        .from(supportConversations)
        .where(
          and(
            eq(supportConversations.orderId, order.id),
            eq(supportConversations.customerId, order.customerId),
          ),
        )
        .limit(1);

      const [msgs, evRows, refundSummary] = await Promise.all([
        conv
          ? db
              .select()
              .from(supportMessages)
              .where(eq(supportMessages.conversationId, conv.id))
              .orderBy(asc(supportMessages.createdAt))
              .limit(100)
          : Promise.resolve([]),
        db
          .select()
          .from(complaintEvidence)
          .where(eq(complaintEvidence.orderId, req.params.orderId))
          .orderBy(desc(complaintEvidence.createdAt))
          .limit(30),
        listOrderRefunds(claims, req.params.orderId),
      ]);

      return {
        conversation_id: conv?.id ?? null,
        messages: msgs.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          evidence_id: m.evidenceId,
          metadata: m.metadataJson,
          created_at: m.createdAt.toISOString(),
        })),
        evidence: evRows.map((e) => ({
          id: e.id,
          complaint_category: e.complaintCategory,
          affected_item_name: e.affectedItemName,
          mime_type: e.mimeType,
          width: e.width,
          height: e.height,
          exif_stripped: e.exifStripped,
          ai_status: e.aiStatus,
          ai_analysis: e.aiAnalysisJson,
          created_at: e.createdAt.toISOString(),
        })),
        refunds: refundSummary,
      };
    },
  );

  // Send a conversational message to the multimodal order support assistant
  app.post(
    '/api/support/conversations/:orderId/messages',
    {
      onRequest: authenticateRequest,
      config: {
        rateLimit: { max: 20, timeWindow: '1 minute' },
      },
      schema: {
        tags: ['Support'],
        summary: 'Send a conversational support message with complaint detection and grounded AI tools',
        security: [{ bearerAuth: [] }],
        params: orderIdParam,
        body: z.object({
          message: z.string().trim().min(1).max(1000),
          complaint_category: z.enum(COMPLAINT_CATEGORIES).optional(),
        }),
      },
    },
    async (req) => {
      const claims = req.auth!;
      const order = await authorizeCustomerSupportAccess(claims, req.params.orderId);
      const db = getDb();

      const conv = await getOrCreateConversation(order.id, order.customerId);
      const detected = detectComplaintFromText(req.body.message);
      const category = req.body.complaint_category ?? detected.category;

      // Load recent persisted turns + prior detected complaint BEFORE inserting the new message
      // so short follow-ups ("yes", "haan", item names) keep both language & complaint context.
      const recentRows = await db
        .select({
          role: supportMessages.role,
          content: supportMessages.content,
          metadataJson: supportMessages.metadataJson,
        })
        .from(supportMessages)
        .where(eq(supportMessages.conversationId, conv.id))
        .orderBy(desc(supportMessages.createdAt))
        .limit(6);
      const priorCategory = recentRows
        .map((r) => (r.metadataJson as { detected_category?: string | null } | null)?.detected_category ?? null)
        .find((c): c is string => Boolean(c));
      const effectiveCategory = category ?? priorCategory ?? null;
      const conversationHistory = recentRows
        .reverse()
        .filter(
          (r): r is { role: 'user' | 'assistant'; content: string; metadataJson: Record<string, unknown> } =>
            r.role === 'user' || r.role === 'assistant',
        )
        .map((r) => ({ role: r.role, text: r.content }));

      await db.insert(supportMessages).values({
        conversationId: conv.id,
        orderId: order.id,
        role: 'user',
        content: req.body.message,
        metadataJson: effectiveCategory ? { detected_category: effectiveCategory } : {},
      });

      // Run existing grounded AI support tool-calling loop with bounded prior context.
      // BUG-005: Avoid unconditionally prepending detected.suggestedReply ahead of Gemini prose;
      // complaint context is passed directly into both LLM & deterministic fallback for one coherent reply.
      const supportRes = await askOrderSupport({
        claims,
        input: { order_id: order.id, question: req.body.message },
        conversationHistory,
        activeComplaintCategory: effectiveCategory,
      });

      const assistantContent = supportRes.answer;

      const [savedReply] = await db
        .insert(supportMessages)
        .values({
          conversationId: conv.id,
          orderId: order.id,
          role: 'assistant',
          content: assistantContent,
          metadataJson: {
            detected_category: category,
            requires_photo_hint: detected.requiresPhotoHint,
            is_food_safety: detected.isFoodSafety,
            provider: supportRes.provider,
            grounded: supportRes.grounded,
            tool_calls: supportRes.tool_calls.map((t) => ({ name: t.name, ok: t.ok })),
          },
        })
        .returning();

      await db
        .update(supportConversations)
        .set({ updatedAt: new Date() })
        .where(eq(supportConversations.id, conv.id));

      return {
        message: {
          id: savedReply!.id,
          role: 'assistant',
          content: assistantContent,
          metadata: savedReply!.metadataJson,
          created_at: savedReply!.createdAt.toISOString(),
        },
        detected_complaint: category,
        requires_photo_hint: detected.requiresPhotoHint,
        is_food_safety: detected.isFoodSafety,
        support: supportRes,
      };
    },
  );

  // Private image evidence upload (auth & ownership checked BEFORE processing bytes)
  app.post(
    '/api/support/orders/:orderId/evidence',
    {
      onRequest: authenticateRequest,
      config: {
        rateLimit: { max: 15, timeWindow: '1 minute' },
      },
      schema: {
        tags: ['Support'],
        summary: 'Upload food/packaging photo evidence (EXIF stripped, validated, analyzed by Gemini Vision)',
        security: [{ bearerAuth: [] }],
        params: orderIdParam,
      },
    },
    async (req, reply) => {
      const claims = req.auth!;
      if (claims.role === 'demo_admin') {
        throw Errors.forbidden('DEMO_READ_ONLY', 'Read-only demo sessions cannot upload complaint evidence');
      }
      const order = await authorizeTrackingOrder(claims, req.params.orderId);
      if (claims.role !== 'customer' && claims.role !== 'admin') {
        throw Errors.forbidden('FORBIDDEN_ROLE', 'Only the customer or admin can upload complaint evidence');
      }

      if (!req.isMultipart()) {
        throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected multipart/form-data upload');
      }

      const filePart = await req.file();
      if (!filePart) {
        throw Errors.unprocessable('MISSING_FILE', 'Image file field is required');
      }

      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of filePart.file) {
        total += chunk.length;
        if (total > 6 * 1024 * 1024) {
          throw Errors.unprocessable('IMAGE_TOO_LARGE', 'Image exceeds maximum allowed size of 5 MB');
        }
        chunks.push(chunk);
      }
      if (filePart.file.truncated) {
        throw Errors.unprocessable('IMAGE_TOO_LARGE', 'Image exceeds maximum allowed size of 5 MB');
      }
      const rawBuffer = Buffer.concat(chunks);

      const fields = filePart.fields as Record<string, { value?: unknown } | undefined>;
      const rawCategory = String(fields.complaint_category?.value ?? 'OTHER').toUpperCase();
      const complaintCategory = (COMPLAINT_CATEGORIES as readonly string[]).includes(rawCategory)
        ? rawCategory
        : 'OTHER';
      const affectedItemName = fields.affected_item_name?.value
        ? String(fields.affected_item_name.value).trim().slice(0, 120)
        : null;
      const customerNote = fields.note?.value
        ? String(fields.note.value).trim().slice(0, 400)
        : null;

      // 1. Validate magic bytes + real image decode + strip EXIF/GPS metadata + private write
      const stored = await sanitizeAndStoreEvidence({ rawBuffer, orderId: order.id });

      // 2. Analyze using Gemini Vision (untrusted-evidence defense; graceful fallback)
      const { aiStatus, analysis } = await analyzeEvidenceWithGemini({
        cleanJpegBuffer: stored.cleanBuffer,
        complaintCategory,
        affectedItemName,
        customerNote,
      });

      const db = getDb();
      const severity = defaultSeverityForCategory(complaintCategory, order.status);

      // 3. Link to a real incident record in the existing incidents table!
      const [incident] = await db
        .insert(incidents)
        .values({
          orderId: order.id,
          reporterUserId: claims.actorId,
          reporterRole: claims.role,
          category: complaintCategory,
          description:
            customerNote ||
            `Photo evidence uploaded for ${complaintCategory.replaceAll('_', ' ')}${affectedItemName ? ` (${affectedItemName})` : ''}.`,
          severity,
          state: 'OPEN',
          source: 'USER_REPORTED',
          observationType: 'REPORTED',
          suspectedCause: analysis.visible_findings[0] ?? null,
        })
        .returning();

      await db.insert(incidentEvents).values({
        incidentId: incident!.id,
        eventType: 'EVIDENCE_UPLOADED',
        fromState: null,
        toState: 'OPEN',
        actorId: claims.actorId,
        actorRole: claims.role,
        message: `Photographic evidence uploaded (EXIF stripped; AI status: ${aiStatus}, assessment: ${analysis.evidence_assessment}).`,
        metadataJson: { assessment: analysis.evidence_assessment, ai_status: aiStatus },
      });

      const [evidence] = await db
        .insert(complaintEvidence)
        .values({
          orderId: order.id,
          incidentId: incident!.id,
          uploaderUserId: claims.actorId,
          complaintCategory,
          affectedItemName,
          storagePath: stored.storagePath,
          mimeType: stored.mimeType,
          byteSize: stored.byteSize,
          width: stored.width,
          height: stored.height,
          sha256: stored.sha256,
          exifStripped: true,
          aiStatus,
          aiAnalysisJson: analysis,
        })
        .returning();

      // Persist an assistant message summarizing the visual analysis in the conversation
      const conv = await getOrCreateConversation(order.id, order.customerId);
      await db.insert(supportMessages).values({
        conversationId: conv.id,
        orderId: order.id,
        role: 'assistant',
        evidenceId: evidence!.id,
        content: `Photo received and privacy metadata stripped. Visual review status: ${analysis.evidence_assessment.replaceAll('_', ' ')}. ${analysis.visible_findings.join(' ')} ${analysis.safety_disclaimer}`,
        metadataJson: { evidence_assessment: analysis.evidence_assessment, incident_id: incident!.id, ai_status: aiStatus },
      });

      return reply.status(201).send({
        evidence: {
          id: evidence!.id,
          order_id: evidence!.orderId,
          incident_id: evidence!.incidentId,
          complaint_category: evidence!.complaintCategory,
          affected_item_name: evidence!.affectedItemName,
          mime_type: evidence!.mimeType,
          width: evidence!.width,
          height: evidence!.height,
          byte_size: evidence!.byteSize,
          exif_stripped: evidence!.exifStripped,
          ai_status: evidence!.aiStatus,
          ai_analysis: evidence!.aiAnalysisJson,
          created_at: evidence!.createdAt.toISOString(),
        },
      });
    },
  );

  // Restricted private image endpoint — owner customer or genuine admin ONLY (NEVER demo_admin!)
  app.get(
    '/api/support/evidence/:id',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Support'],
        summary: 'Retrieve private complaint evidence image (strictly owner customer or genuine admin)',
        security: [{ bearerAuth: [] }],
        params: idParam,
      },
    },
    async (req, reply) => {
      const claims = req.auth!;
      if (claims.role === 'demo_admin') {
        throw Errors.forbidden('DEMO_READ_ONLY', 'Read-only demo sessions cannot view private customer photos');
      }
      const db = getDb();
      const [ev] = await db
        .select()
        .from(complaintEvidence)
        .where(eq(complaintEvidence.id, req.params.id))
        .limit(1);
      if (!ev) throw Errors.notFound('EVIDENCE_NOT_FOUND', 'Evidence not found');

      if (claims.role !== 'admin') {
        const [order] = await db.select().from(orders).where(eq(orders.id, ev.orderId)).limit(1);
        if (!order || order.customerId !== claims.actorId) {
          throw Errors.forbidden('FORBIDDEN_EVIDENCE_ACCESS', 'You are not authorized to view this evidence');
        }
      }

      const buf = await readPrivateEvidenceBuffer(ev.storagePath);
      reply.header('Content-Type', ev.mimeType);
      reply.header('Cache-Control', 'private, no-store');
      reply.header('X-Content-Type-Options', 'nosniff');
      return reply.send(buf);
    },
  );

  // === PHASE H: DETERMINISTIC MOCK REFUND ENGINE ===
  app.post(
    '/api/refunds/orders/:orderId',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Support'],
        summary: 'Request a simulated mock refund evaluated by deterministic backend policy',
        security: [{ bearerAuth: [] }],
        params: orderIdParam,
        body: z.object({
          complaint_category: z.enum(COMPLAINT_CATEGORIES),
          requested_amount: z.number().finite().positive().max(1_000_000).optional(),
          affected_item_name: z.string().max(160).optional(),
          incident_id: z.uuid().optional(),
          evidence_id: z.uuid().optional(),
          reason: z.string().max(500).optional(),
        }),
      },
    },
    async (req, reply) => {
      const idemHeader = req.headers['idempotency-key'];
      const key =
        typeof idemHeader === 'string' && idemHeader.trim().length > 0
          ? idemHeader.trim()
          : `ref-${req.params.orderId}-${req.body.complaint_category}-${req.body.evidence_id ?? req.body.affected_item_name ?? 'default'}`;

      const result = await requestMockRefund({
        claims: req.auth!,
        orderId: req.params.orderId,
        complaintCategory: req.body.complaint_category,
        requestedAmount: req.body.requested_amount,
        affectedItemName: req.body.affected_item_name,
        incidentId: req.body.incident_id,
        evidenceId: req.body.evidence_id,
        idempotencyKey: key,
        reason: req.body.reason,
      });

      return reply.status(result.replayed ? 200 : 201).send(result);
    },
  );

  app.get(
    '/api/refunds/orders/:orderId',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Support'],
        summary: 'List simulated refunds and audit trail for an authorized order',
        security: [{ bearerAuth: [] }],
        params: orderIdParam,
      },
    },
    async (req) => listOrderRefunds(req.auth!, req.params.orderId),
  );

  app.post(
    '/api/refunds/:refundId/appeal',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Support'],
        summary: 'Appeal a rejected simulated refund for manual specialist review',
        security: [{ bearerAuth: [] }],
        params: refundIdParam,
        body: z.object({ note: z.string().trim().min(5).max(500) }),
      },
    },
    async (req) => appealRefund({ claims: req.auth!, refundId: req.params.refundId, appealNote: req.body.note }),
  );

  // Genuine Admin ONLY refund review queue & transitions
  app.get(
    '/api/admin/refunds',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'List simulated refund requests for review (genuine admin only)',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          status: z.enum(REFUND_STATUSES).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(100),
        }),
      },
    },
    async (req) => listAdminRefunds(req.auth!, req.query.status, req.query.limit),
  );

  app.post(
    '/api/admin/refunds/:refundId/transition',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'Approve, process, complete, or reject a simulated refund (genuine admin only)',
        security: [{ bearerAuth: [] }],
        params: refundIdParam,
        body: z.object({
          status: z.enum(REFUND_STATUSES),
          review_note: z.string().trim().max(500).optional(),
        }),
      },
    },
    async (req) =>
      transitionRefundState({
        claims: req.auth!,
        refundId: req.params.refundId,
        toStatus: req.body.status,
        reviewNote: req.body.review_note,
      }),
  );

  // Admin: inspect restricted evidence list for an order (genuine admin only)
  app.get(
    '/api/admin/orders/:id/evidence',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'List evidence metadata for an order (genuine admin only)',
        security: [{ bearerAuth: [] }],
        params: orderIdParamSchema,
      },
    },
    async (req) => {
      const db = getDb();
      const [order] = await db.select().from(orders).where(eq(orders.id, req.params.id)).limit(1);
      if (!order) throw Errors.notFound('ORDER_NOT_FOUND', 'Order not found');
      await assertCanReadOrder(req.auth!, order);

      const rows = await db
        .select()
        .from(complaintEvidence)
        .where(eq(complaintEvidence.orderId, order.id))
        .orderBy(desc(complaintEvidence.createdAt));

      return {
        evidence: rows.map((e) => ({
          id: e.id,
          incident_id: e.incidentId,
          complaint_category: e.complaintCategory,
          affected_item_name: e.affectedItemName,
          mime_type: e.mimeType,
          width: e.width,
          height: e.height,
          exif_stripped: e.exifStripped,
          ai_status: e.aiStatus,
          ai_analysis: e.aiAnalysisJson,
          created_at: e.createdAt.toISOString(),
        })),
      };
    },
  );
};
