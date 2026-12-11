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
    attach: $('attach-button'), fileInput: $('file-input'), tray: $('tray'), trayFiles: $('tray-files'),
    trayNote: $('tray-note'), filesHint: $('files-hint'),
    chat: document.querySelector('.chat'),
  };

  const HISTORY_LIMIT = 150;
  const INPUT_HISTORY_LIMIT = 50;
  const GROUP_WINDOW_MS = 5 * 60 * 1000;
  // Upload limits come from the hub (it checks them again).
  const MAX_FILES = Number(els.composer.dataset.maxFiles) || 10;
  const MAX_BYTES = Number(els.composer.dataset.maxBytes) || 25 * 1024 * 1024;   // per file
  const KEEP_DAYS = els.composer.dataset.keepDays || '3';
  const THUMB_SIZE = 240;   // px; small previews of sent images are kept in the chat history
  const hubTitle = document.querySelector('.hub-title').textContent;

  const state = {
    ws: null, bots: [], current: null, nextId: 1,
    pending: new Map(),          // request id -> {bot, el, sent}
    suggestFor: 0, suggestItems: [], suggestIndex: -1, suggestTimer: null,
    retry: 0, historyPos: -1, draft: '',
    unread: {},                  // bot id -> count of replies not seen yet
    lastRendered: null,          // last entry shown in the current chat (for grouping)
    files: {},                   // bot id -> [{file, thumb, id, progress, error, ready}] not sent yet
  };

  // ---------------- storage (per-browser convenience only) ----------------
  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; /* private mode or full */ }
    },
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
  function fileSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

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
    setTrayNote('');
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
    els.attach.hidden = !acceptsFiles(bot);
    els.filesHint.hidden = !acceptsFiles(bot);
    renderTray();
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
    let history = store.get(historyKey(botId), []);
    history.push(entry);
    history = history.slice(-HISTORY_LIMIT);
    if (store.set(historyKey(botId), history)) return;
    // Storage is full (image previews add up): drop previews from older messages, then old messages.
    for (const old of history.slice(0, -10)) for (const file of old.files || []) delete file.thumb;
    while (!store.set(historyKey(botId), history) && history.length > 1) {
      history = history.slice(Math.ceil(history.length / 2));
    }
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
      if (entry.text || !entry.files) body.appendChild(el('div', 'msg-text', entry.text));
      if (entry.files && entry.files.length) body.appendChild(renderSentFiles(entry.files));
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
      // The files themselves aren't kept, so a message with files can't be sent again as it was.
      if (!entry.files) button('↻', 'Send again', () => sendMessage(command, entry.command ? entry.text : undefined));
      if (command) {
        button('✎', 'Edit in the message box', () => setInput(command));
        button('⧉', 'Copy', (e) => copyText(command, e.currentTarget));
      }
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
  // files: [{id, name, type, size, thumb}] uploaded from the message box
  function sendMessage(text, display, files) {
    text = text.trim();
    const bot = botById(state.current);
    if ((!text && !(files && files.length)) || !bot) return;
    const id = String(state.nextId++);
    const userEntry = display
      ? { from: 'user', bot: bot.id, text: display, command: text, time: Date.now() }
      : { from: 'user', bot: bot.id, text, time: Date.now() };
    if (files && files.length) {
      userEntry.files = files.map((f) => {
        const meta = { id: f.id, name: f.name, type: f.type, size: f.size };
        if (f.thumb) meta.thumb = f.thumb;
        return meta;
      });
    }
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

    const payload = { type: 'message', id, bot: bot.id, text, visitor: visitorId };
    if (files && files.length) payload.attachments = files.map((f) => ({ id: f.id }));
    if (!send(payload)) {
      finishPending(id, state.pending.get(id), { type: 'error', error: 'Not connected to the hub yet, try again in a moment' });
    }
    if (!display && text) rememberInput(bot.id, text);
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

  // ---------------- attachments ----------------
  // Each file uploads to the hub as soon as it's added and waits in a tray above the message box.
  // The message then carries only the file ids. The hub keeps files for a few days (bots download
  // them from there); the chat history keeps names, sizes and a small preview of images.
  const acceptsFiles = (bot) => !!(bot && bot.attachments);
  const fileUrl = (id) => (typeof id === 'string' && /^[A-Za-z0-9_-]{22}$/.test(id) ? `/files/${id}` : null);

  function fileCard(name, size) {
    const card = el('div', 'file-card');
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1, dot + 5).toUpperCase() : 'FILE';
    card.appendChild(el('span', 'file-ext', ext));
    const text = el('div', 'file-text');
    text.append(el('div', 'file-name', name), el('div', 'file-size', fileSize(size)));
    card.appendChild(text);
    card.title = name;
    return card;
  }

  function filePreview(name, size, thumb) {
    if (typeof thumb !== 'string' || !thumb.startsWith('data:image/')) return fileCard(name, size);
    const img = el('img', 'file-image');
    img.src = thumb; img.alt = name; img.title = `${name} · ${fileSize(size)}`;
    return img;
  }

  function renderSentFiles(files) {
    const box = el('div', 'msg-files');
    for (const f of files) {
      const preview = filePreview(String(f.name || 'file'), Number(f.size) || 0, f.thumb);
      const url = fileUrl(f.id);
      if (!url) { box.appendChild(preview); continue; }
      const link = el('a', 'file-link');
      link.href = url; link.target = '_blank'; link.rel = 'noopener';
      link.title = `Open ${f.name} (kept on the hub for ${KEEP_DAYS} days)`;
      link.appendChild(preview);
      box.appendChild(link);
    }
    return box;
  }

  function setTrayNote(text) {
    els.trayNote.textContent = text;
    renderTray();
  }

  function renderTray() {
    const pending = state.files[state.current] || [];
    els.trayFiles.replaceChildren();
    for (const item of pending) {
      const tile = el('div', 'tray-item' + (item.error ? ' failed' : ''));
      tile.appendChild(filePreview(item.file.name, item.file.size, item.thumb));
      if (item.error) {
        tile.appendChild(el('div', 'tray-error', item.error));
      } else if (!item.id) {
        const bar = el('div', 'tray-progress');
        item.bar = el('i');
        item.bar.style.width = `${Math.round(item.progress * 100)}%`;
        bar.appendChild(item.bar);
        tile.appendChild(bar);
      }
      const remove = el('button', 'tray-remove', '×');
      remove.type = 'button';
      remove.title = `Remove ${item.file.name}`;
      remove.setAttribute('aria-label', remove.title);
      remove.onclick = () => { removeFile(pending, item); setTrayNote(''); els.input.focus(); };
      tile.appendChild(remove);
      els.trayFiles.appendChild(tile);
    }
    els.trayNote.hidden = !els.trayNote.textContent;
    els.tray.hidden = !pending.length && !els.trayNote.textContent;
  }

  function removeFile(pending, item) {
    const index = pending.indexOf(item);
    if (index >= 0) pending.splice(index, 1);
    item.removed = true;
    if (item.xhr) item.xhr.abort();
  }

  function addFiles(list) {
    const bot = botById(state.current);
    if (!bot || !list || !list.length) return;
    if (!acceptsFiles(bot)) { setTrayNote(`${bot.name} doesn't accept files.`); return; }
    const pending = state.files[bot.id] || (state.files[bot.id] = []);
    const skipped = [];
    for (const file of list) {
      if (pending.length >= MAX_FILES) { skipped.push(`at most ${MAX_FILES} files per message`); break; }
      if (file.size > MAX_BYTES) { skipped.push(`${file.name} (over ${fileSize(MAX_BYTES)})`); continue; }
      const item = { file, thumb: null, id: null, progress: 0, error: null };
      const thumb = thumbnail(file).then((t) => { item.thumb = t; renderTray(); });
      item.ready = Promise.all([thumb, uploadFile(item)]);
      item.ready.catch(() => {});   // shown on the tile instead
      pending.push(item);
    }
    setTrayNote(skipped.length ? `Not added: ${skipped.join(', ')}` : '');
    if (!isMobile()) els.input.focus();
  }

  function uploadFile(item) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      item.xhr = xhr;
      const fail = (message) => { item.error = message; reject(new Error(message)); };
      xhr.open('POST', '/upload');
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(item.file.name || 'file'));
      xhr.setRequestHeader('Content-Type', item.file.type || 'application/octet-stream');
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        item.progress = event.loaded / event.total;
        if (item.bar) item.bar.style.width = `${Math.round(item.progress * 100)}%`;
      };
      xhr.onload = () => {
        let body = {};
        try { body = JSON.parse(xhr.responseText); } catch (e) { /* not JSON */ }
        if (xhr.status === 200 && body.id) { item.id = body.id; resolve(); }
        else fail(body.error || `Upload failed (${xhr.status})`);
      };
      xhr.onerror = () => fail('Upload failed');
      xhr.onabort = () => fail('Removed');
      xhr.send(item.file);
    }).finally(() => { item.xhr = null; if (!item.removed) renderTray(); });
  }

  // A small preview to keep in the chat history (localStorage is only a few MB).
  async function thumbnail(file) {
    if (!/^image\/(png|jpe?g|gif|webp|bmp|avif)$/i.test(file.type) || !window.createImageBitmap) return null;
    if (file.size > 40 * 1024 * 1024) return null;
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, THUMB_SIZE / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      if (bitmap.close) bitmap.close();
      const webp = canvas.toDataURL('image/webp', 0.7);
      return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.7);
    } catch (e) {
      return null;
    }
  }

  // Sends once every file in the tray has finished uploading.
  async function sendWithFiles(text) {
    const botId = state.current;
    const pending = state.files[botId];
    pending.sending = true;
    if (pending.some((item) => !item.id && !item.error)) setTrayNote('Uploading… the message is sent when the files are done.');
    // Files added while waiting are waited for too.
    while (pending.some((item) => !item.id && !item.error)) {
      await Promise.allSettled(pending.map((item) => item.ready));
    }
    pending.sending = false;
    if (state.files[botId] !== pending) return;
    if (!pending.length && !text.trim()) { setTrayNote(''); return; }
    if (pending.some((item) => item.error)) {
      // Keep everything so nothing is lost; the failed tiles say what went wrong.
      if (state.current === botId) {
        if (!els.input.value) els.input.value = text;
        setTrayNote('Some files failed to upload. Remove them (×) or add them again, then send.');
      } else {
        store.set(`hub.draft.${botId}`, text);
      }
      return;
    }
    delete state.files[botId];
    if (state.current !== botId) {   // switched bots while uploading: send it there anyway, quietly
      const current = state.current;
      state.current = botId;
      sendMessage(text, undefined, pending.map(sentFile));
      state.current = current;
      renderHistory();
      return;
    }
    setTrayNote('');
    sendMessage(text, undefined, pending.map(sentFile));
  }

  const sentFile = (item) => ({ id: item.id, name: item.file.name || 'file', type: item.file.type, size: item.file.size, thumb: item.thumb });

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
    const pending = state.files[state.current] || [];
    if (pending.sending) { setTrayNote('Still uploading the files of your last message…'); return; }
    const hasFiles = !!pending.length;
    if (!text.trim() && !hasFiles) return;
    els.input.value = '';
    hideSuggestions();
    if (hasFiles) sendWithFiles(text); else sendMessage(text);
  });

  els.attach.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', () => { addFiles([...els.fileInput.files]); els.fileInput.value = ''; });
  els.input.addEventListener('paste', (event) => {
    const files = event.clipboardData && event.clipboardData.files;
    if (!files || !files.length || !acceptsFiles(botById(state.current))) return;
    event.preventDefault();
    addFiles([...files]);
  });

  // Drag files anywhere onto the page. Always cancel the drop so the browser doesn't open the file.
  let dragDepth = 0;
  const draggingFiles = (event) => !!event.dataTransfer && [...event.dataTransfer.types].includes('Files');
  const endDrag = () => { dragDepth = 0; els.chat.classList.remove('drop-target'); };
  document.addEventListener('dragenter', (event) => {
    if (!draggingFiles(event)) return;
    dragDepth++;
    els.chat.classList.toggle('drop-target', acceptsFiles(botById(state.current)));
  });
  document.addEventListener('dragleave', (event) => { if (draggingFiles(event) && --dragDepth <= 0) endDrag(); });
  document.addEventListener('dragover', (event) => {
    if (!draggingFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('drop', (event) => {
    if (!draggingFiles(event)) return;
    event.preventDefault();
    endDrag();
    addFiles([...event.dataTransfer.files]);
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
