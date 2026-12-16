import { createContext, useContext } from 'react';

export type ToastKind = 'info' | 'success' | 'error';

export interface AppContextValue {
  refreshKey: number;
  bump: () => void;
  toast: (message: string, kind?: ToastKind) => void;
  syncNow: () => Promise<void>;
  syncing: boolean;
  theme: 'light' | 'dark';
  toggleTheme: () => void;
}

export const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('App context missing');
  return ctx;
}

