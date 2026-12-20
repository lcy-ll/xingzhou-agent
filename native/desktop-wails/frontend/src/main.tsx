/** 前端应用挂载入口：在根容器渲染主应用 App（工作台内嵌终端按需懒加载）。 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/app.css';
import './styles/redesign.css';
import './styles/phase1.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
