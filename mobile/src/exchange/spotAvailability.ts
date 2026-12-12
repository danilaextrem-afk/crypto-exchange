import type { ExchangeAvailability } from '../api/client';

type SpotAccess = 'closed' | 'maintenance' | 'trading';

export function getSpotAccess(capability: ExchangeAvailability['spot']): SpotAccess {
  if (capability?.state === 'AVAILABLE') return 'trading';
  if (capability?.state === 'CLOSED' && capability.reason === 'MAINTENANCE') return 'maintenance';
  return 'closed';
}
