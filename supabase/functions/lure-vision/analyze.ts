// ─── lure-vision : déroulement d'une analyse ─────────────────────────────────
// Toute la logique de la fonction serveur, SANS rien de propre à Deno : la base,
// le fichier et le modèle sont fournis par l'appelant (index.ts en production,
// des doublures dans __tests__/lureVision.test.ts).
//
// Une analyse :
//   1. la base réserve l'analyse (begin_lure_analysis) : le brouillon est bien
//      celui de l'utilisateur, son quota du jour n'est pas dépassé — et c'est la
//      BASE qui donne le chemin du fichier, jamais l'app ;
//   2. la photo est lue dans le bucket ;
//   3. le modèle répond selon un schéma strict ;
//   4. la réponse est vérifiée puis rangée sur le brouillon (save_lure_analysis).
// Un échec après l'étape 1 est toujours noté sur le brouillon ('failed') : l'app
// sait qu'elle peut réessayer, dans la limite du nombre d'essais par photo.

import { sanitizeProposal } from './proposal.ts';

export type RpcOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string | null; message: string };

export type AnalysisTicket = {
  image_id: string;
  storage_path: string;
  attempts: number;
  remaining_today: number | null;
};

export type LurePhoto = {
  /** Contenu du fichier, en base64. */
  data: string;
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
};

export type ModelAnswer = {
  stopReason: string | null;
  /** Objet déjà analysé par le SDK (null si la réponse est vide). */
  parsed: unknown;
  usage?: { input_tokens?: number; output_tokens?: number };
};

/**
 * Pourquoi l'appel au modèle a échoué — établi d'après le TYPE de l'erreur du
 * SDK, jamais d'après son texte.
 *   not_configured  clé absente, refusée ou sans crédit : le propriétaire doit agir
 *   busy            trop de demandes ou service surchargé : réessayer plus tard
 *   refused_request le service refuse cette demande (photo illisible pour lui…)
 *   unavailable     pas de réponse (réseau, délai, erreur du service)
 *   bad_answer      réponse inexploitable
 */
export type ModelFailureKind = 'not_configured' | 'busy' | 'refused_request' | 'unavailable' | 'bad_answer';

export class ModelFailure extends Error {
  kind: ModelFailureKind;
  constructor(kind: ModelFailureKind, message: string = kind) {
    super(message);
    this.name = 'ModelFailure';
    this.kind = kind;
  }
}

export type AnalyzeDeps = {
  /** La clé de l'IA est-elle configurée (secret ANTHROPIC_API_KEY) ? */
  hasAiKey: boolean;
  /** Nom du modèle, rangé avec la proposition. */
  model: string;
  beginAnalysis(imageId: string): Promise<RpcOutcome<AnalysisTicket>>;
  saveAnalysis(
    imageId: string,
    status: 'done' | 'empty' | 'failed',
    suggestion: Record<string, unknown> | null,
  ): Promise<RpcOutcome<Record<string, unknown>>>;
  /** null = fichier absent, trop gros ou d'un type que le modèle ne lit pas. Lève une erreur si le bucket ne répond pas. */
  loadPhoto(storagePath: string): Promise<LurePhoto | null>;
  /** Lève une ModelFailure en cas d'échec. */
  askModel(photo: LurePhoto): Promise<ModelAnswer>;
  log?(event: Record<string, unknown>): void;
};

export type HttpReply = { status: number; body: Record<string, unknown> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Refus de la base → réponse HTTP. Les messages comparés sont ceux de NOS fonctions SQL. */
function replyForRpcFailure(failure: { status: number; code: string | null; message: string }): HttpReply {
  const message = failure.message ?? '';
  if (message.includes('draft_not_found')) return { status: 404, body: { error: 'draft_not_found' } };
  if (message.includes('ai_quota_exceeded')) return { status: 429, body: { error: 'ai_quota_exceeded' } };
  if (message.includes('ai_attempts_exceeded')) return { status: 409, body: { error: 'ai_attempts_exceeded' } };
  // Rien à refaire (la proposition est déjà rangée) ou analyse peut-être encore en cours :
  // rien n'a été compté, l'app relit le brouillon.
  if (message.includes('already_analysed')) return { status: 409, body: { error: 'already_analysed' } };
  if (message.includes('analysis_in_progress')) return { status: 409, body: { error: 'analysis_in_progress' } };
  if (
    message.includes('not_authenticated') ||
    failure.status === 401 ||
    failure.status === 403 ||
    failure.code === '42501' ||
    (failure.code ?? '').startsWith('PGRST3') // jeton absent, expiré ou invalide
  ) {
    return { status: 401, body: { error: 'not_authenticated' } };
  }
  // Fonction SQL absente : le script de la Phase 2 n'a pas été exécuté.
  if (failure.code === 'PGRST202' || failure.code === '42883') {
    return { status: 503, body: { error: 'not_installed' } };
  }
  return { status: 502, body: { error: 'database_unavailable' } };
}

const REPLY_FOR_MODEL_FAILURE: Record<ModelFailureKind, HttpReply> = {
  // Clé refusée par le service (invalide, sans droit, crédit épuisé). Distinct de « clé
  // absente » : ici l'analyse a déjà été réservée et comptée — l'app ne doit pas
  // revenir d'elle-même, elle userait un essai par photo pour rien.
  not_configured: { status: 503, body: { error: 'ai_key_rejected' } },
  busy: { status: 503, body: { error: 'ai_busy' } },
  refused_request: { status: 502, body: { error: 'ai_request_refused' } },
  unavailable: { status: 502, body: { error: 'ai_unavailable' } },
  bad_answer: { status: 502, body: { error: 'ai_bad_answer' } },
};

/** Traite une demande à la fonction. Ne lève jamais d'exception. */
export async function handleLureVision(deps: AnalyzeDeps, body: unknown): Promise<HttpReply> {
  const request = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const imageId = typeof request.image_id === 'string' ? request.image_id : '';
  if (request.action !== 'analyze' || !UUID.test(imageId)) {
    return { status: 400, body: { error: 'invalid_request' } };
  }

  // Sans clé, rien n'est réservé : ni essai ni quota ne sont consommés.
  if (!deps.hasAiKey) return { status: 503, body: { error: 'ai_not_configured' } };

  let ticket: RpcOutcome<AnalysisTicket>;
  try {
    ticket = await deps.beginAnalysis(imageId);
  } catch {
    return { status: 502, body: { error: 'database_unavailable' } };
  }
  if (!ticket.ok) return replyForRpcFailure(ticket);

  /** Note l'issue sur le brouillon ; la réponse de la base prime si elle refuse. */
  const finish = async (
    status: 'done' | 'empty' | 'failed',
    suggestion: Record<string, unknown> | null,
    reply: HttpReply,
  ): Promise<HttpReply> => {
    let saved: RpcOutcome<Record<string, unknown>>;
    try {
      saved = await deps.saveAnalysis(imageId, status, suggestion);
    } catch {
      return status === 'failed' ? reply : { status: 502, body: { error: 'database_unavailable' } };
    }
    if (!saved.ok) return status === 'failed' ? reply : replyForRpcFailure(saved);
    if (reply.status !== 200) return reply;
    return { status: 200, body: { ...reply.body, image: saved.data, remaining_today: ticket.data.remaining_today } };
  };

  let photo: LurePhoto | null;
  try {
    photo = await deps.loadPhoto(ticket.data.storage_path);
  } catch {
    return finish('failed', null, { status: 502, body: { error: 'photo_unavailable' } });
  }
  if (!photo) {
    // Fichier absent ou illisible pour le modèle : réessayer n'y changerait rien.
    return finish('empty', { reason: 'photo_unreadable' }, { status: 200, body: { status: 'empty', reason: 'photo_unreadable' } });
  }

  let answer: ModelAnswer;
  try {
    answer = await deps.askModel(photo);
  } catch (error) {
    const kind: ModelFailureKind = error instanceof ModelFailure ? error.kind : 'unavailable';
    deps.log?.({ event: 'lure-vision', outcome: 'model_failure', kind, attempts: ticket.data.attempts });
    return finish('failed', null, REPLY_FOR_MODEL_FAILURE[kind]);
  }

  deps.log?.({
    event: 'lure-vision',
    outcome: answer.stopReason,
    attempts: ticket.data.attempts,
    input_tokens: answer.usage?.input_tokens,
    output_tokens: answer.usage?.output_tokens,
  });

  // Le modèle a décliné la demande : rien à proposer, et inutile d'insister.
  if (answer.stopReason === 'refusal') {
    return finish('empty', { reason: 'declined' }, { status: 200, body: { status: 'empty', reason: 'declined' } });
  }
  // Réponse coupée ou hors schéma : à jeter, un nouvel essai peut réussir.
  if (answer.stopReason !== 'end_turn' || answer.parsed == null) {
    return finish('failed', null, REPLY_FOR_MODEL_FAILURE.bad_answer);
  }

  const clean = sanitizeProposal(answer.parsed);
  if (clean.kind === 'none') {
    return finish(
      'empty',
      { reason: clean.reason, lure_count: clean.lure_count },
      { status: 200, body: { status: 'empty', reason: clean.reason } },
    );
  }
  return finish('done', clean.proposal, { status: 200, body: { status: 'done' } });
}
