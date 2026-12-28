// ─── lure-vision — fonction serveur (Supabase Edge Function, Deno) ───────────
// Reçoit { action: 'analyze', image_id } de l'app, avec le jeton de l'utilisateur.
// Lit la photo du brouillon, demande au modèle une proposition de fiche (marque,
// modèle, caractéristiques) et la range sur le brouillon. Le pêcheur la relit
// toujours avant de publier.
//
// La clé de l'IA (secret ANTHROPIC_API_KEY, saisi par le propriétaire dans
// Supabase › Edge Functions › Secrets) ne quitte jamais le serveur.
//
// Authentification : la fonction se déploie SANS la vérification du jeton par la
// passerelle (les jetons du projet sont signés ES256). C'est la base qui tranche :
// chaque appel SQL est fait avec le jeton reçu, et les fonctions SQL exigent un
// utilisateur connecté, propriétaire du brouillon. Sans jeton valide, rien n'est
// lu, rien n'est demandé à l'IA.
//
// Ce fichier ne contient que le branchement (HTTP, base, bucket, SDK). Le
// déroulement est dans analyze.ts et le vocabulaire dans proposal.ts, tous deux
// testés hors de Deno.

import Anthropic from 'npm:@anthropic-ai/sdk@1.25.0';
import { jsonSchemaOutputFormat } from 'npm:@anthropic-ai/sdk@1.25.0/helpers/json-schema';

import {
  handleLureVision,
  ModelFailure,
  type AnalysisTicket,
  type AnalyzeDeps,
  type LurePhoto,
  type ModelAnswer,
  type RpcOutcome,
} from './analyze.ts';
import {
  LURE_PROPOSAL_SCHEMA,
  LURE_VISION_EFFORT,
  LURE_VISION_INSTRUCTIONS,
  LURE_VISION_MAX_TOKENS,
  LURE_VISION_MODEL,
} from './proposal.ts';

const LURE_MEDIA_BUCKET = 'lure-media';
/** Au-delà, le modèle refuserait l'image ; l'app envoie des photos réduites, bien plus petites. */
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const RPC_TIMEOUT_MS = 10_000;
const PHOTO_TIMEOUT_MS = 10_000;
/**
 * Une réponse du modèle arrive en quelques secondes. Le SDK fait au plus un nouvel
 * essai : deux fois ce délai doit rester sous ce que l'app attend (75 s, lib/supabase.ts).
 */
const MODEL_TIMEOUT_MS = 30_000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

/** Appelle une fonction SQL avec le jeton de l'utilisateur (PostgREST). */
async function rpc<T>(
  baseUrl: string,
  apiKey: string,
  authorization: string,
  name: string,
  args: Record<string, unknown>,
): Promise<RpcOutcome<T>> {
  const response = await fetch(`${baseUrl}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: apiKey, Authorization: authorization },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  const raw = await response.text();
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (response.ok) return { ok: true, data: parsed as T };
  const failure = (parsed && typeof parsed === 'object' ? parsed : {}) as { code?: unknown; message?: unknown };
  return {
    ok: false,
    status: response.status,
    code: typeof failure.code === 'string' ? failure.code : null,
    message: typeof failure.message === 'string' ? failure.message : '',
  };
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const READABLE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;

/** Lit la photo dans le bucket public. null = absente, trop grosse ou d'un type que le modèle ne lit pas. */
async function loadPhoto(baseUrl: string, storagePath: string): Promise<LurePhoto | null> {
  const response = await fetch(`${baseUrl}/storage/v1/object/public/${LURE_MEDIA_BUCKET}/${storagePath}`, {
    signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS),
  });
  if (response.status === 400 || response.status === 404) return null;
  if (!response.ok) throw new Error(`bucket ${response.status}`);

  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const mediaType = READABLE_TYPES.find((t) => t === type);
  if (!mediaType) return null;

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) return null;
  return { data: toBase64(bytes), mediaType };
}

/** Interroge le modèle. Les erreurs du SDK sont classées par leur TYPE. */
async function askModel(client: Anthropic, photo: LurePhoto): Promise<ModelAnswer> {
  try {
    const message = await client.messages.parse({
      model: LURE_VISION_MODEL,
      max_tokens: LURE_VISION_MAX_TOKENS,
      system: LURE_VISION_INSTRUCTIONS,
      output_config: {
        effort: LURE_VISION_EFFORT,
        format: jsonSchemaOutputFormat(LURE_PROPOSAL_SCHEMA),
      },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: photo.mediaType, data: photo.data } },
            { type: 'text', text: 'Voici la photo. Propose la fiche de ce leurre.' },
          ],
        },
      ],
    });
    return {
      stopReason: message.stop_reason,
      parsed: message.parsed_output ?? null,
      usage: { input_tokens: message.usage.input_tokens, output_tokens: message.usage.output_tokens },
    };
  } catch (error) {
    // Du plus précis au plus général.
    if (
      error instanceof Anthropic.AuthenticationError ||
      error instanceof Anthropic.PermissionDeniedError ||
      error instanceof Anthropic.PaymentRequiredError
    ) {
      throw new ModelFailure('not_configured', error.message);
    }
    if (error instanceof Anthropic.RateLimitError || error instanceof Anthropic.OverloadedError) {
      throw new ModelFailure('busy', error.message);
    }
    if (
      error instanceof Anthropic.BadRequestError ||
      error instanceof Anthropic.ContentTooLargeError ||
      error instanceof Anthropic.UnprocessableEntityError
    ) {
      // Inclut « crédit épuisé » : le texte de l'erreur est dans le journal de la fonction.
      console.error('[lure-vision] demande refusée par le service :', error.message);
      throw new ModelFailure('refused_request', error.message);
    }
    if (error instanceof Anthropic.APIConnectionError) {
      throw new ModelFailure('unavailable', error.message);
    }
    if (error instanceof Anthropic.APIError) {
      console.error('[lure-vision] erreur du service :', error.status, error.message);
      throw new ModelFailure('unavailable', error.message);
    }
    // Réponse coupée que le SDK n'a pas pu lire.
    throw new ModelFailure('bad_answer', error instanceof Error ? error.message : String(error));
  }
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  const authorization = request.headers.get('Authorization') ?? '';
  if (!/^Bearer\s+\S+/i.test(authorization)) return json(401, { error: 'not_authenticated' });

  const baseUrl = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '');
  // Clé publique du projet : celle que l'app a envoyée, sinon celle de l'environnement.
  const apiKey = request.headers.get('apikey') ?? Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  if (!baseUrl || !apiKey) return json(500, { error: 'server_misconfigured' });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: 'invalid_request' });
  }

  const aiKey = Deno.env.get('ANTHROPIC_API_KEY') ?? '';
  const client = aiKey ? new Anthropic({ apiKey: aiKey, timeout: MODEL_TIMEOUT_MS, maxRetries: 1 }) : null;

  const deps: AnalyzeDeps = {
    hasAiKey: client !== null,
    model: LURE_VISION_MODEL,
    beginAnalysis: (imageId) =>
      rpc<AnalysisTicket>(baseUrl, apiKey, authorization, 'begin_lure_analysis', { p_image_id: imageId }),
    saveAnalysis: (imageId, status, suggestion) =>
      rpc<Record<string, unknown>>(baseUrl, apiKey, authorization, 'save_lure_analysis', {
        p_image_id: imageId,
        p_status: status,
        p_suggestion: suggestion,
        p_model: LURE_VISION_MODEL,
      }),
    loadPhoto: (storagePath) => loadPhoto(baseUrl, storagePath),
    askModel: (photo) => {
      if (!client) throw new ModelFailure('not_configured');
      return askModel(client, photo);
    },
    log: (event) => console.log(JSON.stringify(event)),
  };

  const reply = await handleLureVision(deps, body);
  return json(reply.status, reply.body);
});
