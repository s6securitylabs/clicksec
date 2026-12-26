import api from '@/api';
import { IS_LOCAL_MODE } from '@/config';

export function useCaseCapabilities() {
  const installation = api.useInstallation();
  const mode = IS_LOCAL_MODE ? 'full' : installation.data?.cases;
  const known =
    IS_LOCAL_MODE || (!installation.isLoading && !installation.error);
  return {
    available:
      known &&
      (mode === 'full' ||
        mode === 'hot-evidence' ||
        mode === 'historical-findings'),
    hotEvidence: known && (mode === 'full' || mode === 'hot-evidence'),
    full: known && mode === 'full',
    isLoading: !IS_LOCAL_MODE && installation.isLoading,
    error: installation.error,
    refetch: installation.refetch,
  };
}
