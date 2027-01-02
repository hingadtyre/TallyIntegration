import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App.js';
import './styles.css';
import './screens/documents.css';
import './screens/document-preview.css';
import './screens/quotations.css';
import './screens/odoo.css';
import './screens/returns.css';
import './screens/return-details.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
