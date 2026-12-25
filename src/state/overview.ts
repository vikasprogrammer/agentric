/**
 * The Overview page's own settings: which goal is the company's main one, and the AREAS that matter in
 * running it, each watched by at most one goal. An area with no goal is kept on purpose: it is how the page
 * says "nobody is watching this", which a plain list of pinned goals cannot do. Only pointers live here;
 * every number is read from the Goals and Bets planes.
 */
export interface OverviewArea { id: string; name: string; goalId: string | null }
export interface OverviewConfig { mainGoalId: string | null; areas: OverviewArea[] }

export const MAX_OVERVIEW_AREAS = 8;
export const MAX_AREA_NAME = 40;

export const DEFAULT_OVERVIEW: OverviewConfig = {
  mainGoalId: null,
  areas: [
    { id: 'retention', name: 'Customers stay', goalId: null },
    { id: 'activation', name: 'Customers succeed early', goalId: null },
    { id: 'trust', name: 'Trust', goalId: null },
    { id: 'acquisition', name: 'New customers', goalId: null },
    { id: 'money', name: 'Money', goalId: null },
  ],
};

/** Validate a config from outside. Throws a sentence a person can act on. */
export function parseOverview(input: unknown, goalExists: (id: string) => boolean): OverviewConfig {
  const b = (input && typeof input === 'object' ? input : {}) as { mainGoalId?: unknown; areas?: unknown };
  const goal = (v: unknown): string | null => {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v !== 'string' || !goalExists(v)) throw new Error('that goal no longer exists');
    return v;
  };
  if (!Array.isArray(b.areas)) throw new Error('areas must be a list');
  if (b.areas.length > MAX_OVERVIEW_AREAS) throw new Error(`at most ${MAX_OVERVIEW_AREAS} areas`);
  const ids = new Set<string>();
  const areas = b.areas.map((raw) => {
    const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const name = String(a.name ?? '').trim();
    if (!name) throw new Error('every area needs a name');
    if (name.length > MAX_AREA_NAME) throw new Error(`an area name can be at most ${MAX_AREA_NAME} characters`);
    const id = String(a.id ?? '');
    if (!/^[\w-]{1,40}$/.test(id) || ids.has(id)) throw new Error('every area needs its own id');
    ids.add(id);
    return { id, name, goalId: goal(a.goalId) };
  });
  return { mainGoalId: goal(b.mainGoalId), areas };
}
