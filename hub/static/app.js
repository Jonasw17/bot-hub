// Bot Hub chat client.
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const els = {
    app: $('app'), sidebar: $('sidebar'), scrim: $('scrim'), botList: $('bot-list'),
    conn: $('conn-status'), menu: $('menu-button'), headAvatar: $('head-avatar'),
    title: $('chat-title'), subtitle: $('chat-subtitle'), commandsButton: $('commands-button'),
    commandsPanel: $('commands-panel'), clear: $('clear-button'), messages: $('messages'),
    empty: $('empty'), composer: $('composer'), input: $('input'), send: $('send'),
    suggestions: $('suggestions'),
  };

  const HISTORY_LIMIT = 150;
  const state = {
    ws: null, bots: [], current: null, nextId: 1,
    pending: new Map(),          // request id -> {bot, el}
    suggestFor: 0, suggestItems: [], suggestIndex: -1, suggestTimer: null,
    retry: 0, inputHistory: [], historyPos: -1,
  };

  // ---------------- storage (per-browser convenience only) ----------------
  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
    },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode */ } },
    remove(key) { try { localStorage.removeItem(key); } catch (e) { /* ignore */ } },
  };
  const historyKey = (botId) => `hub.history.${botId}`;

  // ---------------- helpers ----------------
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }
  function md(tag, className, source) {
    const node = el(tag, className);
    node.innerHTML = window.renderMarkdown(source);   // renderMarkdown escapes everything
    return node;
  }
  const hex = (color) => '#' + Number(color).toString(16).padStart(6, '0');
  const isHttpUrl = (url) => typeof url === 'string' && /^https?:\/\//i.test(url);
  const botById = (id) => state.bots.find((b) => b.id === id);
  const timeLabel = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  function avatarFor(bot, size) {
    const node = el('div', 'avatar' + (size ? ' avatar-' + size : ''));
    if (!bot) return node;
    if (bot.color !== null && bot.color !== undefined) node.style.background = hex(bot.color);
    if (isHttpUrl(bot.avatar)) {
      const img = el('img');
      img.src = bot.avatar; img.alt = ''; img.referrerPolicy = 'no-referrer';
      img.onerror = () => { img.remove(); node.textContent = initial(bot.name); };
      node.appendChild(img);
    } else {
      node.textContent = initial(bot.name);
    }
    return node;
  }
  const initial = (name) => (name || '?').trim().charAt(0).toUpperCase();

  // ---------------- WebSocket ----------------
  function connect() {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/ws`);
    state.ws = ws;
    setConn('Connecting…', 'pending');

    ws.onopen = () => { state.retry = 0; setConn('Connected', 'ok'); };
    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch (e) { return; }
      if (msg.type === 'bots') onBots(msg.bots || []);
      else if (msg.type === 'reply' || msg.type === 'error') onReply(msg);
      else if (msg.type === 'suggestions') onSuggestions(msg);
    };
    ws.onclose = (event) => {
      for (const [id, req] of state.pending) finishPending(id, req, { type: 'error', error: 'Connection to the hub was lost' });
      if (event.code === 1008 || event.code === 4401) { location.href = '/login'; return; }
      const delay = Math.min(30000, 1000 * 2 ** state.retry++);
      setConn(`Reconnecting in ${Math.round(delay / 1000)}s…`, 'bad');
      // A failed handshake (expired login) shows up as a quick close; check the session.
      fetch('/', { method: 'HEAD', redirect: 'manual', cache: 'no-store' })
        .then((r) => { if (r.type === 'opaqueredirect' || r.status === 302) location.href = '/login'; })
        .catch(() => {});
      setTimeout(connect, delay);
    };
  }
  function setConn(text, kind) { els.conn.textContent = text; els.conn.dataset.state = kind; }
  function send(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) { state.ws.send(JSON.stringify(payload)); return true; }
    return false;
  }

  // ---------------- bots ----------------
  function onBots(bots) {
    state.bots = bots;
    renderBotList();
    const wanted = state.current || store.get('hub.current', null);
    const pick = botById(wanted) || bots.find((b) => b.online) || bots[0];
    if (pick && pick.id !== state.current) selectBot(pick.id);
    else if (pick) renderHeader();
  }

  function renderBotList() {
    els.botList.replaceChildren();
    if (!state.bots.length) {
      els.botList.appendChild(el('p', 'muted pad', 'No bots configured yet. Add one to BOT_TOKENS.'));
      return;
    }
    for (const bot of state.bots) {
      const item = el('button', 'bot-item' + (bot.id === state.current ? ' active' : '') + (bot.online ? '' : ' offline'));
      item.type = 'button';
      item.setAttribute('aria-current', bot.id === state.current ? 'true' : 'false');
      const avatar = avatarFor(bot);
      avatar.appendChild(el('span', 'status-dot ' + (bot.online ? 'online' : 'offline')));
      const text = el('div', 'bot-item-text');
      text.appendChild(el('div', 'bot-name', bot.name));
      text.appendChild(el('div', 'bot-desc', bot.online ? (bot.description || 'Online') : 'Offline'));
      item.append(avatar, text);
      item.onclick = () => { selectBot(bot.id); closeSidebar(); };
      els.botList.appendChild(item);
    }
  }

  function selectBot(botId) {
    state.current = botId;
    store.set('hub.current', botId);
    hideSuggestions();
    renderBotList();
    renderHeader();
    renderCommands();
    renderHistory();
    els.input.focus({ preventScroll: true });
  }

  function renderHeader() {
    const bot = botById(state.current);
    els.headAvatar.replaceWith(els.headAvatar = avatarFor(bot));
    els.headAvatar.id = 'head-avatar';
    els.title.textContent = bot ? bot.name : 'No bot selected';
    els.subtitle.textContent = bot ? (bot.online ? (bot.description || 'Online') : 'Offline, messages will fail until it reconnects') : '';
    els.subtitle.dataset.state = bot && bot.online ? 'ok' : 'bad';
    const usable = !!bot;
    els.input.disabled = !usable;
    els.send.disabled = !usable;
    els.input.placeholder = bot ? (bot.placeholder || `Message ${bot.name}` + (bot.prefix ? `, e.g. ${bot.prefix}help` : '')) : 'Message';
    els.commandsButton.hidden = !(bot && bot.commands.length);
    document.title = bot ? `${bot.name} · ${document.querySelector('.hub-title').textContent}` : document.querySelector('.hub-title').textContent;
  }

  function renderCommands() {
    const bot = botById(state.current);
    els.commandsPanel.replaceChildren();
    if (!bot || !bot.commands.length) { toggleCommands(false); return; }
    const groups = new Map();
    for (const command of bot.commands) {
      const group = command.group || 'Commands';
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(command);
    }
    for (const [group, commands] of groups) {
      const section = el('div', 'command-group');
      section.appendChild(el('div', 'command-group-title', group));
      const chips = el('div', 'chips');
      for (const command of commands) {
        const chip = el('button', 'chip');
        chip.type = 'button';
        chip.appendChild(el('span', 'chip-name', (bot.prefix || '') + command.name));
        if (command.usage) chip.appendChild(el('span', 'chip-usage', command.usage));
        chip.title = command.description || '';
        chip.onclick = () => {
          const needsArgs = !!command.usage;
          const text = (bot.prefix || '') + command.name + (needsArgs ? ' ' : '');
          if (needsArgs) { setInput(text); } else { sendMessage(text); }
          if (window.matchMedia('(max-width: 720px)').matches) toggleCommands(false);
        };
        chips.appendChild(chip);
      }
      section.appendChild(chips);
      els.commandsPanel.appendChild(section);
    }
  }

  function toggleCommands(force) {
    const open = force === undefined ? els.commandsPanel.hidden : force;
    els.commandsPanel.hidden = !open;
    els.commandsButton.setAttribute('aria-expanded', String(open));
  }

  // ---------------- messages ----------------
  function renderHistory() {
    els.messages.replaceChildren();
    const history = state.current ? store.get(historyKey(state.current), []) : [];
    if (!history.length) {
      const empty = el('div', 'empty');
      const bot = botById(state.current);
      empty.appendChild(el('p', null, bot ? `Say something to ${bot.name}.` : 'Pick a bot on the left.'));
      if (bot && bot.prefix) empty.appendChild(md('p', 'muted', `Try \`${bot.prefix}help\` or open **⌘ Commands**.`));
      els.messages.appendChild(empty);
    }
    for (const entry of history) els.messages.appendChild(renderEntry(entry));
    for (const [, req] of state.pending) if (req.bot === state.current) els.messages.appendChild(req.el);
    scrollToBottom(true);
  }

  function saveEntry(botId, entry) {
    const history = store.get(historyKey(botId), []);
    history.push(entry);
    store.set(historyKey(botId), history.slice(-HISTORY_LIMIT));
  }

  function renderEntry(entry) {
    const bot = botById(entry.bot) || { name: entry.bot, id: entry.bot };
    const fromUser = entry.from === 'user';
    const row = el('article', 'msg' + (fromUser ? ' msg-user' : '') + (entry.error ? ' msg-error' : ''));
    const avatar = fromUser ? el('div', 'avatar avatar-user', 'You') : avatarFor(bot);
    const body = el('div', 'msg-body');
    const meta = el('div', 'msg-meta');
    meta.appendChild(el('span', 'msg-author', fromUser ? 'You' : bot.name));
    meta.appendChild(el('span', 'msg-time', timeLabel(entry.time)));
    body.appendChild(meta);

    if (fromUser) {
      body.appendChild(el('div', 'msg-text', entry.text));
    } else if (entry.error) {
      body.appendChild(el('div', 'msg-text', '⚠ ' + entry.error));
    } else {
      const replies = entry.replies || [];
      if (!replies.length) body.appendChild(el('div', 'msg-text muted', '(no response)'));
      for (const reply of replies) body.appendChild(renderReply(reply));
    }
    row.append(avatar, body);
    return row;
  }

  function renderReply(reply) {
    if (!reply || typeof reply !== 'object') return el('div');
    if (reply.type === 'embed' && reply.embed && typeof reply.embed === 'object') return renderEmbed(reply.embed);
    if (reply.type === 'image' && isHttpUrl(reply.url)) {
      const img = el('img', 'msg-image'); img.src = reply.url; img.alt = reply.alt || ''; img.loading = 'lazy';
      return img;
    }
    return md('div', 'msg-text', typeof reply.text === 'string' ? reply.text : '');
  }

  // Renders a Discord embed dict (discord.Embed.to_dict()).
  function renderEmbed(embed) {
    const box = el('div', 'embed');
    if (typeof embed.color === 'number') box.style.borderLeftColor = hex(embed.color);
    const main = el('div', 'embed-main');

    if (embed.author && embed.author.name) {
      const author = el('div', 'embed-author');
      if (isHttpUrl(embed.author.icon_url)) { const i = el('img'); i.src = embed.author.icon_url; i.alt = ''; author.appendChild(i); }
      author.appendChild(el('span', null, embed.author.name));
      main.appendChild(author);
    }
    if (embed.title) {
      const title = md('div', 'embed-title', embed.title);
      if (isHttpUrl(embed.url)) {
        const link = el('a'); link.href = embed.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        link.append(...title.childNodes); title.appendChild(link);
      }
      main.appendChild(title);
    }
    if (embed.description) main.appendChild(md('div', 'embed-desc', embed.description));

    if (Array.isArray(embed.fields) && embed.fields.length) {
      const grid = el('div', 'embed-fields');
      for (const field of embed.fields) {
        const f = el('div', 'embed-field' + (field.inline ? ' inline' : ''));
        if (field.name && field.name !== '​') f.appendChild(md('div', 'embed-field-name', field.name));
        f.appendChild(md('div', 'embed-field-value', field.value || ''));
        grid.appendChild(f);
      }
      main.appendChild(grid);
    }
    if (embed.image && isHttpUrl(embed.image.url)) {
      const img = el('img', 'embed-image'); img.src = embed.image.url; img.alt = ''; img.loading = 'lazy';
      main.appendChild(img);
    }
    if ((embed.footer && embed.footer.text) || embed.timestamp) {
      const footer = el('div', 'embed-footer');
      const parts = [];
      if (embed.footer && embed.footer.text) parts.push(embed.footer.text);
      if (embed.timestamp) { const d = new Date(embed.timestamp); if (!isNaN(d)) parts.push(d.toLocaleString()); }
      footer.textContent = parts.join(' • ');
      main.appendChild(footer);
    }
    box.appendChild(main);
    if (embed.thumbnail && isHttpUrl(embed.thumbnail.url)) {
      const thumb = el('img', 'embed-thumb'); thumb.src = embed.thumbnail.url; thumb.alt = '';
      box.appendChild(thumb);
    }
    return box;
  }

  function sendMessage(text) {
    text = text.trim();
    const bot = botById(state.current);
    if (!text || !bot) return;
    const id = String(state.nextId++);
    const userEntry = { from: 'user', bot: bot.id, text, time: Date.now() };
    saveEntry(bot.id, userEntry);
    const empty = els.messages.querySelector('.empty');
    if (empty) empty.remove();
    els.messages.appendChild(renderEntry(userEntry));

    const typing = el('article', 'msg msg-typing');
    typing.append(avatarFor(bot), el('div', 'msg-body typing', `${bot.name} is thinking`));
    els.messages.appendChild(typing);
    state.pending.set(id, { bot: bot.id, el: typing });
    scrollToBottom(true);

    if (!send({ type: 'message', id, bot: bot.id, text })) {
      finishPending(id, state.pending.get(id), { type: 'error', error: 'Not connected to the hub yet, try again in a moment' });
    }
    state.inputHistory.push(text);
    state.historyPos = -1;
  }

  function onReply(msg) {
    const req = state.pending.get(msg.id);
    if (req) finishPending(msg.id, req, msg);
  }

  function finishPending(id, req, msg) {
    state.pending.delete(id);
    req.el.remove();
    const entry = msg.type === 'error'
      ? { from: 'bot', bot: req.bot, error: msg.error || 'Error', time: Date.now() }
      : { from: 'bot', bot: req.bot, replies: msg.replies || [], time: Date.now() };
    saveEntry(req.bot, entry);
    if (req.bot === state.current) {
      const nearBottom = isNearBottom();
      els.messages.appendChild(renderEntry(entry));
      scrollToBottom(nearBottom);
    }
  }

  function isNearBottom() {
    const m = els.messages;
    return m.scrollHeight - m.scrollTop - m.clientHeight < 120;
  }
  function scrollToBottom(force) {
    if (force) requestAnimationFrame(() => { els.messages.scrollTop = els.messages.scrollHeight; });
  }

  // ---------------- autocomplete ----------------
  function requestSuggestions() {
    clearTimeout(state.suggestTimer);
    const text = els.input.value;
    const bot = botById(state.current);
    if (!bot || !bot.online || !text.trim()) { hideSuggestions(); return; }
    state.suggestTimer = setTimeout(() => {
      state.suggestFor = String(state.nextId++);
      send({ type: 'suggest', id: state.suggestFor, bot: bot.id, text });
    }, 120);
  }

  function onSuggestions(msg) {
    if (msg.id !== state.suggestFor || msg.bot !== state.current) return;
    const items = (msg.items || []).filter((i) => i.trim() !== els.input.value.trim());
    state.suggestItems = items;
    state.suggestIndex = -1;
    els.suggestions.replaceChildren();
    if (!items.length) { hideSuggestions(); return; }
    items.forEach((item, index) => {
      const li = el('li', 'suggestion', item);
      li.setAttribute('role', 'option');
      li.onmousedown = (event) => { event.preventDefault(); applySuggestion(index); };
      els.suggestions.appendChild(li);
    });
    els.suggestions.hidden = false;
  }

  function highlightSuggestion(index) {
    state.suggestIndex = index;
    [...els.suggestions.children].forEach((li, i) => {
      li.classList.toggle('active', i === index);
      li.setAttribute('aria-selected', String(i === index));
      if (i === index) li.scrollIntoView({ block: 'nearest' });
    });
  }

  function applySuggestion(index) {
    const item = state.suggestItems[index];
    if (item === undefined) return;
    setInput(item);
    hideSuggestions();
  }

  function hideSuggestions() {
    clearTimeout(state.suggestTimer);
    state.suggestFor = 0;
    state.suggestItems = [];
    state.suggestIndex = -1;
    els.suggestions.hidden = true;
    els.suggestions.replaceChildren();
  }

  function setInput(text) {
    els.input.value = text;
    els.input.focus();
    els.input.setSelectionRange(text.length, text.length);
    requestSuggestions();
  }

  // ---------------- sidebar (mobile) ----------------
  function openSidebar() { els.app.classList.add('sidebar-open'); }
  function closeSidebar() { els.app.classList.remove('sidebar-open'); }

  // ---------------- events ----------------
  els.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    if (state.suggestIndex >= 0) { applySuggestion(state.suggestIndex); return; }
    const text = els.input.value;
    els.input.value = '';
    hideSuggestions();
    sendMessage(text);
  });
  els.input.addEventListener('input', requestSuggestions);
  els.input.addEventListener('blur', () => setTimeout(hideSuggestions, 100));
  els.input.addEventListener('keydown', (event) => {
    const open = !els.suggestions.hidden && state.suggestItems.length;
    if (open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const n = state.suggestItems.length;
      const next = event.key === 'ArrowDown' ? (state.suggestIndex + 1) % n : (state.suggestIndex - 1 + n) % n;
      highlightSuggestion(next);
    } else if (open && event.key === 'Tab') {
      event.preventDefault();
      applySuggestion(state.suggestIndex >= 0 ? state.suggestIndex : 0);
    } else if (event.key === 'Escape') {
      hideSuggestions();
    } else if (!open && event.key === 'ArrowUp' && state.inputHistory.length && !els.input.value.trim() || (!open && event.key === 'ArrowUp' && state.historyPos >= 0)) {
      event.preventDefault();
      state.historyPos = state.historyPos < 0 ? state.inputHistory.length - 1 : Math.max(0, state.historyPos - 1);
      els.input.value = state.inputHistory[state.historyPos];
    } else if (!open && event.key === 'ArrowDown' && state.historyPos >= 0) {
      event.preventDefault();
      state.historyPos += 1;
      if (state.historyPos >= state.inputHistory.length) { state.historyPos = -1; els.input.value = ''; }
      else els.input.value = state.inputHistory[state.historyPos];
    }
  });
  els.commandsButton.addEventListener('click', () => toggleCommands());
  els.clear.addEventListener('click', () => {
    if (!state.current) return;
    store.remove(historyKey(state.current));
    renderHistory();
  });
  els.menu.addEventListener('click', openSidebar);
  els.scrim.addEventListener('click', closeSidebar);
  els.messages.addEventListener('click', (event) => {
    const spoiler = event.target.closest('.md-spoiler');
    if (spoiler) spoiler.classList.add('revealed');
  });

  connect();
})();
