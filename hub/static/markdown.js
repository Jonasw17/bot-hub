// Discord-flavoured markdown -> safe HTML.
// Everything is HTML-escaped first; only the tags generated here can appear in the output.
(function () {
  'use strict';

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // <t:1700000000:R> style timestamps (already escaped, so the brackets are &lt; &gt;)
  function formatTimestamp(seconds, style) {
    const date = new Date(Number(seconds) * 1000);
    if (isNaN(date.getTime())) return null;
    if (style === 'R') {
      const diff = (date.getTime() - Date.now()) / 1000;
      const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400],
                     ['hour', 3600], ['minute', 60], ['second', 1]];
      const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
      for (const [unit, size] of units) {
        if (Math.abs(diff) >= size || unit === 'second') return rtf.format(Math.round(diff / size), unit);
      }
    }
    const options = {
      t: { timeStyle: 'short' }, T: { timeStyle: 'medium' },
      d: { dateStyle: 'short' }, D: { dateStyle: 'long' },
      f: { dateStyle: 'long', timeStyle: 'short' }, F: { dateStyle: 'full', timeStyle: 'short' },
    }[style] || { dateStyle: 'long', timeStyle: 'short' };
    return new Intl.DateTimeFormat(undefined, options).format(date);
  }

  function safeUrl(escapedUrl) {
    // escapedUrl is HTML-escaped already, so it can't break out of the attribute.
    return /^https?:\/\//i.test(escapedUrl) ? escapedUrl : null;
  }

  function inline(text) {
    return text
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (match, label, url) => {
        const href = safeUrl(url);
        return href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>` : match;
      })
      .replace(/&lt;t:(-?\d+)(?::([tTdDfFR]))?&gt;/g, (match, seconds, style) => {
        const formatted = formatTimestamp(seconds, style || 'f');
        return formatted ? `<time class="md-time">${escapeHtml(formatted)}</time>` : match;
      })
      .replace(/&lt;a?:(\w+):\d+&gt;/g, ':$1:')                     // custom emoji -> :name:
      .replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*([^\n]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_\n]+?)__/g, '<u>$1</u>')
      .replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_([^_\n]+?)_(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~([^\n]+?)~~/g, '<s>$1</s>')
      .replace(/\|\|([^\n]+?)\|\|/g, '<span class="md-spoiler" tabindex="0">$1</span>');
  }

  function renderMarkdown(source) {
    if (source === undefined || source === null || source === '') return '';
    const stash = [];
    const keep = (html) => `\u0000${stash.push(html) - 1}\u0000`;

    let text = escapeHtml(source)
      .replace(/```(?:[\w+-]*\n)?([\s\S]*?)```/g, (m, code) => keep(`<pre class="md-pre"><code>${code.replace(/\n$/, '')}</code></pre>`))
      .replace(/`([^`\n]+)`/g, (m, code) => keep(`<code class="md-code">${code}</code>`));

    const out = [];
    let quote = [];
    let list = [];
    const flushQuote = () => { if (quote.length) { out.push(`<blockquote class="md-quote">${quote.join('<br>')}</blockquote>`); quote = []; } };
    const flushList = () => { if (list.length) { out.push(`<ul class="md-list">${list.map((li) => `<li>${li}</li>`).join('')}</ul>`); list = []; } };

    for (const line of text.split('\n')) {
      let match;
      if ((match = line.match(/^&gt; (.*)$/))) { flushList(); quote.push(inline(match[1])); continue; }
      flushQuote();
      if ((match = line.match(/^\s*[-*] (.*)$/))) { list.push(inline(match[1])); continue; }
      flushList();
      if ((match = line.match(/^(#{1,3}) (.+)$/))) {
        out.push(`<div class="md-h${match[1].length}">${inline(match[2])}</div>`);
      } else if ((match = line.match(/^-# (.+)$/))) {
        out.push(`<div class="md-sub">${inline(match[1])}</div>`);
      } else {
        out.push(inline(line) + '\n');
      }
    }
    flushQuote();
    flushList();

    return out.join('')
      .replace(/\n$/, '')
      .replace(/\n/g, '<br>')
      .replace(/\u0000(\d+)\u0000/g, (m, i) => stash[Number(i)]);
  }

  window.renderMarkdown = renderMarkdown;
  window.escapeHtml = escapeHtml;
})();
