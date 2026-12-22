import { useEffect, useState } from 'react';

import { getQueueSummary, subscribeQueue, type QueueSummary } from '@/lib/offlineQueue';

const EMPTY: QueueSummary = {
  total: 0,
  pendingCatches: 0,
  pendingMedia: 0,
  blockedMedia: 0,
  blocked: 0,
  otherUsers: 0,
  lastError: null,
};

/**
 * État de la file d'attente pour un utilisateur, tenu à jour en direct
 * (lecture locale uniquement : fonctionne sans réseau).
 */
export function useQueueSummary(userId: string | null): QueueSummary {
  const [summary, setSummary] = useState<QueueSummary>(EMPTY);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      getQueueSummary(userId)
        .then((next) => { if (!cancelled) setSummary(next); })
        .catch(() => undefined);
    };
    load();
    const unsubscribe = subscribeQueue(load);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [userId]);

  return summary;
}
