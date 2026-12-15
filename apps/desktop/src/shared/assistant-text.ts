const metadataStart = '<ds_safety>';
const metadataEnd = '</ds_safety>';
const trailingVerdict = 'Safe';

function keepMarkerPrefix(text: string, marker: string) {
  let length = Math.min(text.length, marker.length - 1);
  while (length > 0 && !text.endsWith(marker.slice(0, length))) length--;
  return text.length - length;
}

/** Some providers append this metadata to content, with tags split across deltas. */
export function createAssistantTextFilter() {
  let state: 'text' | 'metadata' | 'verdict' = 'text';
  let pending = '';
  return {
    push(chunk: string) {
      pending += chunk;
      let visible = '';
      while (pending) {
        if (state === 'verdict') {
          // Only a standalone trailing verdict is metadata. Keep prose such as "Safe handling".
          if (trailingVerdict.startsWith(pending.trim())) break;
          state = 'text';
        }

        const marker = state === 'text' ? metadataStart : metadataEnd;
        const index = pending.indexOf(marker);
        if (index < 0) {
          const boundary = keepMarkerPrefix(pending, marker);
          if (state === 'text') visible += pending.slice(0, boundary);
          pending = pending.slice(boundary);
          break;
        }

        if (state === 'text') {
          visible += pending.slice(0, index);
          state = 'metadata';
        } else {
          state = 'verdict';
        }
        pending = pending.slice(index + marker.length);
      }
      return visible;
    },
    finish() {
      const text = state === 'text' ? pending : '';
      pending = '';
      return text;
    },
  };
}

export function visibleAssistantText(text: string) {
  const filter = createAssistantTextFilter();
  return filter.push(text) + filter.finish();
}
