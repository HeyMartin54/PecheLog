// ─── Faux serveur Supabase (PostgREST) pour les tests ────────────────────────
// Reproduit ce dont dépend la synchronisation :
//  • clé primaire unique → erreur 23505 (HTTP 409) sur un doublon ;
//  • panne réseau → { data: null, error, status: 0 } SANS exception (c'est ainsi
//    que supabase-js rapporte un fetch qui échoue) ;
//  • session absente → erreur SESSION_MISSING (garde de lib/supabase.ts) ;
//  • pannes injectables pour une table / opération donnée ;
//  • colonnes connues (facultatif) : une clé inconnue dans les données envoyées
//    est refusée (PGRST204, HTTP 400), comme le fait PostgREST ;
//  • lignes propres à chaque compte (facultatif, `ownerColumn`) : la politique
//    RLS « USING (auth.uid() = user_id) WITH CHECK (idem) » de DATABASE.md ;
//  • latence optionnelle, pour tester ce qui arrive PENDANT une requête ;
//  • réponse retenue (facultatif, `onResponse`) : la requête est exécutée, sa
//    réponse arrive plus tard (signal faible : elle peut être dépassée) ;
//  • fonctions distantes (`rpc`) : déclarées dans `server.rpc`. Une fonction non
//    déclarée « n'existe pas » (PGRST202), comme sur un projet où le script du
//    catalogue de leurres n'a pas été exécuté.

type Row = Record<string, unknown>;
type PgError = { message: string; code: string; details?: string | null; hint?: string };
type Result = { data: unknown; error: PgError | null; status: number; count?: number | null };
type Op = 'select' | 'insert' | 'upsert' | 'update' | 'delete';
/** `status: 0` = la fonction a travaillé, mais sa réponse s'est perdue en route. */
export type FunctionReply = { status: number; body: unknown };

export const SESSION_MISSING_MESSAGE = 'SESSION_MISSING';

export const server = {
  tables: {} as Record<string, Row[]>,
  /** false : toute requête échoue comme une coupure réseau */
  online: true,
  /** Utilisateur de la session valide, ou null */
  sessionUserId: 'user-1' as string | null,
  /** Délai artificiel avant chaque réponse (ms) */
  latencyMs: 0,
  /** Pannes à injecter : la première qui correspond est consommée */
  failures: [] as { table: string; op: Op; result: Result }[],
  /** Colonnes de chaque table (si renseigné : toute autre clé est refusée) */
  columns: {} as Record<string, string[]>,
  /**
   * Colonne qui porte le propriétaire des lignes d'une table, ex.
   * `{ trips: 'user_id' }` (si renseigné pour la table) :
   *  • un select ne retourne que les lignes de l'utilisateur de la session ;
   *  • un upsert qui tombe sur une ligne d'un autre compte, ou qui écrit une
   *    ligne au nom d'un autre, est refusé EN ENTIER (42501, HTTP 403) : c'est
   *    ce que fait PostgreSQL pour INSERT … ON CONFLICT DO UPDATE ;
   *  • un update / delete qui touche une ligne d'un autre compte est refusé de
   *    même. (PostgreSQL, lui, ignorerait ces lignes sans rien dire : ici le
   *    refus rend visible une requête qui vise les données d'un autre.)
   */
  ownerColumn: {} as Record<string, string>,
  /** Journal de toutes les requêtes reçues */
  log: [] as { table: string; op: Op; payload?: unknown }[],
  /** Appelé au début de chaque requête (pour agir « pendant » un envoi) */
  onRequest: null as null | ((table: string, op: Op) => void | Promise<void>),
  /** Fonctions distantes : nom → ce qu'elle répond (journal et pannes : table `rpc:<nom>`, op `select`) */
  rpc: {} as Record<string, (args: Row) => Result | Promise<Result>>,
  /** Demandes d'adresses signées reçues par le Storage */
  signedUrlRequests: [] as { bucket: string; paths: string[] }[],
  /**
   * Fonctions serveur (Edge Functions) : nom → réponse HTTP. Une fonction non
   * déclarée « n'est pas déployée » (404 de la passerelle). Journal : table
   * `fn:<nom>`, op `select`.
   */
  functions: {} as Record<string, (body: unknown) => FunctionReply | Promise<FunctionReply>>,
  /**
   * Appelé quand la réponse est PRÊTE, avant qu'elle soit remise (si renseigné
   * au moment où la requête part) : le serveur a déjà exécuté la requête ;
   * retourner une promesse retient la réponse, qui garde l'état de ce moment-là.
   */
  onResponse: null as null | ((table: string, op: Op) => void | Promise<void>),

  reset() {
    this.tables = {};
    this.online = true;
    this.sessionUserId = 'user-1';
    this.latencyMs = 0;
    this.failures = [];
    this.columns = {};
    this.ownerColumn = {};
    this.log = [];
    this.onRequest = null;
    this.rpc = {};
    this.signedUrlRequests = [];
    this.functions = {};
    this.onResponse = null;
  },
  rows(table: string): Row[] {
    return (this.tables[table] ??= []);
  },
  count(table: string, op: Op): number {
    return this.log.filter((l) => l.table === table && l.op === op).length;
  },
};

const NETWORK_ERROR: Result = {
  data: null,
  error: { message: 'TypeError: Network request failed', code: '' },
  status: 0,
};
const NO_SESSION: Result = {
  data: null,
  error: { message: `Error: ${SESSION_MISSING_MESSAGE}`, code: '' },
  status: 0,
};

class Builder implements PromiseLike<Result> {
  private op: Op = 'select';
  private payload: unknown = null;
  private filters: ((row: Row) => boolean)[] = [];
  private wantsRows = false;
  private mode: 'many' | 'single' | 'maybeSingle' = 'many';
  private rangeFrom: number | null = null;
  private rangeTo: number | null = null;
  private limitTo: number | null = null;
  private orderBy: { column: string; ascending: boolean } | null = null;

  constructor(private table: string) {}

  select() { if (this.op === 'select') this.op = 'select'; this.wantsRows = true; return this; }
  insert(payload: unknown) { this.op = 'insert'; this.payload = payload; return this; }
  upsert(payload: unknown) { this.op = 'upsert'; this.payload = payload; return this; }
  update(payload: unknown) { this.op = 'update'; this.payload = payload; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(column: string, value: unknown) { this.filters.push((r) => r[column] === value); return this; }
  gt(column: string, value: unknown) {
    // Deux dates se comparent comme des instants, quel que soit leur format d'écriture
    const rank = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : (v as number));
    this.filters.push((r) => r[column] != null && rank(r[column]) > rank(value));
    return this;
  }
  in(column: string, values: unknown[]) { this.filters.push((r) => values.includes(r[column])); return this; }
  is(column: string, value: unknown) { this.filters.push((r) => (r[column] ?? null) === value); return this; }
  not(column: string, _op: string, value: unknown) { this.filters.push((r) => (r[column] ?? null) !== value); return this; }
  order(column: string, opts?: { ascending?: boolean }) {
    this.orderBy = { column, ascending: opts?.ascending !== false };
    return this;
  }
  limit(n: number) { this.limitTo = n; return this; }
  range(from: number, to: number) { this.rangeFrom = from; this.rangeTo = to; return this; }
  abortSignal() { return this; }
  single() { this.mode = 'single'; return this; }
  maybeSingle() { this.mode = 'maybeSingle'; return this; }

  private async execute(): Promise<Result> {
    server.log.push({ table: this.table, op: this.op, payload: this.payload });
    if (server.onRequest) await server.onRequest(this.table, this.op);
    if (server.latencyMs > 0) await new Promise((r) => setTimeout(r, server.latencyMs));

    if (!server.online) return NETWORK_ERROR;
    if (!server.sessionUserId) return NO_SESSION;

    const failureIndex = server.failures.findIndex((f) => f.table === this.table && f.op === this.op);
    if (failureIndex !== -1) return server.failures.splice(failureIndex, 1)[0].result;

    // Clé inconnue dans les données écrites : PostgREST refuse toute la requête
    const known = server.columns[this.table];
    if (known && (this.op === 'insert' || this.op === 'upsert' || this.op === 'update')) {
      const written = (Array.isArray(this.payload) ? this.payload : [this.payload]) as Row[];
      const unknown = written.flatMap((r) => Object.keys(r ?? {})).find((k) => !known.includes(k));
      if (unknown) {
        return {
          data: null,
          error: {
            message: `Could not find the '${unknown}' column of '${this.table}' in the schema cache`,
            code: 'PGRST204',
          },
          status: 400,
        };
      }
    }

    const rows = server.rows(this.table);
    const ownerColumn = server.ownerColumn[this.table];
    const foreign = (r: Row) => ownerColumn != null && r[ownerColumn] !== server.sessionUserId;
    // Un select ne « voit » que les lignes de l'utilisateur (politique USING)
    const matches = (r: Row) =>
      this.filters.every((f) => f(r)) && !(this.op === 'select' && foreign(r));
    let affected: Row[] = [];

    if (ownerColumn != null && this.op !== 'select') {
      const incoming = (Array.isArray(this.payload) ? this.payload : [this.payload]) as Row[];
      const conflict =
        this.op === 'upsert' && incoming.some((raw) => rows.some((r) => r.id === raw.id && foreign(r)));
      const refused =
        this.op === 'insert' || this.op === 'upsert'
          ? conflict || incoming.some((raw) => foreign(raw ?? {}))
          : rows.some((r) => matches(r) && foreign(r));
      if (refused) {
        return {
          data: null,
          error: {
            message: `new row violates row-level security policy${conflict ? ' (USING expression)' : ''} for table "${this.table}"`,
            code: '42501',
          },
          status: 403,
        };
      }
    }

    if (this.op === 'insert' || this.op === 'upsert') {
      const incoming = (Array.isArray(this.payload) ? this.payload : [this.payload]) as Row[];
      for (const raw of incoming) {
        const row: Row = { ...raw };
        if (row.id == null) row.id = `srv-${rows.length + 1}-${Math.random().toString(36).slice(2, 8)}`;
        const existing = rows.findIndex((r) => r.id === row.id);
        if (existing !== -1) {
          if (this.op === 'insert') {
            return {
              data: null,
              error: { message: `duplicate key value violates unique constraint "${this.table}_pkey"`, code: '23505' },
              status: 409,
            };
          }
          rows[existing] = { ...rows[existing], ...row };
          affected.push(rows[existing]);
        } else {
          rows.push(row);
          affected.push(row);
        }
      }
    } else if (this.op === 'update') {
      for (const r of rows) {
        if (matches(r)) { Object.assign(r, this.payload as Row); affected.push(r); }
      }
    } else if (this.op === 'delete') {
      affected = rows.filter(matches);
      server.tables[this.table] = rows.filter((r) => !matches(r));
    } else {
      affected = rows.filter(matches);
      if (this.orderBy) {
        const { column, ascending } = this.orderBy;
        affected = [...affected].sort((a, b) => {
          const av = String(a[column] ?? '');
          const bv = String(b[column] ?? '');
          return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (this.rangeFrom != null && this.rangeTo != null) affected = affected.slice(this.rangeFrom, this.rangeTo + 1);
      if (this.limitTo != null) affected = affected.slice(0, this.limitTo);
    }

    const returnsRows = this.op === 'select' || this.wantsRows;
    const copies = affected.map((r) => ({ ...r }));
    if (this.mode === 'many') {
      return { data: returnsRows ? copies : null, error: null, status: this.op === 'insert' ? 201 : 200, count: copies.length };
    }
    if (copies.length === 1) return { data: copies[0], error: null, status: 200 };
    if (copies.length === 0 && this.mode === 'maybeSingle') return { data: null, error: null, status: 200 };
    return {
      data: null,
      error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' },
      status: 406,
    };
  }

  then<TResult1 = Result, TResult2 = never>(
    onfulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    // Sans `onResponse`, la réponse est remise exactement comme avant
    const result = server.onResponse
      ? this.execute().then(async (r) => {
          await server.onResponse?.(this.table, this.op);
          return r;
        })
      : this.execute();
    return result.then(onfulfilled, onrejected);
  }
}

/** Adresse signée que le faux Storage donne pour un fichier (les tests s'y réfèrent). */
export function signedUrlFor(bucket: string, path: string): string {
  return `https://fake.supabase.co/storage/v1/object/sign/${bucket}/${path}?token=test`;
}

async function callRpc(name: string, args: Row): Promise<Result> {
  const table = `rpc:${name}`;
  server.log.push({ table, op: 'select', payload: args });
  if (server.onRequest) await server.onRequest(table, 'select');
  if (server.latencyMs > 0) await new Promise((r) => setTimeout(r, server.latencyMs));

  if (!server.online) return NETWORK_ERROR;
  if (!server.sessionUserId) return NO_SESSION;

  const failureIndex = server.failures.findIndex((f) => f.table === table && f.op === 'select');
  if (failureIndex !== -1) return server.failures.splice(failureIndex, 1)[0].result;

  const handler = server.rpc[name];
  if (!handler) {
    return {
      data: null,
      error: { message: `Could not find the function public.${name} in the schema cache`, code: 'PGRST202' },
      status: 404,
    };
  }
  return handler(args);
}

/**
 * Appel d'une fonction serveur, avec les mêmes formes de résultat que supabase-js :
 * { data, error: null } pour un 2xx ; sinon `error.context` est la réponse HTTP
 * (status, json()) ; sans réponse du tout (réseau), `error` n'a pas de `context`.
 */
async function invokeFunction(name: string, options: { body?: unknown } = {}) {
  const table = `fn:${name}`;
  server.log.push({ table, op: 'select', payload: options.body });
  if (server.onRequest) await server.onRequest(table, 'select');
  if (server.latencyMs > 0) await new Promise((r) => setTimeout(r, server.latencyMs));

  if (!server.online) {
    return { data: null, error: { name: 'FunctionsFetchError', message: 'Failed to send a request to the Edge Function' } };
  }
  const handler = server.functions[name];
  const reply: FunctionReply = handler
    ? await handler(options.body)
    : { status: 404, body: { code: 'NOT_FOUND', message: 'Requested function was not found' } };
  if (reply.status >= 200 && reply.status < 300) return { data: reply.body, error: null };
  if (reply.status === 0) {
    return { data: null, error: { name: 'FunctionsFetchError', message: 'Failed to send a request to the Edge Function' } };
  }
  return {
    data: null,
    error: {
      name: 'FunctionsHttpError',
      message: 'Edge Function returned a non-2xx status code',
      context: { status: reply.status, json: async () => reply.body },
    },
  };
}

export const supabase = {
  from: (table: string) => new Builder(table),
  rpc: (name: string, args: Row = {}): PromiseLike<Result> => callRpc(name, args),
  functions: { invoke: invokeFunction },
  storage: {
    from: (bucket: string) => ({
      getPublicUrl: (path: string) => ({
        data: { publicUrl: `https://fake.supabase.co/storage/v1/object/public/${bucket}/${path}` },
      }),
      // Adresses signées (bucket privé). Comme le vrai Storage : une seule réponse pour
      // tous les fichiers, et aucune adresse pour un fichier hors du dossier de
      // l'utilisateur connecté (règle « Users can read own media » de catch-media).
      createSignedUrls: async (paths: string[], _expiresIn: number) => {
        server.signedUrlRequests.push({ bucket, paths: [...paths] });
        if (!server.online) return { data: null, error: { message: 'TypeError: Network request failed' } };
        if (!server.sessionUserId) return { data: null, error: { message: `Error: ${SESSION_MISSING_MESSAGE}` } };
        return {
          data: paths.map((path) =>
            path.startsWith(`${server.sessionUserId}/`)
              ? { path, signedUrl: signedUrlFor(bucket, path), error: null }
              : { path, signedUrl: null, error: 'Object not found' },
          ),
          error: null,
        };
      },
    }),
  },
  auth: {
    getSession: async () => ({
      data: {
        session: server.sessionUserId
          ? { access_token: 'jwt', user: { id: server.sessionUserId, email: 'test@example.com' } }
          : null,
      },
      error: null,
    }),
  },
};

export async function getSessionUserId(): Promise<string | null> {
  return server.online ? server.sessionUserId : null;
}

export const SUPABASE_URL = 'https://fake.supabase.co';
export const SUPABASE_ANON_KEY = 'anon-key';
