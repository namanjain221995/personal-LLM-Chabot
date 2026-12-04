/**
 * GET /api/chat/models — the answer models and thinking levels the composer
 * offers (orchestrator GET /chat/models, docs/ALT-MODEL.md §3.1).
 *
 * A plain relay through the shared proxy: the session cookie goes up, the
 * status and body come back. Every failure stays a failure (502 unreachable,
 * 504 slow, 404 from an orchestrator that predates the endpoint), and the
 * browser answers each of them the same way — the composer keeps today's
 * single-model controls (lib/chatModels.ts FALLBACK_CATALOG).
 */

import { proxyToOrchestrator } from '@/lib/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The list is a small static document. A composer waiting 30 s (the shared
 * default) for it would show the fallback for as long anyway, so a short
 * bound frees the handler sooner without changing what the person sees.
 */
const MODELS_TIMEOUT_MS = 10_000;

export async function GET(req: Request): Promise<Response> {
  if (process.env.MOCK_MODE === 'true') {
    // Mock mode has no orchestrator to ask, and no model to choose: the
    // composer shows the single-model controls it always has here.
    return Response.json(
      { message: 'No model list in mock mode.' },
      { status: 404 },
    );
  }
  return proxyToOrchestrator(req, '/chat/models', { timeoutMs: MODELS_TIMEOUT_MS });
}
