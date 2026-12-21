export type ParaModalState =
  | { action: 'idle' }
  | { action: 'render' }
  | { action: 'pending' }
  | { action: 'error'; message: string };

export function resolveParaModalState({
  paraModalOpen,
  isReady,
  error,
}: {
  paraModalOpen: boolean;
  isReady: boolean;
  error: Error | null;
}): ParaModalState {
  if (isReady) return { action: 'render' };
  if (!paraModalOpen) return { action: 'idle' };
  if (error) return { action: 'error', message: error.message || 'initialization failed' };
  return { action: 'pending' };
}
