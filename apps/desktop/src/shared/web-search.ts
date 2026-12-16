export type WebSource = { title: string; url: string; snippet: string };
export type WebSearchResults = { provider: 'Bing'; query: string; sources: WebSource[] };

export function webUrl(value: string): URL | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url;
  } catch {
    // Ignore malformed links.
  }
}

export function isWebSearchResults(value: unknown): value is WebSearchResults {
  if (!value || typeof value !== 'object' || !('provider' in value) || value.provider !== 'Bing'
      || !('query' in value) || typeof value.query !== 'string' || !('sources' in value) || !Array.isArray(value.sources)) return false;
  return value.sources.every(source => source && typeof source.title === 'string' && typeof source.url === 'string'
    && !!webUrl(source.url) && typeof source.snippet === 'string');
}
