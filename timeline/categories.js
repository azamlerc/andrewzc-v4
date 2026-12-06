export const TOP_LEVEL_CATEGORIES = ['home', 'trips', 'business', 'flights'];

// Purpose describes the whole episode, not each personal side visit.
export function topLevelCategory(span) {
  if (span.activity === 'home' || (!span.activity && span.kind === 'stay')) return 'home';
  if ((span.kind === 'transit' || span.activity === 'travel')
    && span.modes?.some(mode => ['flight','plane','air'].includes(mode))) return 'flights';
  if (['business','mixed'].includes(span.purpose)) return 'business';
  return 'trips';
}
