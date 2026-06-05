/**
 * G+PRO Fitness Platform — Application Entry Point
 * Mounts React root with Tailwind CSS variables and global obsidian theme.
 */
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import './index.css';

const root = document.getElementById('root');

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
