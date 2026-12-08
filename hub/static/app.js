// Bot Hub chat client.
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const els = {
    app: $('app'), sidebar: $('sidebar'), scrim: $('scrim'), botList: $('bot-list'),
    conn: $('conn-status'), menu: $('menu-button'), headAvatar: $('head-avatar'),
    title: $('chat-title'), subtitle: $('chat-subtitle'), commandsButton: $('commands-button'),
    commandsPanel: $('commands-panel'), commandFilter: $('command-filter'), commandGroups: $('command-groups'),
    clear: $('clear-button'), messages: $('messages'), jump: $('jump-button'),
    composer: $('composer'), input: $('input'), send: $('send'), suggestions: $('suggestions'),
    chat: document.querySelector('.chat'),
  };

  const HISTORY_LIMIT = 150;
  const INPUT_HISTORY_LIMIT = 50;
  const GROUP_WINDOW_MS = 5 * 60 * 1000;
  const hubTitle = document.querySelector('.hub-title').textContent;

  const state = {
    ws: null, bots: [], current: null, nextId: 1,
    pending: new Map(),          // request id -> {bot, el, sent}
    suggestFor: 0, suggestItems: [], suggestIndex: -1, suggestTimer: null,
    retry: 0, historyPos: -1, draft: '',
    unread: {},                  // bot id -> count of replies not seen yet
    lastRendered: null,          // last entry shown in the current chat (for grouping)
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
  const inputsKey = (botId) => `hub.inputs.${botId}`;

  // A random id for this browser, sent with messages so bots can keep per-visitor state
  // (like quiz progress). Everyone shares the login, so this is the only way to tell visitors apart.
  const visitorId = (() => {
    let id = store.get('hub.visitor', null);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      store.set('hub.visitor', id);
    }
    return id;
  })();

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
  const hasColor = (bot) => bot && typeof bot.color === 'number' && bot.color > 0;
  const isHttpUrl = (url) => typeof url === 'string' && /^https?:\/\//i.test(url);
  const botById = (id) => state.bots.find((b) => b.id === id);
  const timeLabel = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const fullTime = (ms) => new Date(ms).toLocaleString([], { dateStyle: 'full', timeStyle: 'short' });
  const dayKey = (ms) => new Date(ms).toDateString();
  const initial = (name) => (name || '?').trim().charAt(0).toUpperCase();
  const isMobile = () => window.matchMedia('(max-width: 720px)').matches;

  function dayLabel(ms) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const day = new Date(ms); day.setHours(0, 0, 0, 0);
    const diff = Math.round((today - day) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    return new Date(ms).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  }

  function avatarFor(bot, size) {
    const node = el('div', 'avatar' + (size ? ' avatar-' + size : ''));
    if (!bot) return node;
    if (hasColor(bot)) node.style.background = hex(bot.color);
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

  function linkedImage(className, url, alt) {
    const link = el('a', 'image-link');
    link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.title = 'Open full size';
    const img = el('img', className);
    img.src = url; img.alt = alt || ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
    link.appendChild(img);
    return link;
  }

  async function copyText(text, button) {
    try {
      await navigator.clipboard.writeText(text);
      flash(button, '✓ Copied');
    } catch (e) {
      flash(button, 'Copy failed');
    }
  }
  function flash(button, text) {
    const old = button.dataset.label || button.textContent;
    button.dataset.label = old;
    button.textContent = text;
    clearTimeout(button._flash);
    button._flash = setTimeout(() => { button.textContent = old; }, 1200);
  }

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
    else if (pick) { renderHeader(); renderCommands(); }
  }

  function renderBotList() {
    els.botList.replaceChildren();
    if (!state.bots.length) {
      els.botList.appendChild(el('p', 'muted pad', 'No bots configured yet. Add one to BOT_TOKENS.'));
      return;
    }
    for (const bot of state.bots) {
      const active = bot.id === state.current;
      const item = el('button', 'bot-item' + (active ? ' active' : '') + (bot.online ? '' : ' offline'));
      item.type = 'button';
      item.title = bot.description || bot.name;
      item.setAttribute('aria-current', active ? 'true' : 'false');
      if (hasColor(bot)) item.style.setProperty('--bot', hex(bot.color));
      const avatar = avatarFor(bot);
      avatar.appendChild(el('span', 'status-dot ' + (bot.online ? 'online' : 'offline')));
      const text = el('div', 'bot-item-text');
      text.appendChild(el('div', 'bot-name', bot.name));
      text.appendChild(el('div', 'bot-desc', bot.online ? (bot.description || 'Online') : 'Offline'));
      item.append(avatar, text);
      const unread = state.unread[bot.id] || 0;
      if (unread && !active) item.appendChild(el('span', 'badge', unread > 9 ? '9+' : String(unread)));
      item.onclick = () => { selectBot(bot.id); closeSidebar(); };
      els.botList.appendChild(item);
    }
  }

  function selectBot(botId) {
    if (state.current && state.current !== botId) store.set(`hub.draft.${state.current}`, els.input.value);
    state.current = botId;
    state.historyPos = -1;
    delete state.unread[botId];
    store.set('hub.current', botId);
    hideSuggestions();
    els.input.value = store.get(`hub.draft.${botId}`, '') || '';
    els.commandFilter.value = '';
    renderBotList();
    renderHeader();
    renderCommands();
    renderHistory();
    updateTitle();
    if (!isMobile()) els.input.focus({ preventScroll: true });
  }

  function cycleBot(step) {
    if (state.bots.length < 2) return;
    const index = state.bots.findIndex((b) => b.id === state.current);
    const next = state.bots[(index + step + state.bots.length) % state.bots.length];
    selectBot(next.id);
  }

  function renderHeader() {
    const bot = botById(state.current);
    els.headAvatar.replaceWith(els.headAvatar = avatarFor(bot));
    els.headAvatar.id = 'head-avatar';
    els.title.textContent = bot ? bot.name : 'No bot selected';
    els.subtitle.textContent = bot ? (bot.online ? (bot.description || 'Online') : 'Offline, messages will fail until it reconnects') : '';
    els.subtitle.dataset.state = bot && bot.online ? 'ok' : 'bad';
    if (bot && hasColor(bot)) els.chat.style.setProperty('--bot', hex(bot.color));
    else els.chat.style.removeProperty('--bot');
    const usable = !!bot;
    els.input.disabled = !usable;
    els.send.disabled = !usable;
    els.input.placeholder = bot ? (bot.placeholder || `Message ${bot.name}` + (bot.prefix ? `, e.g. ${bot.prefix}help` : '')) : 'Message';
    els.commandsButton.hidden = !(bot && bot.commands.length);
    els.clear.hidden = !bot;
  }

  function updateTitle() {
    const bot = botById(state.current);
    const total = Object.values(state.unread).reduce((a, b) => a + b, 0);
    document.title = (total ? `(${total}) ` : '') + (bot ? `${bot.name} · ${hubTitle}` : hubTitle);
  }

  // ---------------- commands ----------------
  function commandChip(bot, command) {
    const chip = el('button', 'chip');
    chip.type = 'button';
    chip.appendChild(el('span', 'chip-name', (bot.prefix || '') + command.name));
    if (command.usage) chip.appendChild(el('span', 'chip-usage', command.usage));
    chip.title = command.description || '';
    chip.onclick = (event) => {
      const needsArgs = !!command.usage;
      const text = (bot.prefix || '') + command.name + (needsArgs ? ' ' : '');
      // Shift-click always just fills the box, so you can add arguments first.
      if (needsArgs || event.shiftKey) setInput(text); else sendMessage(text);
      if (isMobile()) toggleCommands(false);
    };
    return chip;
  }

  function renderCommands() {
    const bot = botById(state.current);
    els.commandGroups.replaceChildren();
    if (!bot || !bot.commands.length) { toggleCommands(false); return; }
    const filter = els.commandFilter.value.trim().toLowerCase();
    els.commandFilter.hidden = bot.commands.length < 8;
    const groups = new Map();
    for (const command of bot.commands) {
      const haystack = [command.name, command.usage, command.description, command.group].join(' ').toLowerCase();
      if (filter && !haystack.includes(filter)) continue;
      const group = command.group || 'Commands';
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(command);
    }
    if (!groups.size) els.commandGroups.appendChild(el('p', 'muted', 'No commands match.'));
    for (const [group, commands] of groups) {
      const section = el('div', 'command-group');
      section.appendChild(el('div', 'command-group-title', group));
      const chips = el('div', 'chips');
      for (const command of commands) chips.appendChild(commandChip(bot, command));
      section.appendChild(chips);
      els.commandGroups.appendChild(section);
    }
  }

  function toggleCommands(force, focusFilter) {
    const open = force === undefined ? els.commandsPanel.hidden : force;
    els.commandsPanel.hidden = !open;
    els.commandsButton.setAttribute('aria-expanded', String(open));
    if (open && focusFilter && !els.commandFilter.hidden) els.commandFilter.focus();
  }

  // ---------------- messages ----------------
  function renderHistory() {
    els.messages.replaceChildren();
    state.lastRendered = null;
    els.jump.hidden = true;
    const bot = botById(state.current);
    const history = state.current ? store.get(historyKey(state.current), []) : [];
    if (!history.length) els.messages.appendChild(renderEmpty(bot));
    for (const entry of history) appendEntry(entry);
    for (const [, req] of state.pending) if (req.bot === state.current) els.messages.appendChild(req.el);
    scrollToBottom(true);
  }

  function renderEmpty(bot) {
    const empty = el('div', 'empty');
    if (!bot) { empty.appendChild(el('p', null, 'Pick a bot on the left.')); return empty; }
    empty.appendChild(avatarFor(bot, 'xl'));
    empty.appendChild(el('h2', 'empty-title', bot.name));
    if (bot.description) empty.appendChild(el('p', 'muted', bot.description));
    const quick = bot.commands.filter((c) => !c.usage).slice(0, 6);
    if (quick.length) {
      empty.appendChild(el('p', 'empty-hint', 'Try one of these'));
      const chips = el('div', 'chips chips-center');
      for (const command of quick) chips.appendChild(commandChip(bot, command));
      empty.appendChild(chips);
    } else if (bot.prefix) {
      empty.appendChild(md('p', 'muted', `Try \`${bot.prefix}help\` or open **⌘ Commands**.`));
    }
    return empty;
  }

  function saveEntry(botId, entry) {
    const history = store.get(historyKey(botId), []);
    history.push(entry);
    store.set(historyKey(botId), history.slice(-HISTORY_LIMIT));
  }

  // Adds an entry to the open chat, above any "is thinking" rows, with date dividers and grouping.
  function appendEntry(entry, live) {
    const prev = state.lastRendered;
    const before = els.messages.querySelector('.msg-typing');
    const empty = els.messages.querySelector('.empty');
    if (empty) empty.remove();
    if (!prev || dayKey(prev.time) !== dayKey(entry.time)) {
      const divider = el('div', 'day-divider');
      divider.appendChild(el('span', null, dayLabel(entry.time)));
      els.messages.insertBefore(divider, before);
    }
    const grouped = !!prev && prev.from === entry.from && prev.bot === entry.bot
      && entry.time - prev.time < GROUP_WINDOW_MS && dayKey(prev.time) === dayKey(entry.time);
    const row = renderEntry(entry, grouped);
    if (live) row.classList.add('msg-new');
    els.messages.insertBefore(row, before);
    state.lastRendered = entry;
  }

  function renderEntry(entry, grouped) {
    const bot = botById(entry.bot) || { name: entry.bot, id: entry.bot };
    const fromUser = entry.from === 'user';
    const row = el('article', 'msg' + (fromUser ? ' msg-user' : '') + (entry.error ? ' msg-error' : '') + (grouped ? ' msg-grouped' : ''));
    const tip = fullTime(entry.time) + (entry.took ? ` · answered in ${(entry.took / 1000).toFixed(1)}s` : '');

    let gutter;
    if (grouped) {
      gutter = el('div', 'msg-gutter', timeLabel(entry.time));
      gutter.title = tip;
    } else {
      gutter = fromUser ? el('div', 'avatar avatar-user', 'You') : avatarFor(bot);
    }
    const body = el('div', 'msg-body');
    if (!grouped) {
      const meta = el('div', 'msg-meta');
      const author = el('span', 'msg-author', fromUser ? 'You' : bot.name);
      if (!fromUser && hasColor(bot)) author.style.color = hex(bot.color);
      meta.appendChild(author);
      if (!fromUser) meta.appendChild(el('span', 'bot-tag', 'BOT'));
      const time = el('time', 'msg-time', timeLabel(entry.time));
      time.title = tip;
      meta.appendChild(time);
      body.appendChild(meta);
    }

    if (fromUser) {
      body.appendChild(el('div', 'msg-text', entry.text));
    } else if (entry.error) {
      body.appendChild(el('div', 'msg-text', '⚠ ' + entry.error));
    } else {
      const replies = entry.replies || [];
      if (!replies.length) body.appendChild(el('div', 'msg-text muted', '(no response)'));
      for (const reply of replies) body.appendChild(renderReply(reply));
    }

    row.append(gutter, body, renderActions(entry, body));
    return row;
  }

  function renderActions(entry, body) {
    const bar = el('div', 'msg-actions');
    const button = (label, title, onClick) => {
      const b = el('button', 'msg-action', label);
      b.type = 'button'; b.title = title; b.onclick = onClick;
      bar.appendChild(b);
      return b;
    };
    if (entry.from === 'user') {
      const command = entry.command || entry.text;
      button('↻', 'Send again', () => sendMessage(command, entry.command ? entry.text : undefined));
      button('✎', 'Edit in the message box', () => setInput(command));
      button('⧉', 'Copy', (e) => copyText(command, e.currentTarget));
    } else {
      button('⧉', 'Copy text', (e) => {
        const parts = [...body.children].filter((n) => !n.classList.contains('msg-meta')).map((n) => n.innerText.trim());
        copyText(parts.filter(Boolean).join('\n\n'), e.currentTarget);
      });
    }
    return bar;
  }

  function renderReply(reply) {
    if (!reply || typeof reply !== 'object') return el('div');
    if (reply.type === 'embed' && reply.embed && typeof reply.embed === 'object') return renderEmbed(reply.embed);
    if (reply.type === 'image' && isHttpUrl(reply.url)) return linkedImage('msg-image', reply.url, reply.alt);
    if (reply.type === 'buttons' && Array.isArray(reply.buttons)) return renderButtons(reply.buttons);
    return md('div', 'msg-text', typeof reply.text === 'string' ? reply.text : '');
  }

  // A row of buttons; each one sends its `value` as a message (shown as its label).
  function renderButtons(buttons) {
    const row = el('div', 'reply-buttons');
    for (const item of buttons.slice(0, 10)) {
      if (!item || typeof item.value !== 'string' || !item.value.trim()) continue;
      const label = typeof item.label === 'string' && item.label.trim() ? item.label : item.value;
      const button = el('button', 'reply-button', label);
      button.type = 'button';
      button.title = item.value;
      button.onclick = () => {
        for (const other of row.querySelectorAll('button')) other.disabled = true;
        button.classList.add('picked');
        sendMessage(item.value, label);
      };
      row.appendChild(button);
    }
    return row;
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
    if (embed.image && isHttpUrl(embed.image.url)) main.appendChild(linkedImage('embed-image', embed.image.url));
    if ((embed.footer && embed.footer.text) || embed.timestamp) {
      const footer = el('div', 'embed-footer');
      if (embed.footer && isHttpUrl(embed.footer.icon_url)) { const i = el('img'); i.src = embed.footer.icon_url; i.alt = ''; footer.appendChild(i); }
      const parts = [];
      if (embed.footer && embed.footer.text) parts.push(embed.footer.text);
      if (embed.timestamp) { const d = new Date(embed.timestamp); if (!isNaN(d)) parts.push(d.toLocaleString()); }
      footer.appendChild(el('span', null, parts.join(' • ')));
      main.appendChild(footer);
    }
    box.appendChild(main);
    if (embed.thumbnail && isHttpUrl(embed.thumbnail.url)) {
      const thumb = el('img', 'embed-thumb'); thumb.src = embed.thumbnail.url; thumb.alt = '';
      box.appendChild(thumb);
    }
    return box;
  }

  function rememberInput(botId, text) {
    const list = store.get(inputsKey(botId), []).filter((t) => t !== text);
    list.push(text);
    store.set(inputsKey(botId), list.slice(-INPUT_HISTORY_LIMIT));
  }

  // display: what to show in the chat instead of the command (button presses)
  function sendMessage(text, display) {
    text = text.trim();
    const bot = botById(state.current);
    if (!text || !bot) return;
    const id = String(state.nextId++);
    const userEntry = display
      ? { from: 'user', bot: bot.id, text: display, command: text, time: Date.now() }
      : { from: 'user', bot: bot.id, text, time: Date.now() };
    saveEntry(bot.id, userEntry);
    appendEntry(userEntry, true);

    const typing = el('article', 'msg msg-typing');
    const dots = el('div', 'msg-body typing');
    dots.append(el('span', 'typing-dots'), el('span', null, `${bot.name} is thinking…`));
    dots.firstChild.append(el('i'), el('i'), el('i'));
    typing.append(avatarFor(bot), dots);
    els.messages.appendChild(typing);
    state.pending.set(id, { bot: bot.id, el: typing, sent: Date.now() });
    scrollToBottom(true);

    if (!send({ type: 'message', id, bot: bot.id, text, visitor: visitorId })) {
      finishPending(id, state.pending.get(id), { type: 'error', error: 'Not connected to the hub yet, try again in a moment' });
    }
    if (!display) rememberInput(bot.id, text);
    store.remove(`hub.draft.${bot.id}`);
    state.historyPos = -1;
  }

  function onReply(msg) {
    const req = state.pending.get(msg.id);
    if (req) finishPending(msg.id, req, msg);
  }

  function finishPending(id, req, msg) {
    state.pending.delete(id);
    req.el.remove();
    const now = Date.now();
    const entry = msg.type === 'error'
      ? { from: 'bot', bot: req.bot, error: msg.error || 'Error', time: now, took: now - req.sent }
      : { from: 'bot', bot: req.bot, replies: msg.replies || [], time: now, took: now - req.sent };
    saveEntry(req.bot, entry);
    if (req.bot === state.current) {
      const nearBottom = isNearBottom();
      appendEntry(entry, true);
      if (nearBottom) scrollToBottom(true); else els.jump.hidden = false;
    }
    if (req.bot !== state.current || document.hidden) {
      state.unread[req.bot] = (state.unread[req.bot] || 0) + 1;
      renderBotList();
      updateTitle();
    }
  }

  function isNearBottom() {
    const m = els.messages;
    return m.scrollHeight - m.scrollTop - m.clientHeight < 120;
  }
  function scrollToBottom(force, smooth) {
    if (!force) return;
    requestAnimationFrame(() => {
      els.messages.scrollTo({ top: els.messages.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    });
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

  // Up/down walks through what you sent to this bot before, like a shell.
  function browseHistory(step) {
    const list = store.get(inputsKey(state.current), []);
    if (!list.length) return false;
    if (state.historyPos < 0) {
      if (step > 0) return false;
      state.draft = els.input.value;
      state.historyPos = list.length;
    }
    state.historyPos = Math.max(0, state.historyPos + step);
    if (state.historyPos >= list.length) {
      state.historyPos = -1;
      els.input.value = state.draft;
    } else {
      els.input.value = list[state.historyPos];
    }
    const end = els.input.value.length;
    els.input.setSelectionRange(end, end);
    return true;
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
  els.input.addEventListener('input', () => { state.historyPos = -1; requestSuggestions(); });
  els.input.addEventListener('blur', () => setTimeout(hideSuggestions, 100));
  els.input.addEventListener('keydown', (event) => {
    if (event.altKey) return;   // Alt+arrows switch bots (handled on document)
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
      if (open) hideSuggestions();
      else if (!els.commandsPanel.hidden) toggleCommands(false);
      else els.input.value = '';
    } else if (!open && event.key === 'ArrowUp' && (state.historyPos >= 0 || !els.input.value.trim())) {
      if (browseHistory(-1)) event.preventDefault();
    } else if (!open && event.key === 'ArrowDown' && state.historyPos >= 0) {
      if (browseHistory(1)) event.preventDefault();
    }
  });

  els.commandFilter.addEventListener('input', renderCommands);
  els.commandFilter.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      const first = els.commandGroups.querySelector('.chip');
      if (first) first.click();
    } else if (event.key === 'Escape') {
      toggleCommands(false);
      els.input.focus();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      cycleBot(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === '/' || event.key === 'k')) {
      event.preventDefault();
      if (!els.commandsButton.hidden) toggleCommands(undefined, true);
      return;
    }
    // Start typing anywhere and it goes into the message box.
    const target = event.target;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable;
    if (!typing && !els.input.disabled && event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      els.input.focus();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.unread[state.current]) {
      delete state.unread[state.current];
      renderBotList();
      updateTitle();
    }
  });

  els.messages.addEventListener('scroll', () => { if (isNearBottom()) els.jump.hidden = true; }, { passive: true });
  els.jump.addEventListener('click', () => { els.jump.hidden = true; scrollToBottom(true, true); });
  els.commandsButton.addEventListener('click', () => toggleCommands(undefined, true));
  els.clear.addEventListener('click', () => {
    const bot = botById(state.current);
    if (!bot || !confirm(`Clear your chat with ${bot.name}? This only affects this browser.`)) return;
    store.remove(historyKey(state.current));
    renderHistory();
  });
  els.menu.addEventListener('click', openSidebar);
  els.scrim.addEventListener('click', closeSidebar);
  els.messages.addEventListener('click', (event) => {
    const spoiler = event.target.closest('.md-spoiler');
    if (spoiler) spoiler.classList.add('revealed');
  });
  window.addEventListener('beforeunload', () => {
    if (state.current) store.set(`hub.draft.${state.current}`, els.input.value);
  });

  connect();
})();
