import React from 'react';
import { createRoot } from 'react-dom/client';
import { getPerformanceTimings, observeRendererTasks } from '../renderer/performance';
import { App } from './app';
import { registerServiceWorker } from './lib/notifications';

observeRendererTasks();
Object.defineProperty(window, '__whimPerformance', { value: getPerformanceTimings });
registerServiceWorker();

createRoot(document.getElementById('root')!).render(<App />);
