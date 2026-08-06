import type { SubstreamBudget } from '../types.js';
import { InlineNotice, UtilizationBar } from './primitives.js';
import '../styles/substreams.css';

export type RoomTurnBudgetProps = {
  budgets: SubstreamBudget[];
  cycle: number | undefined;
};

/** Turn budget for the current cycle: consumed/total bar + stale-retry
 * usage (at most one stale retry per delegate per cycle). */
export function RoomTurnBudget({ budgets, cycle }: RoomTurnBudgetProps) {
  const current = cycle === undefined
    ? budgets[budgets.length - 1]
    : budgets.find((budget) => budget.cycle === cycle);
  if (!current) {
    return <InlineNotice title="No turn budget yet">The cycle budget is recorded when the room's first turn settles.</InlineNotice>;
  }
  const pct = current.turnBudget > 0 ? (current.turnsConsumed / current.turnBudget) * 100 : 0;
  const level = current.turnsConsumed >= current.turnBudget ? 'warning' : '';
  return (
    <div className="substream-budget">
      <UtilizationBar
        pct={pct}
        level={level}
        ceilingLabel={`${current.turnsConsumed} / ${current.turnBudget} turns used`}
        max={100}
      />
      <span className="substream-budget__stale">
        Stale retries: {current.staleRetriesUsed} / 1 per cycle
      </span>
    </div>
  );
}
