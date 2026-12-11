(() => {
  const STORAGE_KEY = 'cinebid_session_v1';
  const IS_FILE_PROTOCOL = window.location.protocol === 'file:';
  const API_BASE = IS_FILE_PROTOCOL ? 'http://localhost:3456' : '';

  const appState = {
    roomCode: null,
    playerId: null,
    room: null,
    eventSource: null,
    soundEnabled: true,
    timerAnchorAt: 0,
    timerAnchorRemainingMs: 0,
    lastTickSecond: null,
    lastResolvedLotKey: null,
    lastPosterKey: null,
    catalog: { packs: {}, movies: [] }
  };

  // --- DOM Helpers ---
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function getCurrencyUnit() {
    return appState.room?.settings?.currencyUnit ?? '';
  }

  function formatRupees(amount) {
    const num = Math.round(Number(amount) || 0);
    return `₹${num.toLocaleString('en-IN')}${getCurrencyUnit()}`;
  }

  function showToast(msg, isError = false) {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${isError ? 'error' : ''}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }

  // --- Web Audio Synthesizer (zero external assets) ---
  let audioCtx = null;
  function getAudioCtx() {
    if (!appState.soundEnabled) return null;
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) audioCtx = new Ctx();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playSfx(type) {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;

    if (type === 'bid') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(760, now + 0.08);
      gain.gain.setValueAtTime(0.12, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.15);
    } else if (type === 'tick') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, now);
      gain.gain.setValueAtTime(0.05, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.07);
    } else if (type === 'sold') {
      [523.25, 659.25, 783.99].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now + idx * 0.07);
        gain.gain.setValueAtTime(0.14, now + idx * 0.07);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.07 + 0.35);
        osc.connect(gain).connect(ctx.destination);
        osc.start(now + idx * 0.07);
        osc.stop(now + idx * 0.07 + 0.36);
      });
    } else if (type === 'unsold') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(240, now);
      osc.frequency.linearRampToValueAtTime(170, now + 0.25);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.29);
    }
  }

  // --- API Helper ---
  async function api(path, method = 'GET', body = null) {
    const opts = {
      method,
      headers: { 'Content-Type': 'application/json' }
    };
    if (body !== null) opts.body = JSON.stringify(body);
    const res = await fetch(`${API_BASE}${path}`, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function saveSession() {
    if (appState.roomCode && appState.playerId) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        roomCode: appState.roomCode,
        playerId: appState.playerId
      }));
    } else {
      localStorage.removeItem(STORAGE_KEY);
    }
  }

  function loadSession() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    } catch {
      return null;
    }
  }

  // --- Poster Art Generator ---
  function renderPosterSvg(movie) {
    const [c1, c2, c3] = movie.palette || ['#141e30', '#243b55', '#e8b84b'];
    const motif = movie.motif || 'star';
    let shape = '';

    if (motif === 'orbit' || motif === 'eclipse') {
      shape = `
        <circle cx="150" cy="155" r="56" fill="${c3}" opacity="0.22"/>
        <circle cx="150" cy="155" r="34" fill="${motif === 'eclipse' ? c1 : c3}" stroke="${c3}" stroke-width="2.5"/>
        <ellipse cx="150" cy="155" rx="98" ry="28" fill="none" stroke="${c3}" stroke-width="1.6" transform="rotate(-18 150 155)" opacity="0.8"/>
      `;
    } else if (motif === 'spotlight') {
      shape = `
        <polygon points="150,25 45,310 255,310" fill="${c3}" opacity="0.18"/>
        <circle cx="150" cy="145" r="46" fill="none" stroke="${c3}" stroke-width="2"/>
        <circle cx="150" cy="145" r="8" fill="${c3}"/>
      `;
    } else if (motif === 'stairs' || motif === 'labyrinth') {
      shape = `
        <rect x="60" y="90" width="180" height="140" fill="none" stroke="${c3}" stroke-width="2" opacity="0.6"/>
        <rect x="85" y="115" width="130" height="90" fill="none" stroke="${c3}" stroke-width="2" opacity="0.8"/>
        <rect x="115" y="140" width="70" height="40" fill="${c3}" opacity="0.35"/>
      `;
    } else if (motif === 'prism') {
      shape = `
        <polygon points="150,58 232,215 68,215" fill="none" stroke="${c3}" stroke-width="2.5"/>
        <polygon points="150,90 205,200 95,200" fill="${c3}" opacity="0.22"/>
        <line x1="25" y1="155" x2="118" y2="140" stroke="#fff" stroke-width="2" opacity="0.7"/>
      `;
    } else if (motif === 'crown') {
      shape = `
        <polygon points="72,190 90,115 126,155 150,95 174,155 210,115 228,190" fill="${c3}" opacity="0.28" stroke="${c3}" stroke-width="2.5"/>
      `;
    } else if (motif === 'horizon') {
      shape = `
        <circle cx="150" cy="165" r="54" fill="${c3}" opacity="0.3"/>
        <line x1="30" y1="172" x2="270" y2="172" stroke="${c3}" stroke-width="2.5"/>
        <line x1="60" y1="192" x2="240" y2="192" stroke="${c3}" stroke-width="1.5" opacity="0.5"/>
      `;
    } else {
      shape = `
        <circle cx="150" cy="150" r="64" fill="none" stroke="${c3}" stroke-width="2" stroke-dasharray="6 6" opacity="0.7"/>
        <polygon points="150,92 167,133 210,137 177,166 187,208 150,185 113,208 123,166 90,137 133,133" fill="${c3}" opacity="0.32" stroke="${c3}" stroke-width="2"/>
      `;
    }

    return `
      <svg viewBox="0 0 300 400" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${escapeHtml(movie.id)}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="${c1}" />
            <stop offset="100%" stop-color="${c2}" />
          </linearGradient>
        </defs>
        <rect width="300" height="400" fill="url(#bg-${escapeHtml(movie.id)})" />
        <rect x="14" y="14" width="272" height="372" fill="none" stroke="${c3}" stroke-width="1" opacity="0.35" />
        ${shape}
      </svg>
    `;
  }

  // --- Floating Reactions ---
  function spawnFloatingReaction(emoji, playerName) {
    const stage = $('reaction-stage');
    const el = document.createElement('div');
    el.className = 'floating-reaction';
    el.style.left = `${15 + Math.random() * 70}%`;
    el.innerHTML = `${escapeHtml(emoji)}<span>${escapeHtml(playerName)}</span>`;
    stage.appendChild(el);
    setTimeout(() => el.remove(), 2700);
  }

  // --- SSE Connection ---
  function connectStream(code, playerId) {
    disconnectStream();
    const es = new EventSource(`${API_BASE}/api/rooms/${encodeURIComponent(code)}/events?playerId=${encodeURIComponent(playerId)}`);
    appState.eventSource = es;

    es.addEventListener('room_state', (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        if (payload.extra && payload.extra.bidBy && payload.extra.bidBy !== appState.playerId) {
          playSfx('bid');
        }
        applyRoomState(payload.state);
      } catch {
        // Ignore malformed event
      }
    });

    es.addEventListener('reaction', (ev) => {
      try {
        const rx = JSON.parse(ev.data);
        spawnFloatingReaction(rx.emoji, rx.playerName);
      } catch {
        // Ignore
      }
    });

    es.onerror = () => {
      // Browser EventSource automatically retries; if room expired we check on reconnect
    };
  }

  function disconnectStream() {
    if (appState.eventSource) {
      appState.eventSource.close();
      appState.eventSource = null;
    }
  }

  function applyRoomState(room) {
    appState.room = room;
    if (room.auction) {
      appState.timerAnchorAt = performance.now();
      appState.timerAnchorRemainingMs = room.auction.remainingMs;
    }

    // Trigger gavel SFX once when lot resolves
    if (room.auction && (room.auction.lotStatus === 'sold' || room.auction.lotStatus === 'unsold')) {
      const lotKey = `${room.auction.lotIndex}-${room.auction.lotStatus}`;
      if (appState.lastResolvedLotKey !== lotKey) {
        appState.lastResolvedLotKey = lotKey;
        playSfx(room.auction.lotStatus === 'sold' ? 'sold' : 'unsold');
      }
    }

    renderApp();
  }

  // --- Rendering ---
  function renderApp() {
    const room = appState.room;
    const views = ['view-landing', 'view-lobby', 'view-auction', 'view-results'];

    if (!room) {
      views.forEach((v) => $(v).classList.toggle('hidden', v !== 'view-landing'));
      $('room-badge').classList.add('hidden');
      $('leave-room-btn').classList.add('hidden');
      return;
    }

    $('room-badge').classList.remove('hidden');
    $('leave-room-btn').classList.remove('hidden');
    $('header-room-code').textContent = room.code;

    if (room.phase === 'lobby') {
      views.forEach((v) => $(v).classList.toggle('hidden', v !== 'view-lobby'));
      renderLobby(room);
    } else if (room.phase === 'auction') {
      views.forEach((v) => $(v).classList.toggle('hidden', v !== 'view-auction'));
      renderAuction(room);
    } else {
      views.forEach((v) => $(v).classList.toggle('hidden', v !== 'view-results'));
      renderResults(room);
    }
  }

  function renderChatLog(containerId, messages) {
    const box = $(containerId);
    box.innerHTML = messages
      .map((m) => {
        if (m.system) {
          return `<div class="chat-msg system">${escapeHtml(m.text)}</div>`;
        }
        return `
          <div class="chat-msg">
            <span class="chat-author" style="color:${escapeHtml(m.playerColor || '#e8b84b')}">${escapeHtml(m.playerName)}:</span>
            <span>${escapeHtml(m.text)}</span>
          </div>
        `;
      })
      .join('');
    box.scrollTop = box.scrollHeight;
  }

  function renderLobby(room) {
    const isHost = room.hostId === appState.playerId;
    $('lobby-room-code').textContent = room.code;
    $('lobby-player-count').textContent = String(room.players.length);

    $('add-bot-btn').classList.toggle('hidden', !isHost || room.players.length >= 8);
    $('start-auction-btn').classList.toggle('hidden', !isHost);
    $('start-auction-btn').disabled = room.players.length < 2;
    $('waiting-host-msg').classList.toggle('hidden', isHost);
    $('lobby-min-warning').classList.toggle('hidden', room.players.length >= 2);
    $('custom-movie-panel').classList.toggle('hidden', !isHost);
    $('host-only-badge').textContent = isHost ? 'Host Controls' : 'Host Settings (Read-Only)';

    $('lobby-players').innerHTML = room.players
      .map((p) => {
        const removeBotBtn = isHost && p.isBot
          ? `<button class="btn-ghost btn-sm remove-bot-btn" data-bot-id="${escapeHtml(p.id)}" title="Remove Bot">✕</button>`
          : '';
        return `
          <div class="player-row">
            <div class="player-id-info">
              <span class="avatar-dot" style="background:${escapeHtml(p.color)}"></span>
              <strong>${escapeHtml(p.name)}</strong>
            </div>
            <div class="player-tags">
              ${p.isHost ? '<span class="tag gold">HOST</span>' : ''}
              ${p.isBot ? '<span class="tag bot">AI RIVAL</span>' : ''}
              ${p.id === appState.playerId ? '<span class="tag">YOU</span>' : ''}
              ${removeBotBtn}
            </div>
          </div>
        `;
      })
      .join('');

    // Sync setting controls
    const settingsFields = [
      ['set-budget', room.settings.startingBudget],
      ['set-currency-unit', room.settings.currencyUnit ?? ''],
      ['set-timer', room.settings.bidTimerSec],
      ['set-slate-mode', room.settings.slateMode || 'pack'],
      ['set-shuffle', String(room.settings.shuffleLots !== false)],
      ['set-scoring', room.settings.scoringMode],
      ['set-lots', room.settings.totalLots]
    ];
    settingsFields.forEach(([id, val]) => {
      const el = $(id);
      if (el && document.activeElement !== el) el.value = String(val);
      if (el) el.disabled = !isHost;
    });
    document.querySelectorAll('.budget-preset-btn').forEach((b) => {
      b.disabled = !isHost;
    });
    const isCustomOnly = (room.settings.slateMode || 'pack') === 'custom_only';
    $('field-pack').classList.toggle('hidden', isCustomOnly);
    $('field-lots').classList.toggle('hidden', isCustomOnly);
    $('set-reveal-live').checked = Boolean(room.settings.revealStatsLive);
    $('set-reveal-live').disabled = !isHost;

    // Render Tamil multi-category chips
    const selectedPacks = Array.isArray(room.settings.packs) && room.settings.packs.length
      ? room.settings.packs
      : [room.settings.pack || 'all'];
    const packsObj = room.packs || appState.catalog.packs || {};
    $('pack-chips-grid').innerHTML = Object.values(packsObj)
      .map((pk) => {
        const active = selectedPacks.includes(pk.id);
        return `<button type="button" class="pack-chip ${active ? 'active' : ''}" data-pack-id="${escapeHtml(pk.id)}" title="${escapeHtml(pk.description || '')}" ${isHost ? '' : 'disabled'}>${escapeHtml(pk.name)}</button>`;
      })
      .join('');

    // Custom movies editable list
    $('cm-count').textContent = String(room.customMovies.length);
    $('cm-clear-btn').classList.toggle('hidden', room.customMovies.length === 0);
    $('cm-list').innerHTML = room.customMovies.length
      ? room.customMovies
          .map(
            (m, idx) => `
              <div class="cm-row-item">
                <span class="cm-index">#${idx + 1}</span>
                <span class="cm-row-title" title="${escapeHtml(m.title)}">${escapeHtml(m.title)} <span class="muted">(${m.year})</span></span>
                <label class="cm-price-edit">
                  <span>₹</span>
                  <input type="number" min="0" max="10000000" value="${m.basePrice > 0 ? m.basePrice : ''}" placeholder="Open" class="cm-price-input" data-id="${escapeHtml(m.id)}" ${isHost ? '' : 'disabled'} />
                  <span>${escapeHtml(getCurrencyUnit())}</span>
                </label>
                ${isHost ? `<button type="button" class="btn-ghost btn-sm cm-remove-btn" data-id="${escapeHtml(m.id)}" title="Remove">✕</button>` : ''}
              </div>
            `
          )
          .join('')
      : '<div class="muted" style="font-size:0.82rem; padding:4px 0;">No custom movies added yet. Add titles above or use Bulk Paste!</div>';

    renderChatLog('lobby-chat-log', room.chat);
  }

  function renderAuction(room) {
    const a = room.auction;
    if (!a || !a.currentMovie) return;
    const m = a.currentMovie;
    const isHost = room.hostId === appState.playerId;
    const me = room.players.find((p) => p.id === appState.playerId);

    $('lot-counter').textContent = `LOT ${a.lotIndex + 1} / ${a.totalLots}`;
    $('up-next-list').innerHTML = a.upNext.length
      ? a.upNext.map((u) => `<span class="up-next-pill">${escapeHtml(u.title)}${u.basePrice > 0 ? ` (${formatRupees(u.basePrice)})` : ''}</span>`).join('')
      : '<span class="muted">Final Stretch</span>';

    $('host-live-controls').classList.toggle('hidden', !isHost);
    $('btn-pause-toggle').textContent = a.paused ? '▶ Resume' : '⏸ Pause';
    const canAdjustPrice = isHost && a.lotStatus === 'bidding' && !a.highestBidderId;
    $('host-price-adjust').classList.toggle('hidden', !canAdjustPrice);
    if (canAdjustPrice && document.activeElement !== $('live-base-price')) {
      $('live-base-price').value = m.basePrice > 0 ? String(m.basePrice) : '';
    }

    // Poster pic (real poster via /api/poster with theatrical SVG fallback)
    $('poster-art').innerHTML = renderPosterSvg(m);
    const posterKey = `${m.title}::${m.year}`;
    if (appState.lastPosterKey !== posterKey) {
      appState.lastPosterKey = posterKey;
      const img = $('poster-img');
      img.classList.add('hidden');
      img.onload = () => img.classList.remove('hidden');
      img.onerror = () => img.classList.add('hidden');
      img.src = `${API_BASE}/api/poster?title=${encodeURIComponent(m.title)}&year=${encodeURIComponent(m.year || '')}`;
    }
    $('poster-year').textContent = m.year;
    $('poster-title').textContent = m.title;
    $('poster-director').textContent = `Dir. ${m.director}`;

    $('lot-genres').innerHTML = (m.genres || [])
      .map((g) => `<span class="genre-chip">${escapeHtml(g)}</span>`)
      .join('') + (m.isCustom ? '<span class="badge-gold">CUSTOM PICK</span>' : '');

    $('lot-title').textContent = `${m.title} (${m.year})`;
    $('lot-tagline').textContent = `"${m.tagline}"`;
    $('lot-runtime').textContent = m.runtime || '120m';
    $('lot-director').textContent = m.director;
    $('lot-base-price').textContent = m.basePrice > 0 ? formatRupees(m.basePrice) : 'Open (₹1+)';

    const showStats = m.criticScore !== null && m.criticScore !== undefined;
    $('lot-revealed-stats').classList.toggle('hidden', !showStats);
    if (showStats) {
      $('lot-critic').textContent = `${m.criticScore} / 10`;
      $('lot-boxoffice').textContent = `₹${Number(m.boxOfficeCr ?? m.boxOfficeM ?? 0).toLocaleString('en-IN')} Cr`;
    }

    // Bid Ticker
    const hasBid = Boolean(a.highestBidderId);
    const isOpenUnfixed = !hasBid && (m.basePrice || 0) <= 0;
    $('bid-status-label').textContent = hasBid ? 'HIGHEST BID' : (isOpenUnfixed ? 'OPEN BIDDING' : 'OPENING BID');
    $('current-bid-amount').textContent = hasBid
      ? formatRupees(a.highestBid)
      : (isOpenUnfixed ? `Any ${formatRupees(1)}+` : formatRupees(m.basePrice));
    $('current-bid-leader').innerHTML = hasBid
      ? `Leading: <strong style="color:${escapeHtml(a.highestBidderColor)}">${escapeHtml(a.highestBidderName)}</strong>`
      : '<span class="muted">No base price — start at any ₹ amount!</span>';

    // Gavel overlay
    const overlay = $('gavel-overlay');
    if (a.lotStatus === 'sold') {
      overlay.classList.remove('hidden');
      $('gavel-stamp-text').textContent = 'SOLD!';
      $('gavel-stamp-text').classList.remove('unsold');
      $('gavel-sub-text').textContent = `${a.highestBidderName} acquires "${m.title}" for ${formatRupees(a.highestBid)}`;
    } else if (a.lotStatus === 'unsold') {
      overlay.classList.remove('hidden');
      $('gavel-stamp-text').textContent = 'UNSOLD';
      $('gavel-stamp-text').classList.add('unsold');
      $('gavel-sub-text').textContent = `No studio stepped up for "${m.title}"`;
    } else {
      overlay.classList.add('hidden');
    }

    // My wallet & bid buttons
    if (me) {
      $('my-budget').textContent = formatRupees(me.budget);
      const needMore = Math.max(0, room.settings.rosterSize - me.movies.length);
      $('my-slots').textContent = needMore === 0
        ? `${me.movies.length} / ${room.settings.rosterSize} (Qualified ✓)`
        : `${me.movies.length} / ${room.settings.rosterSize} (Need ${needMore} more)`;
      $('my-max-bid').textContent = formatRupees(me.maxSafeBid);

      const minNext = a.minNextBid;
      const isBidding = a.lotStatus === 'bidding' && !a.paused;
      const iAmLeading = a.highestBidderId === me.id;
      const rosterFull = me.movies.length >= room.settings.rosterSize;
      const canBidMin = isBidding && !iAmLeading && !rosterFull && me.maxSafeBid >= minNext;

      $('bid-min-btn').textContent = iAmLeading
        ? 'You Lead!'
        : rosterFull
          ? 'Roster Full'
          : `Bid ${formatRupees(minNext)}`;
      $('bid-min-btn').disabled = !canBidMin;
      $('bid-min-btn').dataset.amount = String(minNext);

      const steps = isOpenUnfixed
        ? [['bid-plus2-btn', 5, 5], ['bid-plus5-btn', 10, 10], ['bid-plus10-btn', 25, 25]]
        : [['bid-plus2-btn', 2, minNext + 2], ['bid-plus5-btn', 5, minNext + 5], ['bid-plus10-btn', 10, minNext + 10]];

      steps.forEach(([btnId, inc, target]) => {
        const btn = $(btnId);
        btn.textContent = isOpenUnfixed ? `Bid ${formatRupees(target)}` : `+₹${inc} (${formatRupees(target)})`;
        btn.dataset.amount = String(target);
        btn.disabled = !isBidding || iAmLeading || rosterFull || me.maxSafeBid < target;
      });

      $('custom-bid-input').min = String(minNext);
      $('custom-bid-input').max = String(me.maxSafeBid);
      $('custom-bid-input').placeholder = `${minNext}`;
      $('custom-bid-btn').disabled = !canBidMin;

      const passBtn = $('pass-lot-btn');
      passBtn.disabled = !isBidding || iAmLeading || me.passedCurrentLot || rosterFull;
      passBtn.textContent = me.passedCurrentLot ? 'Passed ✓' : 'Pass Lot';
    }

    // Bid History
    $('bid-count-label').textContent = `${a.bidHistory.length} bid${a.bidHistory.length === 1 ? '' : 's'} on this lot`;
    $('bid-history-list').innerHTML = a.bidHistory.length
      ? a.bidHistory
          .map(
            (b, idx) => `
              <div class="bid-pill ${idx === 0 ? 'top' : ''}">
                <span class="avatar-dot" style="background:${escapeHtml(b.playerColor)}"></span>
                <strong>${escapeHtml(b.playerName)}</strong>
                <span>${formatRupees(b.amount)}</span>
              </div>
            `
          )
          .join('')
      : '<div class="muted">Waiting for the opening bid…</div>';

    // Studios Sidebar
    const lotsLeftInSlate = Math.max(0, a.totalLots - a.lotIndex);
    $('auction-studios').innerHTML = room.players
      .map((p) => {
        const isLeading = p.id === a.highestBidderId;
        const needCount = Math.max(0, room.settings.rosterSize - p.movies.length);
        const isQualified = needCount === 0;
        const cannotQualify = needCount > 0 && (lotsLeftInSlate < needCount || p.budget < needCount);
        return `
          <div class="studio-card ${isLeading ? 'leading' : ''} ${p.passedCurrentLot ? 'passed' : ''}">
            <div class="studio-head">
              <div class="studio-name">
                <span class="avatar-dot" style="background:${escapeHtml(p.color)}"></span>
                <span>${escapeHtml(p.name)}</span>
                ${p.isBot ? '<span class="tag bot">BOT</span>' : ''}
                ${isQualified ? '<span class="tag emerald">QUALIFIED</span>' : ''}
                ${cannotQualify ? '<span class="tag crimson">ELIMINATED</span>' : ''}
                ${isLeading ? '<span class="tag gold">LEADING</span>' : ''}
                ${p.passedCurrentLot && !isLeading ? '<span class="tag">PASSED</span>' : ''}
              </div>
              <div class="studio-budget">${formatRupees(p.budget)}</div>
            </div>
            <div class="studio-meta">
              <span>${p.movies.length} / ${room.settings.rosterSize} films ${isQualified ? '✓' : `(need ${needCount})`}</span>
              <span>Max safe: ${formatRupees(p.maxSafeBid)}</span>
            </div>
            <div class="studio-movies">
              ${p.movies.length
                ? p.movies.map((fm) => `<span class="mini-film-chip">${escapeHtml(fm.title)} (${formatRupees(fm.paidPrice)})</span>`).join('')
                : '<span class="muted" style="font-size:0.74rem">No acquisitions yet</span>'}
            </div>
          </div>
        `;
      })
      .join('');

    renderChatLog('auction-chat-log', room.chat);
  }

  function renderResults(room) {
    const res = room.results;
    if (!res) return;
    const isHost = room.hostId === appState.playerId;
    const top = res.standings[0];
    const hasQualifiedWinner = top && !top.eliminated;

    $('winner-headline').textContent = hasQualifiedWinner
      ? `🏆 ${top.name} Wins Premiere Night!`
      : '💀 No Qualified Winner — Everyone Eliminated!';
    $('winner-subline').textContent = hasQualifiedWinner
      ? `${top.stats.totalScore} Studio Points • ${top.movies.length}/${res.requiredMovies || 5} Films • ₹${Number(top.stats.totalBoxOfficeCr ?? top.stats.totalBoxOfficeM ?? 0).toLocaleString('en-IN')} Cr Box Office`
      : `Each player needed ${res.requiredMovies || 5} movies to qualify.`;
    $('play-again-btn').classList.toggle('hidden', !isHost);

    $('awards-grid').innerHTML = res.awards
      .map(
        (aw) => `
          <div class="card award-card">
            <div class="award-icon">${escapeHtml(aw.icon)}</div>
            <div class="award-title">${escapeHtml(aw.title)}</div>
            <div class="award-winner">${escapeHtml(aw.winnerName)}</div>
            <div class="muted">${escapeHtml(aw.detail)}</div>
          </div>
        `
      )
      .join('');

    const myVote = room.votes ? room.votes[appState.playerId] : null;
    $('standings-grid').innerHTML = res.standings
      .map((s, idx) => {
        const votedForThis = myVote === s.playerId;
        const req = res.requiredMovies || 5;
        return `
          <div class="standing-card ${idx === 0 && !s.eliminated ? 'rank-1' : ''} ${s.eliminated ? 'eliminated' : ''}">
            <div class="standing-header">
              <div class="studio-name">
                ${s.eliminated
                  ? `<span class="tag crimson">ELIMINATED</span>`
                  : `<span class="tag gold">#${idx + 1}</span>`}
                <span class="avatar-dot" style="background:${escapeHtml(s.color)}"></span>
                <strong>${escapeHtml(s.name)}</strong>
                ${s.qualified ? `<span class="tag emerald">QUALIFIED (${s.movies.length}/${req})</span>` : ''}
              </div>
              <div class="standing-score">${s.eliminated ? 'OUT' : `${s.stats.totalScore} pts`}</div>
            </div>

            ${s.eliminated ? `<div class="eliminated-banner">❌ Eliminated — drafted ${s.movies.length}/${req} movies (minimum ${req} required)</div>` : ''}

            <div class="standing-stats-row">
              <span>Spent: <strong>${formatRupees(s.stats.totalSpent)}</strong></span>
              <span>Left: <strong>${formatRupees(s.budgetLeft)}</strong></span>
              <span>Avg Critic: <strong>${s.stats.avgCritic || '—'}</strong></span>
              <span>Box Office: <strong>₹${Number(s.stats.totalBoxOfficeCr ?? s.stats.totalBoxOfficeM ?? 0).toLocaleString('en-IN')} Cr</strong></span>
            </div>

            <div class="standing-film-list">
              ${s.movies.length
                ? s.movies
                    .map(
                      (fm) => `
                        <div class="standing-film-item">
                          <span><strong>${escapeHtml(fm.title)}</strong> (${fm.year})</span>
                          <span class="muted">${formatRupees(fm.paidPrice)} • ⭐${fm.criticScore ?? '8.0'}</span>
                        </div>
                      `
                    )
                    .join('')
                : '<div class="muted">No films acquired</div>'}
            </div>

            <button class="btn-secondary btn-sm vote-btn" data-player-id="${escapeHtml(s.playerId)}" ${s.eliminated ? 'disabled' : ''}>
              ${s.eliminated
                ? 'Eliminated — Not Eligible'
                : (votedForThis ? `❤️ Voted Friends’ Choice (${s.votes})` : `👍 Vote Friends’ Choice (${s.votes})`)}
            </button>
          </div>
        `;
      })
      .join('');
  }

  // --- Smooth 60fps Timer Animation Loop ---
  function tickTimerUi() {
    const room = appState.room;
    if (room && room.phase === 'auction' && room.auction) {
      const a = room.auction;
      let rem = a.remainingMs;
      if (a.lotStatus === 'bidding' && !a.paused) {
        const elapsed = performance.now() - appState.timerAnchorAt;
        rem = Math.max(0, appState.timerAnchorRemainingMs - elapsed);
      }

      const sec = rem / 1000;
      const pct = a.totalTimerMs > 0 ? Math.min(100, Math.max(0, (rem / a.totalTimerMs) * 100)) : 0;

      $('timer-seconds').textContent = a.paused ? 'PAUSED' : `${sec.toFixed(1)}s`;
      const bar = $('timer-bar');
      bar.style.width = `${pct}%`;
      bar.classList.toggle('urgent', sec <= 5 && a.lotStatus === 'bidding');

      const urgency = $('urgency-label');
      if (a.paused) {
        urgency.textContent = 'CLOCK PAUSED';
      } else if (a.lotStatus !== 'bidding') {
        urgency.textContent = 'LOT CLOSED';
      } else if (sec <= 2.5) {
        urgency.textContent = 'GOING TWICE…';
      } else if (sec <= 5.5) {
        urgency.textContent = 'GOING ONCE…';
      } else {
        urgency.textContent = 'ON THE BLOCK';
      }

      const wholeSec = Math.ceil(sec);
      if (a.lotStatus === 'bidding' && !a.paused && wholeSec <= 3 && wholeSec > 0 && appState.lastTickSecond !== wholeSec) {
        appState.lastTickSecond = wholeSec;
        playSfx('tick');
      }
      if (wholeSec > 3) appState.lastTickSecond = null;
    }
    requestAnimationFrame(tickTimerUi);
  }

  // --- Event Handlers ---
  $('tab-create').addEventListener('click', () => {
    $('tab-create').classList.add('active');
    $('tab-join').classList.remove('active');
    $('create-form').classList.remove('hidden');
    $('join-form').classList.add('hidden');
  });

  $('tab-join').addEventListener('click', () => {
    $('tab-join').classList.add('active');
    $('tab-create').classList.remove('active');
    $('join-form').classList.remove('hidden');
    $('create-form').classList.add('hidden');
  });

  $('create-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const name = $('create-name').value.trim();
      const data = await api('/api/rooms', 'POST', { name });
      appState.roomCode = data.code;
      appState.playerId = data.playerId;
      saveSession();
      applyRoomState(data.state);
      connectStream(data.code, data.playerId);
      if (!IS_FILE_PROTOCOL) {
        history.replaceState(null, '', `/?room=${encodeURIComponent(data.code)}`);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('join-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const code = $('join-code').value.trim().toUpperCase();
      const name = $('join-name').value.trim();
      const data = await api(`/api/rooms/${encodeURIComponent(code)}/join`, 'POST', { name });
      appState.roomCode = data.code;
      appState.playerId = data.playerId;
      saveSession();
      applyRoomState(data.state);
      connectStream(data.code, data.playerId);
      if (!IS_FILE_PROTOCOL) {
        history.replaceState(null, '', `/?room=${encodeURIComponent(data.code)}`);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  });

  async function copyInviteLink() {
    if (!appState.roomCode) return;
    const origin = IS_FILE_PROTOCOL ? 'http://localhost:3456' : window.location.origin;
    const url = `${origin}/?room=${encodeURIComponent(appState.roomCode)}`;
    try {
      await navigator.clipboard.writeText(url);
      showToast('Invite link copied to clipboard!');
    } catch {
      showToast(`Share code: ${appState.roomCode}`);
    }
  }

  $('copy-invite-btn').addEventListener('click', copyInviteLink);
  $('lobby-copy-btn').addEventListener('click', copyInviteLink);

  $('sound-toggle-btn').addEventListener('click', () => {
    appState.soundEnabled = !appState.soundEnabled;
    $('sound-toggle-btn').innerHTML = appState.soundEnabled
      ? '🔊 <span class="hide-sm">Sound On</span>'
      : '🔇 <span class="hide-sm">Muted</span>';
  });

  $('leave-room-btn').addEventListener('click', () => {
    disconnectStream();
    appState.roomCode = null;
    appState.playerId = null;
    appState.room = null;
    saveSession();
    if (!IS_FILE_PROTOCOL) {
      history.replaceState(null, '', '/');
    }
    renderApp();
  });

  // Lobby Controls
  async function updateSettings(patch) {
    if (!appState.roomCode) return;
    try {
      await api(`/api/rooms/${appState.roomCode}/settings`, 'POST', {
        playerId: appState.playerId,
        ...patch
      });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  $('set-budget').addEventListener('change', (e) => updateSettings({ startingBudget: Number(e.target.value) }));
  $('set-currency-unit').addEventListener('change', (e) => updateSettings({ currencyUnit: e.target.value }));
  document.querySelectorAll('.budget-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = Number(btn.dataset.val);
      $('set-budget').value = String(val);
      updateSettings({ startingBudget: val });
    });
  });
  $('set-timer').addEventListener('change', (e) => updateSettings({ bidTimerSec: Number(e.target.value) }));
  $('pack-chips-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('.pack-chip');
    if (!btn || !appState.room || appState.room.hostId !== appState.playerId) return;
    const packId = btn.dataset.packId;
    const current = Array.isArray(appState.room.settings.packs) && appState.room.settings.packs.length
      ? [...appState.room.settings.packs]
      : [appState.room.settings.pack || 'all'];

    let next;
    if (packId === 'all') {
      next = ['all'];
    } else {
      const filtered = current.filter((p) => p !== 'all');
      if (filtered.includes(packId)) {
        next = filtered.filter((p) => p !== packId);
      } else {
        next = [...filtered, packId];
      }
      if (next.length === 0) next = ['all'];
    }
    updateSettings({ packs: next });
  });
  $('set-slate-mode').addEventListener('change', (e) => updateSettings({ slateMode: e.target.value }));
  $('set-shuffle').addEventListener('change', (e) => updateSettings({ shuffleLots: e.target.value === 'true' }));
  $('set-scoring').addEventListener('change', (e) => updateSettings({ scoringMode: e.target.value }));
  $('set-lots').addEventListener('change', (e) => updateSettings({ totalLots: Number(e.target.value) }));
  $('set-reveal-live').addEventListener('change', (e) => updateSettings({ revealStatsLive: e.target.checked }));

  $('add-bot-btn').addEventListener('click', async () => {
    try {
      await api(`/api/rooms/${appState.roomCode}/bots`, 'POST', {
        playerId: appState.playerId,
        action: 'add'
      });
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('lobby-players').addEventListener('click', async (e) => {
    const btn = e.target.closest('.remove-bot-btn');
    if (!btn) return;
    try {
      await api(`/api/rooms/${appState.roomCode}/bots`, 'POST', {
        playerId: appState.playerId,
        action: 'remove',
        botId: btn.dataset.botId
      });
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('cm-add-btn').addEventListener('click', async () => {
    const title = $('cm-title').value.trim();
    if (!title) return showToast('Enter a film title first.', true);
    const rawPrice = $('cm-price').value.trim();
    try {
      await api(`/api/rooms/${appState.roomCode}/custom-movie`, 'POST', {
        playerId: appState.playerId,
        title,
        year: Number($('cm-year').value) || 2024,
        basePrice: rawPrice === '' ? 0 : Number(rawPrice)
      });
      $('cm-title').value = '';
      $('cm-title').focus();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('cm-title').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('cm-add-btn').click();
    }
  });

  function renderCatalogBrowser() {
    const cat = $('cm-browse-category').value || 'all';
    const q = ($('cm-browse-search').value || '').trim().toLowerCase();
    const movies = (appState.catalog.movies || []).filter((m) => {
      const catMatch = cat === 'all' || (m.packs || []).includes(cat);
      const qMatch = !q || m.title.toLowerCase().includes(q) || m.director.toLowerCase().includes(q);
      return catMatch && qMatch;
    });

    $('cm-browse-results').innerHTML = movies.length
      ? movies
          .map(
            (m) => `
              <div class="cm-browse-item">
                <div class="cm-browse-meta">
                  <strong>${escapeHtml(m.title)} (${m.year})</strong>
                  <small>${escapeHtml(m.director)} • ${(m.genres || []).join(', ')}</small>
                </div>
                <button type="button" class="btn-secondary btn-sm cm-pick-btn" data-catalog-id="${escapeHtml(m.id)}" data-price="${m.basePrice}">+ Add</button>
              </div>
            `
          )
          .join('')
      : '<div class="muted" style="font-size:0.82rem;">No matching Tamil movies found.</div>';
  }

  $('cm-toggle-browse-btn').addEventListener('click', () => {
    $('cm-browse-box').classList.toggle('hidden');
    if (!$('cm-browse-box').classList.contains('hidden')) {
      renderCatalogBrowser();
    }
  });

  $('cm-browse-category').addEventListener('change', renderCatalogBrowser);
  $('cm-browse-search').addEventListener('input', renderCatalogBrowser);

  $('cm-browse-results').addEventListener('click', async (e) => {
    const btn = e.target.closest('.cm-pick-btn');
    if (!btn) return;
    try {
      await api(`/api/rooms/${appState.roomCode}/custom-movie`, 'POST', {
        playerId: appState.playerId,
        catalogId: btn.dataset.catalogId,
        basePrice: Number(btn.dataset.price) || 0
      });
      showToast('Added to your movie set! Edit amount below anytime.');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('cm-toggle-bulk-btn').addEventListener('click', () => {
    $('cm-bulk-box').classList.toggle('hidden');
  });

  $('cm-clear-btn').addEventListener('click', async () => {
    try {
      await api(`/api/rooms/${appState.roomCode}/custom-movie`, 'POST', {
        playerId: appState.playerId,
        clearAll: true
      });
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('cm-bulk-import-btn').addEventListener('click', async () => {
    const raw = $('cm-bulk-text').value.trim();
    const rawDef = $('cm-bulk-default').value.trim();
    const defaultPrice = rawDef === '' ? 0 : Math.max(0, Number(rawDef) || 0);
    if (!raw) return showToast('Paste at least one movie line first.', true);

    const movies = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        // Match separators: "Title - ₹25", "Title, 25", "Title | 25", "Title: 25"
        const match = line.match(/^(.+?)\s*[-,|:]\s*[₹$]?\s*(\d+)\s*(?:[mM]|[cC][rR]|[lL])?$/);
        if (match) {
          return { title: match[1].trim(), basePrice: Number(match[2]) };
        }
        return { title: line, basePrice: defaultPrice };
      });

    try {
      await api(`/api/rooms/${appState.roomCode}/custom-movie`, 'POST', {
        playerId: appState.playerId,
        movies
      });
      $('cm-bulk-text').value = '';
      $('cm-bulk-box').classList.add('hidden');
      showToast(`Imported ${movies.length} movies into your set!`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('cm-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('.cm-remove-btn');
    if (!btn) return;
    try {
      await api(`/api/rooms/${appState.roomCode}/custom-movie`, 'POST', {
        playerId: appState.playerId,
        removeId: btn.dataset.id
      });
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('cm-list').addEventListener('change', async (e) => {
    const input = e.target.closest('.cm-price-input');
    if (!input) return;
    const raw = input.value.trim();
    const basePrice = raw === '' ? 0 : Math.max(0, Number(raw) || 0);
    try {
      await api(`/api/rooms/${appState.roomCode}/custom-movie`, 'POST', {
        playerId: appState.playerId,
        updateId: input.dataset.id,
        basePrice
      });
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('start-auction-btn').addEventListener('click', async () => {
    try {
      await api(`/api/rooms/${appState.roomCode}/start`, 'POST', {
        playerId: appState.playerId
      });
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Auction Controls
  async function submitBid(amount) {
    try {
      await api(`/api/rooms/${appState.roomCode}/bid`, 'POST', {
        playerId: appState.playerId,
        amount
      });
      playSfx('bid');
    } catch (err) {
      showToast(err.message, true);
    }
  }

  ['bid-min-btn', 'bid-plus2-btn', 'bid-plus5-btn', 'bid-plus10-btn'].forEach((id) => {
    $(id).addEventListener('click', (e) => {
      const amount = Number(e.currentTarget.dataset.amount);
      if (amount > 0) submitBid(amount);
    });
  });

  $('custom-bid-btn').addEventListener('click', () => {
    const val = Number($('custom-bid-input').value);
    if (!val) return showToast('Enter a valid bid amount.', true);
    submitBid(val);
    $('custom-bid-input').value = '';
  });

  $('custom-bid-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('custom-bid-btn').click();
    }
  });

  $('pass-lot-btn').addEventListener('click', async () => {
    try {
      await api(`/api/rooms/${appState.roomCode}/pass`, 'POST', {
        playerId: appState.playerId
      });
    } catch (err) {
      showToast(err.message, true);
    }
  });

  async function sendHostAction(command, extra = {}) {
    try {
      await api(`/api/rooms/${appState.roomCode}/host-action`, 'POST', {
        playerId: appState.playerId,
        command,
        ...extra
      });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  $('btn-set-live-price').addEventListener('click', () => {
    const raw = $('live-base-price').value.trim();
    const basePrice = raw === '' ? 0 : Math.max(0, Number(raw) || 0);
    sendHostAction('set_base_price', { basePrice });
  });

  $('btn-pause-toggle').addEventListener('click', () => {
    const paused = appState.room?.auction?.paused;
    sendHostAction(paused ? 'resume' : 'pause');
  });

  $('btn-skip-lot').addEventListener('click', () => sendHostAction('skip'));
  $('play-again-btn').addEventListener('click', () => sendHostAction('play_again'));

  // Reactions
  document.querySelectorAll('.react-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!appState.roomCode) return;
      try {
        await api(`/api/rooms/${appState.roomCode}/react`, 'POST', {
          playerId: appState.playerId,
          emoji: btn.dataset.emoji
        });
      } catch {
        // Ignore
      }
    });
  });

  // Chat
  async function handleChatSubmit(inputId, e) {
    e.preventDefault();
    const input = $(inputId);
    const text = input.value.trim();
    if (!text || !appState.roomCode) return;
    input.value = '';
    try {
      await api(`/api/rooms/${appState.roomCode}/chat`, 'POST', {
        playerId: appState.playerId,
        text
      });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  $('lobby-chat-form').addEventListener('submit', (e) => handleChatSubmit('lobby-chat-input', e));
  $('auction-chat-form').addEventListener('submit', (e) => handleChatSubmit('auction-chat-input', e));

  // Results Voting
  $('standings-grid').addEventListener('click', async (e) => {
    const btn = e.target.closest('.vote-btn');
    if (!btn) return;
    try {
      await api(`/api/rooms/${appState.roomCode}/vote`, 'POST', {
        playerId: appState.playerId,
        targetPlayerId: btn.dataset.playerId
      });
      showToast('Vote recorded!');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // --- Boot ---
  async function loadCatalog() {
    try {
      const cat = await api('/api/catalog');
      appState.catalog = cat;
      const sel = $('cm-browse-category');
      if (sel && cat.packs) {
        sel.innerHTML = Object.values(cat.packs)
          .map((pk) => `<option value="${escapeHtml(pk.id)}">${escapeHtml(pk.name)}</option>`)
          .join('');
      }
      if (appState.room) renderApp();
    } catch {
      // Ignore if offline
    }
  }

  async function init() {
    requestAnimationFrame(tickTimerUi);
    loadCatalog();

    const params = new URLSearchParams(window.location.search);
    const urlRoom = (params.get('room') || '').trim().toUpperCase();
    const saved = loadSession();

    if (saved && saved.roomCode && saved.playerId && (!urlRoom || urlRoom === saved.roomCode)) {
      try {
        const res = await api(`/api/rooms/${encodeURIComponent(saved.roomCode)}/join`, 'POST', {
          playerId: saved.playerId
        });
        appState.roomCode = res.code;
        appState.playerId = res.playerId;
        applyRoomState(res.state);
        connectStream(res.code, res.playerId);
        return;
      } catch {
        saveSession();
      }
    }

    if (urlRoom) {
      $('tab-join').click();
      $('join-code').value = urlRoom;
    }
    renderApp();
  }

  init();
})();
