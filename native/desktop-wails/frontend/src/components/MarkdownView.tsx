/** Markdown 渲染器：支持 GFM 表格、语法高亮代码块与一键复制，安全过滤外部链接。 */

import { useEffect, useMemo, useRef } from 'react';
import { Marked, type Token, type TokenizerAndRendererExtension } from 'marked';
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

const CJK_PUNCTUATION = /[\p{P}\p{S}]/u;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const WHITESPACE = /\s/;

// 兜底处理 **加粗** 闭合定界符前是标点（如全角右括号）、后面紧跟汉字/字母时，
// CommonMark 严格 flanking 规则拒绝闭合导致星号原样显示的问题；仅在内置规则会失败时接管。
const cjkPunctuationStrong: TokenizerAndRendererExtension = {
  name: 'cjkPunctuationStrong',
  level: 'inline',
  start(src: string) {
    return src.indexOf('**');
  },
  tokenizer(src: string) {
    if (!src.startsWith('**') || src.startsWith('***')) return;
    const first = src[2];
    if (!first || WHITESPACE.test(first) || CJK_PUNCTUATION.test(first)) return;
    let cursor = 2;
    while (cursor < src.length - 1) {
      const close = src.indexOf('**', cursor);
      if (close < 0) return;
      let slashes = 0;
      for (let i = close - 1; i >= 0 && src[i] === '\\'; i -= 1) slashes += 1;
      if (slashes % 2 === 1) {
        cursor = close + 2;
        continue;
      }
      const before = src[close - 1];
      const after = src[close + 2];
      const closesNormally =
        Boolean(before) &&
        !WHITESPACE.test(before) &&
        (!CJK_PUNCTUATION.test(before) || !after || WHITESPACE.test(after) || CJK_PUNCTUATION.test(after));
      if (closesNormally) {
        // 标准规则能正常闭合时交还内置解析器，不改变正常 Markdown 行为。
        return;
      }
      if (before && CJK_PUNCTUATION.test(before) && after && WORD_CHAR.test(after) && close > 2) {
        const inner = src.slice(2, close);
        if (!inner.trim()) return;
        return {
          type: 'strong',
          raw: src.slice(0, close + 2),
          text: inner,
          tokens: this.lexer.inlineTokens(inner),
        } as Token;
      }
      cursor = close + 2;
    }
  },
};

// buildMarked 构造 Marked 实例；流式输出时关闭语法高亮，避免每个增量片段都对整段代码做高亮计算。
function buildMarked(highlightCode: boolean): Marked {
  const instance = new Marked({
    gfm: true,
    breaks: true,
    renderer: {
      code({ text, lang }: { text: string; lang?: string }) {
        const language = (lang || '').trim().toLowerCase().split(/\s+/)[0];
        let highlighted = escapeHtml(text);
        if (highlightCode && language && hljs.getLanguage(language)) {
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
  instance.use({ extensions: [cjkPunctuationStrong] });
  return instance;
}

const markedInstance = buildMarked(true);
const markedStreamingInstance = buildMarked(false);

/** Markdown 视图属性。 */
interface MarkdownViewProps {
  text: string;
  /** 流式输出中：跳过代码语法高亮以降低整段重解析成本。 */
  streaming?: boolean;
}

/** 将 Markdown 文本渲染为带语法高亮与外链拦截的安全 HTML 视图。 */
export function MarkdownView({ text, streaming = false }: MarkdownViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const copiedTimersRef = useRef<Set<number>>(new Set());

  const html = useMemo(() => {
    if (!text) return '';
    const instance = streaming ? markedStreamingInstance : markedInstance;
    return instance.parse(text) as string;
  }, [text, streaming]);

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
