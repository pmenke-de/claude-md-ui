import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
  actions: ToastAction[];
}

interface ToastApi {
  /** Shows a toast; with actions it stays longer and gets a close button. */
  show: (text: string, kind?: Toast['kind'], action?: ToastAction | ToastAction[]) => void;
}

const ToastContext = createContext<ToastApi | null>(null);
let nextId = 1;

export function useToast(): ToastApi {
  const value = useContext(ToastContext);
  if (!value) throw new Error('useToast outside ToastProvider');
  return value;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dismiss = useCallback((id: number) => setToasts((list) => list.filter((toast) => toast.id !== id)), []);
  const show = useCallback(
    (text: string, kind: Toast['kind'] = 'info', action?: ToastAction | ToastAction[]) => {
      const id = nextId++;
      const actions = action === undefined ? [] : Array.isArray(action) ? action : [action];
      setToasts((list) => [...list.slice(-2), { id, text, kind, actions }]);
      window.setTimeout(() => dismiss(id), actions.length ? 12000 : kind === 'error' ? 7000 : 4500);
    },
    [dismiss],
  );
  const value = useMemo(() => ({ show }), [show]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast toast-${toast.kind}${toast.actions.length ? ' toast-with-action' : ''}${toast.actions.length > 1 ? ' toast-with-list' : ''}`} data-testid="toast">
            <span className="toast-text">{toast.text}</span>
            {toast.actions.length > 0 && (
              <>
                <span className="toast-actions">
                  {toast.actions.map((action, index) => (
                    <button
                      key={index}
                      type="button"
                      className="toast-action"
                      onClick={() => {
                        dismiss(toast.id);
                        action.onClick();
                      }}
                    >
                      {action.label}
                    </button>
                  ))}
                </span>
                <button type="button" className="toast-close" aria-label="Schließen" onClick={() => dismiss(toast.id)}>
                  ×
                </button>
              </>
            )}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
