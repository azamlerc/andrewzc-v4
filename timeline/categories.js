export const TOP_LEVEL_CATEGORIES = ['home', 'trips', 'work'];

// Purpose describes the whole episode, not each personal side visit.
export function topLevelCategory(span) {
  if (span.activity === 'home' || (!span.activity && span.kind === 'stay')) return 'home';
  if (['work','business','mixed'].includes(span.purpose)) return 'work';
  return 'trips';
}
