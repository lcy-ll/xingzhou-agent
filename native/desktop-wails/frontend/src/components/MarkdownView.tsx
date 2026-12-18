/** Markdown 渲染器：支持 GFM 表格、语法高亮代码块与一键复制，安全过滤外部链接。 */

import { useEffect, useMemo, useRef } from 'react';
import { Marked } from 'marked';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

import { openExternalUrl } from '../bridge';

// 仅注册高频开发语言，控制前端打包体积。
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('zsh', bash);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('go', go);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('md', markdown);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('tsx', typescript);
hljs.registerLanguage('jsx', javascript);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('svg', xml);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('yml', yaml);

// 转义原始文本中的 HTML 特殊字符，防止 XSS 注入
function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// 仅放行 http/https 外链，拦截 javascript: 等危险协议
function isSafeHref(href: string): boolean {
  try {
    const parsed = new URL(href);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    code({ text, lang }: { text: string; lang?: string }) {
      const language = (lang || '').trim().toLowerCase().split(/\s+/)[0];
      let highlighted = escapeHtml(text);
      if (language && hljs.getLanguage(language)) {
        try {
          highlighted = hljs.highlight(text, { language, ignoreIllegals: true }).value;
        } catch {
          highlighted = escapeHtml(text);
        }
      }
      const encoded = encodeURIComponent(text);
      return `<div class="code-card">
        <div class="code-card-head">
          <span class="code-lang">${escapeHtml(language || 'code')}</span>
          <button type="button" class="code-copy-btn" data-copy-code="${encoded}">复制</button>
        </div>
        <pre><code class="hljs">${highlighted}</code></pre>
      </div>`;
    },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      if (!href || !isSafeHref(href)) {
        return `<span>${inner}</span>`;
      }
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(href)}" data-external-link="${escapeHtml(href)}"${titleAttr}>${inner}</a>`;
    },
    image({ href, title, text }: { href: string; title?: string | null; text: string }) {
      if (!href || !isSafeHref(href)) {
        return `<span>${escapeHtml(text || '')}</span>`;
      }
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text || '')}"${titleAttr} loading="lazy" referrerpolicy="no-referrer">`;
    },
    html({ text }: { text: string }) {
      return escapeHtml(text);
    },
  },
});

/** Markdown 视图属性。 */
interface MarkdownViewProps {
  text: string;
}

/** 将 Markdown 文本渲染为带语法高亮与外链拦截的安全 HTML 视图。 */
export function MarkdownView({ text }: MarkdownViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const copiedTimersRef = useRef<Set<number>>(new Set());

  const html = useMemo(() => {
    if (!text) return '';
    return markedInstance.parse(text) as string;
  }, [text]);

  useEffect(() => {
    const timers = copiedTimersRef.current;
    return () => {
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
    };
  }, []);

  // 通过事件委托处理代码块复制按钮与安全外部链接点击
  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const copyBtn = target.closest<HTMLButtonElement>('[data-copy-code]');
    if (copyBtn) {
      e.preventDefault();
      const raw = decodeURIComponent(copyBtn.dataset.copyCode || '');
      void navigator.clipboard.writeText(raw).then(() => {
        copyBtn.textContent = '已复制';
        copyBtn.classList.add('copied');
        const id = window.setTimeout(() => {
          copyBtn.textContent = '复制';
          copyBtn.classList.remove('copied');
          copiedTimersRef.current.delete(id);
        }, 1400);
        copiedTimersRef.current.add(id);
      });
      return;
    }

    const link = target.closest<HTMLAnchorElement>('[data-external-link]');
    if (link) {
      e.preventDefault();
      const href = link.dataset.externalLink;
      if (href) void openExternalUrl(href);
    }
  };

  return (
    <div
      ref={hostRef}
      className="markdown-body"
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
