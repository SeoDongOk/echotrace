import type { AgentSpec } from '../agents/types.js';
import type { Dependency } from './state-store.js';

/**
 * Which agents to run again: those that read a stale key (or must rerun for another reason,
 * `alsoRerun`), plus every agent that read their results, transitively.
 */
export function planReplay(
  staleKeys: string[],
  readSets: Map<string, Dependency[]>,
  agents: AgentSpec[],
  alsoRerun: string[] = [],
): Set<string> {
  const stale = new Set(staleKeys);
  const rerun = new Set(alsoRerun);
  for (const [agent, reads] of readSets) {
    if (reads.some((d) => stale.has(d.key))) rerun.add(agent);
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const spec of agents) {
      if (!rerun.has(spec.name) && spec.dependsOn.some((d) => rerun.has(d))) {
        rerun.add(spec.name);
        grew = true;
      }
    }
  }
  return rerun;
}
