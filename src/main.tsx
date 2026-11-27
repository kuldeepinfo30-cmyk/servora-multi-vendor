import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import './index.css';
import App from './App';
import { Toaster } from '@/components/ui/overlays';
import { bootstrapTheme } from '@/store/theme';
import { useAuth } from '@/store/auth';

// Apply the persisted theme before the first paint to avoid a flash.
bootstrapTheme();

// Restore the session from the HttpOnly refresh cookie (non-blocking; protected
// routes show a spinner until this settles).
void useAuth.getState().hydrate();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
      <Toaster />
    </BrowserRouter>
  </StrictMode>,
);
