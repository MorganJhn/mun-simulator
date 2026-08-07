import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { App } from './App.js';
import { operatorToken } from './lib.js';
import { operatorConsoleMode } from './operator-gate.js';
import { queryClient } from './query.js';
import './styles.css';
import './styles/ui.css';

/** §3.5: the operator console fails closed at bootstrap. A build without
 * VITE_OPERATOR_TOKEN renders a static configuration error and NEVER mounts
 * the app, its queries, or the live stream — there is no spectator mode. */
function OperatorConsoleGate() {
  if (operatorConsoleMode(operatorToken()) === 'unconfigured') {
    return (
      <div className="operator-config-error" role="alert">
        <h1>Operator authentication is not configured</h1>
        <p>
          The web console is an operator-only application. It requires the{' '}
          <code>VITE_OPERATOR_TOKEN</code> build-time variable to match the API operator token;
          without it no run data is requested and the workspace does not mount.
        </p>
      </div>
    );
  }
  return (
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </StrictMode>
  );
}

createRoot(document.getElementById('root')!).render(<OperatorConsoleGate />);
