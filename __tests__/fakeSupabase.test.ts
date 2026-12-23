import { server, supabase } from './helpers/fakeSupabase';

// Le faux serveur sert de référence à tous les tests de synchronisation : ce
// qu'il prétend reproduire du vrai (ici, « chacun ses lignes ») est vérifié.

const ME = 'user-1';
const OTHER = 'user-2';
const row = (id: string, userId: string, notes: string | null = null) => ({ id, user_id: userId, notes });

beforeEach(() => {
  server.reset();
  server.rows('trips').push(row('a_moi', ME), row('a_l_autre', OTHER));
});

describe('faux serveur : lignes propres à chaque compte (réglage facultatif)', () => {
  it('sans le réglage, rien ne change : toutes les lignes sont lues et écrites', async () => {
    expect((await supabase.from('trips').select()).data).toHaveLength(2);
    const { error } = await supabase.from('trips').upsert([row('a_l_autre', ME, 'écrasé')]);
    expect(error).toBeNull();
    expect(server.rows('trips')[1]).toEqual(row('a_l_autre', ME, 'écrasé'));
  });

  describe('avec le réglage', () => {
    beforeEach(() => {
      server.ownerColumn = { trips: 'user_id' };
    });

    it('un select ne retourne que les lignes de l\'utilisateur de la session', async () => {
      const all = await supabase.from('trips').select();
      expect((all.data as { id: string }[]).map((r) => r.id)).toEqual(['a_moi']);
      const one = await supabase.from('trips').select().eq('id', 'a_l_autre').maybeSingle();
      expect(one).toMatchObject({ data: null, error: null });
    });

    it('un upsert qui tombe sur la ligne d\'un autre compte est refusé EN ENTIER (42501, HTTP 403)', async () => {
      const result = await supabase.from('trips').upsert([row('nouveau', ME), row('a_l_autre', ME, 'écrasé')]);
      expect(result.error?.code).toBe('42501');
      expect(result.status).toBe(403);
      // Rien n'a été écrit, pas même la ligne qui ne posait pas de problème
      expect(server.rows('trips')).toEqual([row('a_moi', ME), row('a_l_autre', OTHER)]);
    });

    it('un upsert de ses propres lignes passe ; une ligne écrite au nom d\'un autre est refusée', async () => {
      expect((await supabase.from('trips').upsert([row('a_moi', ME, 'modifié'), row('nouveau', ME)])).error).toBeNull();
      expect(server.rows('trips').map((r) => r.id)).toEqual(['a_moi', 'a_l_autre', 'nouveau']);
      expect((await supabase.from('trips').upsert([row('pour_l_autre', OTHER)])).error?.code).toBe('42501');
      expect((await supabase.from('trips').insert(row('pour_l_autre', OTHER))).error?.code).toBe('42501');
    });

    it('un update ou un delete qui touche la ligne d\'un autre compte est refusé ; limité aux siennes, il passe', async () => {
      expect((await supabase.from('trips').update({ notes: 'x' }).in('id', ['a_moi', 'a_l_autre'])).error?.code).toBe('42501');
      expect((await supabase.from('trips').delete().in('id', ['a_moi', 'a_l_autre'])).error?.code).toBe('42501');
      expect(server.rows('trips')).toEqual([row('a_moi', ME), row('a_l_autre', OTHER)]);

      expect((await supabase.from('trips').delete().in('id', ['a_moi', 'a_l_autre']).eq('user_id', ME)).error).toBeNull();
      expect(server.rows('trips')).toEqual([row('a_l_autre', OTHER)]);
    });

    it('les autres tables ne sont pas concernées', async () => {
      server.rows('catches').push(row('c1', OTHER));
      expect((await supabase.from('catches').select()).data).toHaveLength(1);
    });
  });
});

describe('faux serveur : filtre « plus grand que »', () => {
  it('compare deux dates comme des instants, quel que soit leur format', async () => {
    server.reset();
    server.rows('trips').push(
      { id: 'avant', started_at: '2026-06-01T07:59:59.000Z' },
      { id: 'meme_instant', started_at: '2026-06-01T08:00:00+00:00' },
      { id: 'apres', started_at: '2026-06-01T04:00:01-04:00' },
      { id: 'sans_date', started_at: null },
    );
    const { data } = await supabase.from('trips').select().gt('started_at', '2026-06-01T08:00:00.000Z');
    expect((data as { id: string }[]).map((r) => r.id)).toEqual(['apres']);
  });
});

describe('faux serveur : réponse retenue (réglage facultatif)', () => {
  it('la requête est exécutée tout de suite ; sa réponse, retenue, garde l\'état de ce moment-là', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    server.onResponse = (table, op) => (table === 'trips' && op === 'select' ? gate : undefined);

    let answered = false;
    const reading = supabase.from('trips').select().then((result) => {
      answered = true;
      return result;
    });
    // Une écriture (non retenue) passe pendant ce temps
    expect((await supabase.from('trips').upsert([row('nouveau', ME)])).error).toBeNull();
    expect(answered).toBe(false);

    release();
    // La lecture rapporte ce que le serveur avait AVANT l'écriture
    expect((await reading).data).toEqual([row('a_moi', ME), row('a_l_autre', OTHER)]);
    expect(server.rows('trips')).toHaveLength(3);
  });
});
