import { createStoredList } from '@/lib/storedList';

// ─── Prises en attente supprimées par l'utilisateur ──────────────────────────
//
// Une prise « en attente » est peut-être déjà sur le serveur sans que l'app le
// sache (réponse perdue, app tuée pendant l'envoi). Quand l'utilisateur la
// supprime, son identifiant est noté ICI jusqu'à ce que la suppression ait été
// rejouée sur le serveur. Deux lecteurs :
//  • la synchronisation (lib/offlineSync.ts), qui rejoue la suppression ;
//  • le magasin des prises (lib/catchStore.ts), qui écarte ces prises d'une
//    réponse du serveur — sinon elles réapparaissaient entre-temps.
// Module à part : le magasin ne peut pas importer la synchronisation (cycle).

export type DeletedPending = { id: string; userId: string; at: number };

/** Même clé que les versions précédentes : les suppressions déjà notées sont conservées. */
const DELETED_PENDING_KEY = '@pechelog_deleted_pending_v1';
/** Au-delà, la suppression est oubliée sans être rejouée. */
export const DELETED_PENDING_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const stored = createStoredList<DeletedPending>(DELETED_PENDING_KEY);

/** Toutes les suppressions notées (tous comptes confondus). Ne lève jamais. */
export function readDeletedPending(): Promise<DeletedPending[]> {
  return stored.read();
}

/** Note une suppression à rejouer sur le serveur (sans effet si déjà notée). */
export function noteDeletedPending(id: string, userId: string): Promise<void> {
  return stored.update((list) =>
    list.some((d) => d.id === id) ? list : [...list, { id, userId, at: Date.now() }],
  );
}

/** La suppression a été rejouée (ou a expiré) : plus rien à retenir. */
export function forgetDeletedPending(id: string): Promise<void> {
  return stored.update((list) => (list.some((d) => d.id === id) ? list.filter((d) => d.id !== id) : list));
}
