import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react';

export type ToastTone = 'success' | 'error' | 'info';
export type ToastItem = { id: number; tone: ToastTone; title: string; description?: string | undefined };

type ToastContextValue = {
  toast: (tone: ToastTone, title: string, description?: string) => void;
};

const ToastContext = createContext<ToastContextValue | undefined>(undefined);

export function useToast(): ToastContextValue {
  const value = useContext(ToastContext);
  if (!value) throw new Error('useToast must be used within ToastProvider');
  return value;
}

let nextToastId = 1;

/** Toast provider: viewport at the bottom of the app; auto-dismiss after 5 s. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timers = useRef(new Map<number, number>());

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((item) => item.id !== id));
    const timer = timers.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    timers.current.delete(id);
  }, []);

  const toast = useCallback((tone: ToastTone, title: string, description?: string) => {
    const id = nextToastId++;
    setToasts((current) => [...current.slice(-3), { id, tone, title, description }]);
    timers.current.set(id, window.setTimeout(() => dismiss(id), 5000));
  }, [dismiss]);

  const value = useRef<ToastContextValue>({ toast }).current;
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="ui-toast-viewport" aria-live="polite" aria-label="Notifications">
        {toasts.map((item) => {
          const Icon = item.tone === 'success' ? CheckCircle2 : item.tone === 'error' ? AlertCircle : Info;
          return (
            <div key={item.id} className={`ui-toast ui-toast--${item.tone}`} role="status">
              <Icon size={16} className="ui-toast__icon" aria-hidden="true" />
              <div className="ui-toast__body">
                <div className="ui-toast__title">{item.title}</div>
                {item.description ? <div className="ui-toast__description">{item.description}</div> : null}
              </div>
              <button type="button" className="ui-toast__close" onClick={() => dismiss(item.id)} aria-label="Dismiss notification"><X size={14} /></button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}
