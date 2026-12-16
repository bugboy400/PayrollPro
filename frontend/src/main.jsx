import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import { AuthProvider } from './contexts/AuthContext';
import App from './App';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AuthProvider>
        <App />
        <Toaster
          position="bottom-center"
          gutter={8}
          containerStyle={{ bottom: 24 }}
          toastOptions={{
            duration: 3200,
            className: 'payrollpro-toast',
            style: {
              maxWidth: 'min(92vw, 460px)',
              borderRadius: '12px',
              padding: '12px 16px',
              fontSize: '13px',
              fontWeight: 500,
              border: '1px solid rgba(148, 163, 184, 0.24)',
              background: '#ffffff',
              color: '#0f172a',
              boxShadow: '0 12px 32px rgba(15, 23, 42, 0.14)',
            },
            success: { duration: 3000 },
            error: { duration: 6500 },
            loading: { duration: Infinity },
          }}
        />
      </AuthProvider>
    </BrowserRouter>
  </React.StrictMode>
);
