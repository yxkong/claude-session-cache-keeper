// Shared renderer validation comes from the Claude executor's policy owner.
export { defaults, limits, validatePolicy, validateModelRules } from '../../plugin/hooks/policy.ts';
export const validModelID = id => typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(id);
