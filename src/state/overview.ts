/**
 * The Overview page's one setting: which goal is the company's main one. Everything else on the page follows the
 * goal tree under it, so there is no second list to keep in step with the goals. (Until v0.529.0 the page also kept
 * "areas", each pointing at a goal; they repeated the goals under the main one and could miss one.)
 */
import type { Goal } from '../types';

export interface OverviewConfig { mainGoalId: string | null }

/** Validate a config from outside. Throws a sentence a person can act on. */
export function parseOverview(input: unknown, goalExists: (id: string) => boolean): OverviewConfig {
  const id = (input && typeof input === 'object' ? input as { mainGoalId?: unknown } : {}).mainGoalId;
  if (id === null || id === undefined || id === '') return { mainGoalId: null };
  if (typeof id !== 'string' || !goalExists(id)) throw new Error('that goal no longer exists');
  return { mainGoalId: id };
}

export interface PromptGoal { goal: Goal; role?: string }

/**
 * The goals an agent is told about, in the order that matters: the main goal, the ones directly under it, then the
 * rest as given (most recently edited first). Without this the capped list was recency alone, so editing a dozen
 * small goals pushed the main one out of every prompt.
 */
export function goalsForPrompt(active: Goal[], cfg: OverviewConfig, cap: number): PromptGoal[] {
  const out = new Map<string, PromptGoal>();
  const add = (goal: Goal | undefined, role?: string): void => { if (goal && !out.has(goal.id)) out.set(goal.id, { goal, role }); };
  const main = cfg.mainGoalId ? active.find((g) => g.id === cfg.mainGoalId) : undefined;
  add(main, 'MAIN GOAL');
  if (main) for (const g of active) if (g.parentId === main.id) add(g, 'behind the main goal');
  for (const g of active) add(g);
  return [...out.values()].slice(0, cap);
}
