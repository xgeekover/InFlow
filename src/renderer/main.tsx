import './styles.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import { App } from './app.tsx';
import { listenToHost } from './lib/store.ts';

// The content security policy forbids code generation, so tell zod not to try.
z.config({ jitless: true });

const client = new QueryClient({
  // Everything is on this PC: there is no network to wait for and nothing changes behind our back.
  defaultOptions: {
    queries: { networkMode: 'always', staleTime: 0, retry: 1, refetchOnWindowFocus: false },
    mutations: { networkMode: 'always' },
  },
});
listenToHost((what) => void client.invalidateQueries({ queryKey: [what === 'run' ? 'runs' : 'simulators'] }));

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
