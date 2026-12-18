/** 前端应用挂载入口：在根容器渲染主应用 App 与内置终端停靠栏 TerminalDock。 */

import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/app.css';

// 终端面板依赖体积较大的 xterm，按需懒加载以减少首屏体积。
const TerminalDock = lazy(() =>
  import('./features/terminal/TerminalDock').then((m) => ({ default: m.TerminalDock })),
);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <Suspense fallback={null}>
      <TerminalDock />
    </Suspense>
  </StrictMode>,
);
