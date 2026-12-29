// Serveur de test pour les photos de leurres importées (Phase 2) : la table
// lure_images, ses fonctions SQL et la fonction serveur « lure-vision », en version
// réduite. Partagé par les tests du magasin (lureDrafts) et de l'écran d'import.

import { server, type FunctionReply } from './fakeSupabase';

const serverDrafts = () => server.rows('lure_images');

/** Proposition de l'IA telle que le serveur la range (profondeur en mètres). */
export const XRAP = {
  lure_count: 1,
  brand: 'Rapala',
  model: 'X-Rap',
  size_label: '10 cm',
  color_name: 'Perch',
  category: 'Poisson nageur',
  depth_min_m: 0.9144,
  depth_max_m: 2.4384,
  speed_min_kmh: 3,
  speed_max_kmh: 6,
  target_species: ['Doré jaune', 'Brochet'],
  usage_notes: 'Traîne lente.',
  identified_by: 'text',
  confidence: 'high',
};

export function draftRow(userId: string, n: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `img-${n}`,
    user_id: userId,
    lure_id: null,
    status: 'draft',
    storage_path: `lures/${userId}/photo-${n}.jpg`,
    ai_status: 'none',
    ai_suggestion: null,
    ai_model: null,
    ai_attempts: 0,
    ai_requested_at: null,
    suggested_lure_id: null,
    created_at: `2026-12-28T10:00:${String(n).padStart(2, '0')}Z`,
    updated_at: '2026-12-28T10:00:00Z',
    ...overrides,
  };
}

/** Fonctions SQL de la Phase 2, en version de test. */
export function installDraftFunctions(): void {
  server.rpc.is_admin = () => ({ data: false, error: null, status: 200 });
  server.rpc.create_lure_draft = (args) => {
    const path = String(args.p_storage_path);
    let existing = serverDrafts().find((r) => r.storage_path === path);
    if (!existing) {
      existing = draftRow(String(server.sessionUserId), serverDrafts().length + 1, { storage_path: path });
      serverDrafts().push(existing);
    }
    return { data: { ...existing }, error: null, status: 200 };
  };
  server.rpc.reject_lure_draft = (args) => {
    const found = serverDrafts().find((r) => r.id === args.p_image_id && r.status === 'draft');
    if (!found) return { data: null, error: { message: 'draft_not_found', code: 'P0001' }, status: 400 };
    found.status = 'rejected';
    return { data: { ...found }, error: null, status: 200 };
  };
  server.rpc.publish_lure_from_draft = (args) => {
    const found = serverDrafts().find((r) => r.id === args.p_image_id && r.status === 'draft');
    if (!found) return { data: null, error: { message: 'draft_not_found', code: 'P0001' }, status: 400 };
    const p = args.p_payload as Record<string, unknown>;
    if (!String(p.model ?? '').trim()) {
      return { data: null, error: { message: 'model_required', code: 'P0001' }, status: 400 };
    }
    const display = [p.brand, p.model, p.size_label, p.color_name].filter(Boolean).join(' ');
    const card = {
      id: `card-${server.rows('lure_catalog').length + 1}`,
      brand: p.brand ?? null,
      model: p.model,
      size_label: p.size_label ?? null,
      color_name: p.color_name ?? null,
      display_name: display,
      category: p.category ?? null,
      target_species: p.target_species ?? [],
      photo_path: found.storage_path,
      created_by: server.sessionUserId,
      status: 'active',
    };
    server.rows('lure_catalog').push(card);
    const box = server.rows('user_lures');
    let lure = p.user_lure_id ? box.find((r) => r.id === p.user_lure_id) : undefined;
    // Comme publish_lure : un leurre à relier qui n'existe pas (ou plus) est une erreur.
    if (p.user_lure_id && !lure) {
      return { data: null, error: { message: 'lure_not_found', code: 'P0001' }, status: 400 };
    }
    if (lure) {
      lure.catalog_lure_id = card.id;
      lure.photo_url = p.photo_url ?? lure.photo_url;
    } else {
      lure = {
        id: `box-${box.length + 1}`,
        user_id: server.sessionUserId,
        name: p.label ?? display,
        size: card.size_label,
        color: card.color_name,
        notes: p.notes ?? null,
        photo_url: p.photo_url ?? null,
        created_at: '2026-12-28T11:00:00Z',
        catalog_lure_id: card.id,
      };
      box.push(lure);
    }
    found.status = 'reference';
    found.lure_id = card.id;
    return {
      data: { was_existing: false, box_existing: false, user_lure: { ...lure }, catalog: { ...card }, image: { ...found } },
      error: null,
      status: 200,
    };
  };
}

/** La fonction serveur « lure-vision » est déployée et l'IA répond. */
export function installVision(reply?: (imageId: string) => FunctionReply | Promise<FunctionReply>): void {
  server.functions['lure-vision'] = (body) => {
    const imageId = String((body as { image_id?: string }).image_id);
    if (reply) return reply(imageId);
    const found = serverDrafts().find((r) => r.id === imageId);
    if (!found) return { status: 404, body: { error: 'draft_not_found' } };
    found.ai_status = 'done';
    found.ai_suggestion = XRAP;
    found.ai_attempts = Number(found.ai_attempts) + 1;
    return { status: 200, body: { status: 'done', image: { ...found }, remaining_today: 149 } };
  };
}
