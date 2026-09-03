import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { KeyRound, Landmark, RefreshCw, Server, ShieldX } from 'lucide-react';
import { App } from './App.js';
import { operatorToken } from './lib.js';
import { operatorConsoleMode } from './operator-gate.js';
import { queryClient } from './query.js';
import { ToastProvider } from './components/ui/toast.js';
import './styles.css';
import './styles/ui.css';
import './styles/mobile.css';

/** §3.5: the operator console fails closed at bootstrap. A build without
 * VITE_OPERATOR_TOKEN renders a static configuration error and NEVER mounts
 * the app, its queries, or the live stream — there is no spectator mode. */
function OperatorConsoleGate() {
  if (operatorConsoleMode(operatorToken()) === 'unconfigured') {
    return (
      <div className="operator-gate" role="alert">
        <aside className="operator-gate__rail" aria-label="MUN Operator Console">
          <span className="operator-gate__brand"><Landmark size={19} /><b>MUN</b></span>
          <span className="operator-gate__rail-label">Operator access</span>
        </aside>
        <main className="operator-gate__main">
          <section className="operator-config-error" aria-labelledby="operator-gate-title">
            <header className="operator-config-error__header">
              <span className="operator-config-error__icon" aria-hidden="true"><ShieldX size={21} /></span>
              <div>
                <span className="operator-config-error__eyebrow">Startup check</span>
                <h1 id="operator-gate-title">Operator access required</h1>
              </div>
            </header>
            <div className="operator-config-error__status">
              <span aria-hidden="true" />
              Operator token is not configured
            </div>
            <p className="operator-config-error__summary">
              The console stopped before it requested run data. Set the web token to the same value as the API operator token.
            </p>
            <ol className="operator-config-error__steps">
              <li><span>01</span><KeyRound size={15} /><div><strong>Set the web token</strong><code>VITE_OPERATOR_TOKEN</code></div></li>
              <li><span>02</span><Server size={15} /><div><strong>Match the API token</strong><small>Both processes must use the same value.</small></div></li>
              <li><span>03</span><RefreshCw size={15} /><div><strong>Restart the web app</strong><small>Vite reads this value when the process starts.</small></div></li>
            </ol>
            <footer className="operator-config-error__footer">
              <span>No simulation data was requested.</span>
              <span className="mono">Gate: fail closed</span>
            </footer>
          </section>
        </main>
      </div>
    );
  }
  return (
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <App />
        </ToastProvider>
      </QueryClientProvider>
    </StrictMode>
  );
}

createRoot(document.getElementById('root')!).render(<OperatorConsoleGate />);
