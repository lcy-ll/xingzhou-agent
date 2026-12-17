/** 前端应用挂载入口：在根容器渲染主应用 App 与内置终端停靠栏 TerminalDock。 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { TerminalDock } from './features/terminal';
import './styles/app.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <TerminalDock />
  </StrictMode>,
);
