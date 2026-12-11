const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MOVIES, PACKS } = require('./data/movies');

const PORT = process.env.PORT || 3456;
const PUBLIC_DIR = path.join(__dirname, 'public');

const PLAYER_COLORS = [
  '#e8b84b', // Theater Gold
  '#e04856', // Velvet Crimson
  '#38bdf8', // Silver Screen Cyan
  '#a78bfa', // Premiere Violet
  '#34d399', // Emerald Ticket
  '#fb923c', // Marquee Amber
  '#f472b6', // Neon Rose
  '#60a5fa'  // Cobalt Reel
];

const BOT_PERSONAS = [
  { name: 'Thalaivar Fan', style: 'blockbuster', aggression: 1.2 },
  { name: 'LCU Theorist', style: 'prestige', aggression: 1.15 },
  { name: '90s Classicist', style: 'critic', aggression: 1.0 },
  { name: 'BoxOffice Raja', style: 'frugal', aggression: 0.9 }
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

// In-memory store of active rooms and cached movie posters
const rooms = new Map();
const posterCache = new Map();
const MAX_MOVIES_PER_PLAYER = 5;

async function fetchPosterAsset(title, year) {
  const key = `${String(title || '').toLowerCase()}::${year || ''}`;
  if (posterCache.has(key)) {
    return posterCache.get(key);
  }

  const queries = [
    `${title} ${year || ''} Tamil film`.trim(),
    `${title} Indian film`.trim(),
    `${title} film`.trim()
  ];

  let thumbUrl = null;
  for (const q of queries) {
    try {
      const apiUrl = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrlimit=3&prop=pageimages&pilicense=any&pithumbsize=500&format=json`;
      const res = await fetch(apiUrl, {
        headers: { 'User-Agent': 'CineBidMovieAuction/1.0 (local game)' },
        signal: AbortSignal.timeout(4500)
      });
      if (!res.ok) continue;
      const data = await res.json();
      const pages = Object.values(data?.query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0));
      const hit = pages.find((p) => p?.thumbnail?.source);
      if (hit) {
        thumbUrl = hit.thumbnail.source;
        break;
      }
    } catch {
      // Network unavailable or timeout
    }
  }

  let asset = null;
  if (thumbUrl) {
    try {
      const imgRes = await fetch(thumbUrl, {
        headers: { 'User-Agent': 'CineBidMovieAuction/1.0 (local game)' },
        signal: AbortSignal.timeout(5000)
      });
      if (imgRes.ok) {
        const buf = Buffer.from(await imgRes.arrayBuffer());
        asset = {
          buffer: buf,
          contentType: imgRes.headers.get('content-type') || 'image/jpeg'
        };
      }
    } catch {
      asset = null;
    }
  }

  if (posterCache.size > 150) {
    const firstKey = posterCache.keys().next().value;
    posterCache.delete(firstKey);
  }
  posterCache.set(key, asset);
  return asset;
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[crypto.randomInt(0, chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function generateId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function sanitizeText(str, maxLen = 60) {
  return String(str || '').trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

function getPlayerMaxBid(room, player) {
  if (!player) return 0;
  const slotsRemaining = room.settings.rosterSize - player.movies.length;
  if (slotsRemaining <= 0) return 0;
  const reserveNeeded = Math.max(0, slotsRemaining - 1);
  return Math.max(0, player.budget - reserveNeeded);
}

function getMinimumNextBid(room) {
  if (!room.auction || !room.auction.currentMovie) return 0;
  if (!room.auction.highestBidderId) {
    return Math.max(1, room.auction.currentMovie.basePrice || 0);
  }
  return room.auction.highestBid + 1;
}

function formatRupees(amount, room = null) {
  const num = Math.round(Number(amount) || 0);
  const formatted = num.toLocaleString('en-IN');
  const unit = room?.settings?.currencyUnit || '';
  return `₹${formatted}${unit}`;
}

function getMovieBoxOfficeCr(m) {
  return m?.boxOfficeCr ?? m?.boxOfficeM ?? 0;
}

function computePlayerStudioStats(player, scoringMode) {
  const movies = player.movies || [];
  const totalSpent = movies.reduce((sum, m) => sum + (m.paidPrice || 0), 0);
  const avgCritic = movies.length
    ? Number((movies.reduce((sum, m) => sum + (m.criticScore || 7.5), 0) / movies.length).toFixed(2))
    : 0;
  const totalBoxOfficeCr = movies.reduce((sum, m) => sum + getMovieBoxOfficeCr(m), 0);
  const uniqueGenres = new Set();
  movies.forEach((m) => (m.genres || []).forEach((g) => uniqueGenres.add(g)));

  const criticPts = Math.round(movies.reduce((sum, m) => sum + (m.criticScore || 7.5) * 10, 0));
  const boxOfficePts = Math.round(
    movies.reduce((sum, m) => sum + Math.sqrt(Math.max(0, getMovieBoxOfficeCr(m))) * 4.5, 0)
  );
  const genreBonusPts = uniqueGenres.size * 15;
  const cashBonusPts = Math.round(player.budget * 0.5);
  const totalScore = scoringMode === 'classic'
    ? movies.length * 100 + cashBonusPts
    : criticPts + boxOfficePts + genreBonusPts + cashBonusPts;

  return {
    totalSpent,
    avgCritic,
    totalBoxOfficeCr,
    uniqueGenres: Array.from(uniqueGenres),
    breakdown: {
      criticPts,
      boxOfficePts,
      genreBonusPts,
      cashBonusPts
    },
    totalScore
  };
}

function computeAwards(room) {
  const requiredMovies = room.settings.rosterSize || MAX_MOVIES_PER_PLAYER;
  const players = Array.from(room.players.values());
  const standings = players
    .map((p) => {
      const qualified = p.movies.length >= requiredMovies;
      return {
        playerId: p.id,
        name: p.name,
        color: p.color,
        isBot: p.isBot,
        budgetLeft: p.budget,
        movies: p.movies,
        qualified,
        eliminated: !qualified,
        missingMovies: Math.max(0, requiredMovies - p.movies.length),
        stats: computePlayerStudioStats(p, room.settings.scoringMode),
        votes: Object.values(room.votes).filter((targetId) => targetId === p.id).length
      };
    })
    .sort((a, b) => {
      if (a.qualified !== b.qualified) return a.qualified ? -1 : 1;
      if (b.stats.totalScore !== a.stats.totalScore) return b.stats.totalScore - a.stats.totalScore;
      return b.movies.length - a.movies.length;
    });

  const qualifiedStandings = standings.filter((s) => s.qualified);
  const eliminatedStandings = standings.filter((s) => s.eliminated);

  // Compute fun superlatives across sold lots (prefer qualified players for studio awards)
  const allPurchases = [];
  players.forEach((p) => {
    p.movies.forEach((m) => {
      const valueRatio = ((m.criticScore || 7.5) * 10 + Math.sqrt(getMovieBoxOfficeCr(m) || 100) * 4.5) / Math.max(1, m.paidPrice || 1);
      allPurchases.push({ player: p, movie: m, valueRatio });
    });
  });

  const awards = [];
  if (qualifiedStandings.length > 0) {
    const champ = qualifiedStandings[0];
    awards.push({
      icon: '🏆',
      title: room.settings.scoringMode === 'classic' ? 'Top Collector' : 'Best Studio Mogul',
      winnerName: champ.name,
      detail: `${champ.stats.totalScore} pts • ${champ.movies.length}/${requiredMovies} films`
    });
  } else {
    awards.push({
      icon: '💀',
      title: 'No Qualified Studio',
      winnerName: 'All Eliminated',
      detail: `No player drafted ${requiredMovies} movies`
    });
  }

  if (allPurchases.length > 0) {
    const highestPaid = [...allPurchases].sort((a, b) => b.movie.paidPrice - a.movie.paidPrice)[0];
    awards.push({
      icon: '💸',
      title: 'Biggest Blockbuster Bid',
      winnerName: highestPaid.player.name,
      detail: `Paid ${formatRupees(highestPaid.movie.paidPrice, room)} for ${highestPaid.movie.title}`
    });

    const bestSteal = [...allPurchases].sort((a, b) => b.valueRatio - a.valueRatio)[0];
    awards.push({
      icon: '💎',
      title: 'Steal of the Night',
      winnerName: bestSteal.player.name,
      detail: `${bestSteal.movie.title} for just ${formatRupees(bestSteal.movie.paidPrice, room)}`
    });
  }

  if (qualifiedStandings.length > 0) {
    const criticFavorite = [...qualifiedStandings].sort((a, b) => b.stats.avgCritic - a.stats.avgCritic)[0];
    awards.push({
      icon: '🎭',
      title: 'Auteur Darling',
      winnerName: criticFavorite.name,
      detail: `${criticFavorite.stats.avgCritic} avg critic score`
    });
  }

  return {
    standings,
    awards,
    requiredMovies,
    qualifiedCount: qualifiedStandings.length,
    eliminatedCount: eliminatedStandings.length
  };
}

function serializeRoom(room, viewerId = null) {
  const players = Array.from(room.players.values()).map((p) => ({
    id: p.id,
    name: p.name,
    color: p.color,
    isHost: p.id === room.hostId,
    isBot: p.isBot,
    connected: p.isBot ? true : p.clients.size > 0,
    budget: p.budget,
    movies: p.movies.map((m) => ({
      ...m,
      // Hide secret box office & critic stats during live fantasy auction if desired, or show on reveal
      criticScore: room.phase === 'results' || room.settings.revealStatsLive ? m.criticScore : undefined,
      boxOfficeCr: room.phase === 'results' || room.settings.revealStatsLive ? getMovieBoxOfficeCr(m) : undefined
    })),
    maxSafeBid: getPlayerMaxBid(room, p),
    passedCurrentLot: room.auction ? room.auction.passedIds.has(p.id) : false
  }));

  let auctionState = null;
  if (room.auction) {
    const a = room.auction;
    const now = Date.now();
    const remainingMs = a.paused
      ? a.pausedRemainingMs
      : Math.max(0, a.endsAt - now);

    const movieForView = a.currentMovie
      ? {
          id: a.currentMovie.id,
          title: a.currentMovie.title,
          year: a.currentMovie.year,
          director: a.currentMovie.director,
          genres: a.currentMovie.genres,
          tagline: a.currentMovie.tagline,
          runtime: a.currentMovie.runtime,
          basePrice: a.currentMovie.basePrice,
          palette: a.currentMovie.palette,
          motif: a.currentMovie.motif,
          isCustom: Boolean(a.currentMovie.isCustom),
          criticScore: (a.lotStatus !== 'bidding' || room.settings.revealStatsLive) ? a.currentMovie.criticScore : null,
          boxOfficeCr: (a.lotStatus !== 'bidding' || room.settings.revealStatsLive) ? getMovieBoxOfficeCr(a.currentMovie) : null
        }
      : null;

    auctionState = {
      lotIndex: a.lotIndex,
      totalLots: a.lotQueue.length,
      lotStatus: a.lotStatus, // 'bidding' | 'sold' | 'unsold'
      currentMovie: movieForView,
      highestBid: a.highestBid,
      highestBidderId: a.highestBidderId,
      highestBidderName: a.highestBidderId ? room.players.get(a.highestBidderId)?.name : null,
      highestBidderColor: a.highestBidderId ? room.players.get(a.highestBidderId)?.color : null,
      minNextBid: getMinimumNextBid(room),
      remainingMs,
      totalTimerMs: room.settings.bidTimerSec * 1000,
      paused: a.paused,
      bidHistory: a.bidHistory.slice(0, 12),
      upNext: a.lotQueue.slice(a.lotIndex + 1, a.lotIndex + 4).map((m) => ({
        id: m.id,
        title: m.title,
        year: m.year,
        genres: m.genres,
        basePrice: m.basePrice
      }))
    };
  }

  return {
    code: room.code,
    phase: room.phase, // 'lobby' | 'auction' | 'results'
    hostId: room.hostId,
    viewerId,
    settings: room.settings,
    packs: PACKS,
    customMovies: room.customMovies,
    players,
    auction: auctionState,
    chat: room.chat.slice(-40),
    results: room.phase === 'results' ? computeAwards(room) : null,
    votes: room.votes
  };
}

function broadcastRoom(room, eventType = 'room_state', extra = null) {
  room.lastActivity = Date.now();
  for (const player of room.players.values()) {
    if (player.clients.size === 0) continue;
    const payload = JSON.stringify({
      type: eventType,
      state: serializeRoom(room, player.id),
      extra
    });
    for (const res of player.clients) {
      try {
        res.write(`event: ${eventType}\ndata: ${payload}\n\n`);
      } catch {
        player.clients.delete(res);
      }
    }
  }
}

function broadcastToastOrReaction(room, eventType, payloadObj) {
  const data = JSON.stringify(payloadObj);
  for (const player of room.players.values()) {
    for (const res of player.clients) {
      try {
        res.write(`event: ${eventType}\ndata: ${data}\n\n`);
      } catch {
        player.clients.delete(res);
      }
    }
  }
}

function addSystemChat(room, text) {
  room.chat.push({
    id: generateId('msg'),
    system: true,
    text,
    timestamp: Date.now()
  });
  if (room.chat.length > 80) room.chat.shift();
}

function buildLotQueue(room) {
  const mode = room.settings.slateMode || 'pack';
  if (mode === 'custom_only') {
    const customList = room.customMovies.map((m) => ({ ...m }));
    return room.settings.shuffleLots ? shuffle(customList) : customList;
  }

  const selectedPacks = Array.isArray(room.settings.packs) && room.settings.packs.length
    ? room.settings.packs
    : [room.settings.pack || 'all'];

  const pool = selectedPacks.includes('all')
    ? [...MOVIES]
    : MOVIES.filter((m) => m.packs.some((p) => selectedPacks.includes(p)));

  const orderedPool = room.settings.shuffleLots ? shuffle(pool) : [...pool];
  const combined = mode === 'mixed'
    ? [...room.customMovies.map((m) => ({ ...m })), ...orderedPool]
    : orderedPool;

  const minRequired = Math.max(1, room.settings.rosterSize * room.players.size + 4);
  const desiredLots = clamp(
    Math.max(room.settings.totalLots || 60, minRequired),
    1,
    combined.length
  );
  return combined.slice(0, desiredLots);
}

function startLot(room, index) {
  const a = room.auction;
  if (!a || index >= a.lotQueue.length) {
    finishAuction(room);
    return;
  }

  // Check if all players already have full rosters
  const anyoneHasSpace = Array.from(room.players.values()).some(
    (p) => p.movies.length < room.settings.rosterSize
  );
  if (!anyoneHasSpace) {
    finishAuction(room);
    return;
  }

  const movie = a.lotQueue[index];
  a.lotIndex = index;
  a.currentMovie = movie;
  a.lotStatus = 'bidding';
  a.highestBid = 0;
  a.highestBidderId = null;
  a.passedIds = new Set();
  a.bidHistory = [];
  a.paused = false;
  a.pausedRemainingMs = 0;
  a.endsAt = Date.now() + room.settings.bidTimerSec * 1000;
  a.resolveAt = 0;
  a.botEvaluatedLot = index;
  a.nextBotCheckAt = Date.now() + 1400 + crypto.randomInt(0, 1400);

  // Automatically mark players with full rosters or insufficient budget as passed
  const openingMin = Math.max(1, movie.basePrice || 0);
  for (const p of room.players.values()) {
    if (getPlayerMaxBid(room, p) < openingMin) {
      a.passedIds.add(p.id);
    }
  }

  // Pre-warm real movie posters in background
  fetchPosterAsset(movie.title, movie.year).catch(() => {});
  a.lotQueue.slice(index + 1, index + 3).forEach((nextM) => {
    fetchPosterAsset(nextM.title, nextM.year).catch(() => {});
  });

  const openMsg = movie.basePrice > 0
    ? `opens at ${formatRupees(movie.basePrice, room)}`
    : `opens for bidding (Open Bid: ${formatRupees(1, room)}+)`;
  addSystemChat(room, `🎬 Lot #${index + 1}: "${movie.title}" (${movie.year}) ${openMsg}`);
  broadcastRoom(room, 'room_state', { lotStarted: movie.title });
}

function resolveCurrentLot(room) {
  const a = room.auction;
  if (!a || a.lotStatus !== 'bidding') return;

  const movie = a.currentMovie;
  if (a.highestBidderId) {
    const winner = room.players.get(a.highestBidderId);
    if (winner) {
      winner.budget -= a.highestBid;
      winner.movies.push({
        ...movie,
        paidPrice: a.highestBid,
        lotNumber: a.lotIndex + 1
      });
      a.lotStatus = 'sold';
      addSystemChat(room, `🔨 SOLD! ${winner.name} wins "${movie.title}" for ${formatRupees(a.highestBid, room)}!`);
    } else {
      a.lotStatus = 'unsold';
    }
  } else {
    a.lotStatus = 'unsold';
    addSystemChat(room, `💨 "${movie.title}" went unsold.`);
  }

  a.resolveAt = Date.now() + 3000;
  broadcastRoom(room, 'room_state', {
    lotResolved: a.lotStatus,
    winnerId: a.highestBidderId
  });
}

function finishAuction(room) {
  room.phase = 'results';
  if (room.auction) {
    room.auction.lotStatus = 'finished';
  }
  const reqCount = room.settings.rosterSize || MAX_MOVIES_PER_PLAYER;
  const eliminatedNames = Array.from(room.players.values())
    .filter((p) => p.movies.length < reqCount)
    .map((p) => `${p.name} (${p.movies.length}/${reqCount})`);

  if (eliminatedNames.length > 0) {
    addSystemChat(room, `❌ Eliminated (< ${reqCount} movies): ${eliminatedNames.join(', ')}`);
  }
  addSystemChat(room, '🏆 The auction has concluded! Welcome to Premiere Awards Night.');
  broadcastRoom(room, 'room_state', { auctionFinished: true });
}

function checkAllPassed(room) {
  const a = room.auction;
  if (!a || a.lotStatus !== 'bidding') return;

  const minNext = getMinimumNextBid(room);
  let activeEligible = 0;
  for (const p of room.players.values()) {
    if (p.id === a.highestBidderId) continue;
    if (a.passedIds.has(p.id)) continue;
    if (getPlayerMaxBid(room, p) >= minNext) {
      activeEligible++;
    }
  }

  if (activeEligible === 0 && (a.highestBidderId || room.players.size > 0)) {
    // Give a brief 1.2s dramatic pause or resolve immediately if no one else can/wants to bid
    const now = Date.now();
    if (!a.paused && a.endsAt - now > 1200) {
      a.endsAt = now + 1200;
      broadcastRoom(room, 'room_state');
    }
  }
}

function placeBidInternal(room, player, amount) {
  const a = room.auction;
  if (!a || room.phase !== 'auction' || a.lotStatus !== 'bidding') {
    return { error: 'Auction is not currently accepting bids.' };
  }
  if (a.paused) {
    return { error: 'Auction is paused by the host.' };
  }
  if (player.movies.length >= room.settings.rosterSize) {
    return { error: 'Your movie studio roster is already full!' };
  }
  if (a.highestBidderId === player.id) {
    return { error: 'You already hold the highest bid!' };
  }

  const minRequired = getMinimumNextBid(room);
  const bidAmount = Math.floor(Number(amount));
  if (!Number.isFinite(bidAmount) || bidAmount < minRequired) {
    return { error: `Bid must be at least ${formatRupees(minRequired, room)}.` };
  }

  const maxSafe = getPlayerMaxBid(room, player);
  if (bidAmount > maxSafe) {
    return {
      error: `Max safe bid is ${formatRupees(maxSafe, room)} (must keep ${formatRupees(1, room)} per remaining empty slot).`
    };
  }

  a.highestBid = bidAmount;
  a.highestBidderId = player.id;
  a.passedIds.delete(player.id);
  a.bidHistory.unshift({
    id: generateId('bid'),
    playerId: player.id,
    playerName: player.name,
    playerColor: player.color,
    amount: bidAmount,
    timestamp: Date.now()
  });

  // Anti-snipe timer reset
  const antiSnipeMs = (room.settings.antiSnipeSec || 7) * 1000;
  const now = Date.now();
  if (a.endsAt - now < antiSnipeMs) {
    a.endsAt = now + antiSnipeMs;
  }
  a.nextBotCheckAt = now + 1100 + crypto.randomInt(0, 1400);

  broadcastRoom(room, 'room_state', {
    bidBy: player.id,
    amount: bidAmount
  });
  checkAllPassed(room);
  return { ok: true };
}

function runBotTick(room, now) {
  const a = room.auction;
  if (!a || a.lotStatus !== 'bidding' || a.paused) return;
  if (now < a.nextBotCheckAt) return;

  a.nextBotCheckAt = now + 1300 + crypto.randomInt(0, 1500);

  const movie = a.currentMovie;
  if (!movie) return;
  const minNext = getMinimumNextBid(room);

  const bots = Array.from(room.players.values()).filter(
    (p) =>
      p.isBot &&
      p.id !== a.highestBidderId &&
      !a.passedIds.has(p.id) &&
      getPlayerMaxBid(room, p) >= minNext
  );

  if (bots.length === 0) return;

  const bot = bots[crypto.randomInt(0, bots.length)];
  const persona = BOT_PERSONAS.find((bp) => bp.name === bot.name) || BOT_PERSONAS[0];
  const slotsLeft = room.settings.rosterSize - bot.movies.length;
  const avgBudgetPerSlot = bot.budget / Math.max(1, slotsLeft);

  // Estimate movie intrinsic value relative to average slot budget
  const qualityFactor = ((movie.criticScore || 8.0) - 6.5) / 3.0; // ~0.4 to 1.0
  const boxCr = getMovieBoxOfficeCr(movie) || 100;
  const boxFactor = Math.min(1.2, Math.sqrt(boxCr) / 22);
  let targetWillingness = avgBudgetPerSlot * (0.65 + qualityFactor * 0.45 + boxFactor * 0.35) * persona.aggression;

  if (persona.style === 'prestige' && (movie.criticScore || 0) >= 8.7) targetWillingness *= 1.25;
  if (persona.style === 'blockbuster' && boxCr >= 200) targetWillingness *= 1.25;

  const maxSafe = getPlayerMaxBid(room, bot);
  const lotsRemaining = Math.max(1, a.lotQueue.length - a.lotIndex);
  if (lotsRemaining <= slotsLeft * 2 && maxSafe >= minNext) {
    targetWillingness = Math.max(targetWillingness, avgBudgetPerSlot * 1.15);
  }
  const ceiling = Math.min(maxSafe, Math.round(targetWillingness));

  if (minNext <= ceiling && crypto.randomInt(0, 100) < 78) {
    let bidVal = minNext;
    if (!a.highestBidderId && (movie.basePrice || 0) <= 0) {
      const openGuess = Math.max(1, Math.round(avgBudgetPerSlot * 0.25));
      bidVal = Math.min(maxSafe, Math.max(minNext, openGuess));
    } else {
      const jump = ceiling - minNext >= 8 && crypto.randomInt(0, 100) < 30 ? 3 : 1;
      bidVal = Math.min(maxSafe, minNext + (jump - 1));
    }
    placeBidInternal(room, bot, bidVal);
  } else if (minNext > ceiling) {
    a.passedIds.add(bot.id);
    checkAllPassed(room);
  }
}

// Main server tick loop for timers and bots
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    // Expire idle rooms after 6 hours
    if (now - room.lastActivity > 6 * 60 * 60 * 1000) {
      rooms.delete(code);
      continue;
    }

    if (room.phase === 'auction' && room.auction) {
      const a = room.auction;
      if (a.lotStatus === 'bidding' && !a.paused) {
        if (now >= a.endsAt) {
          resolveCurrentLot(room);
        } else {
          runBotTick(room, now);
        }
      } else if ((a.lotStatus === 'sold' || a.lotStatus === 'unsold') && a.resolveAt && now >= a.resolveAt) {
        startLot(room, a.lotIndex + 1);
      }
    }
  }
}, 250);

// HTTP helpers
function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.normalize(path.join(PUBLIC_DIR, cleanPath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // API routing
  if (pathname.startsWith('/api/')) {
    try {
      // GET /api/packs
      if (req.method === 'GET' && pathname === '/api/packs') {
        return sendJson(res, 200, { packs: PACKS, totalMovies: MOVIES.length });
      }

      // GET /api/catalog
      if (req.method === 'GET' && pathname === '/api/catalog') {
        return sendJson(res, 200, { packs: PACKS, movies: MOVIES });
      }

      // GET /api/poster?title=...&year=...
      if (req.method === 'GET' && pathname === '/api/poster') {
        const title = sanitizeText(url.searchParams.get('title'), 80);
        const year = sanitizeText(url.searchParams.get('year'), 8);
        if (!title) {
          res.writeHead(400);
          res.end('Missing title');
          return;
        }
        const asset = await fetchPosterAsset(title, year);
        if (!asset) {
          res.writeHead(404);
          res.end('Poster not found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': asset.contentType,
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(asset.buffer);
        return;
      }

      // POST /api/rooms -> Create room
      if (req.method === 'POST' && pathname === '/api/rooms') {
        const body = await readJsonBody(req);
        const hostName = sanitizeText(body.name, 24) || 'Director';
        const code = generateRoomCode();
        const hostId = generateId('p');

        const room = {
          code,
          phase: 'lobby',
          hostId,
          createdAt: Date.now(),
          lastActivity: Date.now(),
          settings: {
            startingBudget: 150,
            rosterSize: MAX_MOVIES_PER_PLAYER,
            bidTimerSec: 20,
            antiSnipeSec: 7,
            pack: 'all',
            packs: ['all'],
            slateMode: 'pack', // 'pack' | 'custom_only' | 'mixed'
            shuffleLots: true,
            scoringMode: 'fantasy', // 'fantasy' | 'classic'
            revealStatsLive: false,
            totalLots: 60,
            currencyUnit: '' // '' (₹), ' L' (₹ L), ' Cr' (₹ Cr)
          },
          customMovies: [],
          players: new Map(),
          auction: null,
          chat: [],
          votes: {}
        };

        room.players.set(hostId, {
          id: hostId,
          name: hostName,
          color: PLAYER_COLORS[0],
          isBot: false,
          budget: room.settings.startingBudget,
          movies: [],
          clients: new Set()
        });

        addSystemChat(room, `🎟️ ${hostName} opened Screening Room ${code}. Share the code with friends!`);
        rooms.set(code, room);

        return sendJson(res, 201, {
          code,
          playerId: hostId,
          state: serializeRoom(room, hostId)
        });
      }

      // Match /api/rooms/:code/...
      const match = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)(?:\/([a-z-]+))?$/);
      if (!match) {
        return sendJson(res, 404, { error: 'Endpoint not found' });
      }

      const code = match[1].toUpperCase();
      const action = match[2] || '';
      const room = rooms.get(code);
      if (!room) {
        return sendJson(res, 404, { error: `Room "${code}" not found or expired.` });
      }

      // GET /api/rooms/:code
      if (req.method === 'GET' && action === '') {
        const viewerId = url.searchParams.get('playerId');
        return sendJson(res, 200, { state: serializeRoom(room, viewerId) });
      }

      // GET /api/rooms/:code/events (SSE)
      if (req.method === 'GET' && action === 'events') {
        const playerId = url.searchParams.get('playerId');
        const player = room.players.get(playerId);
        if (!player) {
          return sendJson(res, 403, { error: 'Invalid player session for this room.' });
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*'
        });

        player.clients.add(res);
        const initialPayload = JSON.stringify({
          type: 'room_state',
          state: serializeRoom(room, player.id)
        });
        res.write(`event: room_state\ndata: ${initialPayload}\n\n`);
        broadcastRoom(room, 'room_state');

        const heartbeat = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(heartbeat);
          }
        }, 15000);

        req.on('close', () => {
          clearInterval(heartbeat);
          player.clients.delete(res);
          broadcastRoom(room, 'room_state');
        });
        return;
      }

      const body = await readJsonBody(req);

      // POST /api/rooms/:code/join
      if (req.method === 'POST' && action === 'join') {
        const existingId = body.playerId;
        if (existingId && room.players.has(existingId)) {
          const existing = room.players.get(existingId);
          if (body.name) existing.name = sanitizeText(body.name, 24) || existing.name;
          broadcastRoom(room, 'room_state');
          return sendJson(res, 200, {
            code,
            playerId: existing.id,
            state: serializeRoom(room, existing.id)
          });
        }

        if (room.phase !== 'lobby') {
          return sendJson(res, 400, { error: 'Auction already in progress. Wait for the next round!' });
        }
        if (room.players.size >= 8) {
          return sendJson(res, 400, { error: 'Room is full (max 8 players).' });
        }

        const name = sanitizeText(body.name, 24);
        if (!name) {
          return sendJson(res, 400, { error: 'Please enter a player name.' });
        }

        const playerId = generateId('p');
        const color = PLAYER_COLORS[room.players.size % PLAYER_COLORS.length];
        room.players.set(playerId, {
          id: playerId,
          name,
          color,
          isBot: false,
          budget: room.settings.startingBudget,
          movies: [],
          clients: new Set()
        });

        addSystemChat(room, `🍿 ${name} joined the screening room.`);
        broadcastRoom(room, 'room_state');
        return sendJson(res, 200, {
          code,
          playerId,
          state: serializeRoom(room, playerId)
        });
      }

      // Authenticated player actions
      const player = room.players.get(body.playerId);
      if (!player) {
        return sendJson(res, 403, { error: 'Player not recognized in this room.' });
      }

      // POST /api/rooms/:code/settings
      if (req.method === 'POST' && action === 'settings') {
        if (player.id !== room.hostId) {
          return sendJson(res, 403, { error: 'Only the host can change room settings.' });
        }
        if (room.phase !== 'lobby') {
          return sendJson(res, 400, { error: 'Settings can only be changed in the lobby.' });
        }

        if (body.startingBudget !== undefined) {
          room.settings.startingBudget = clamp(Math.floor(Number(body.startingBudget)) || 150, 10, 10000000);
          for (const p of room.players.values()) {
            p.budget = room.settings.startingBudget;
          }
        }
        if (['', ' L', ' Cr'].includes(body.currencyUnit)) {
          room.settings.currencyUnit = body.currencyUnit;
        }
        if (body.rosterSize !== undefined) {
          room.settings.rosterSize = MAX_MOVIES_PER_PLAYER;
        }
        if (body.bidTimerSec !== undefined) {
          room.settings.bidTimerSec = clamp(Number(body.bidTimerSec) || 20, 10, 120);
        }
        if (body.pack && PACKS[body.pack]) {
          room.settings.pack = body.pack;
          room.settings.packs = [body.pack];
        }
        if (Array.isArray(body.packs)) {
          const validPacks = body.packs.filter((p) => PACKS[p]);
          if (validPacks.length > 0) {
            room.settings.packs = validPacks.includes('all') ? ['all'] : validPacks;
            room.settings.pack = room.settings.packs[0];
          }
        }
        if (['pack', 'custom_only', 'mixed'].includes(body.slateMode)) {
          room.settings.slateMode = body.slateMode;
        }
        if (body.shuffleLots !== undefined) {
          room.settings.shuffleLots = Boolean(body.shuffleLots);
        }
        if (body.scoringMode === 'fantasy' || body.scoringMode === 'classic') {
          room.settings.scoringMode = body.scoringMode;
        }
        if (body.revealStatsLive !== undefined) {
          room.settings.revealStatsLive = Boolean(body.revealStatsLive);
        }
        if (body.totalLots !== undefined) {
          room.settings.totalLots = clamp(Number(body.totalLots) || 60, 1, 200);
        }

        broadcastRoom(room, 'room_state');
        return sendJson(res, 200, { state: serializeRoom(room, player.id) });
      }

      // POST /api/rooms/:code/bots
      if (req.method === 'POST' && action === 'bots') {
        if (player.id !== room.hostId) {
          return sendJson(res, 403, { error: 'Only the host can manage AI rivals.' });
        }
        if (room.phase !== 'lobby') {
          return sendJson(res, 400, { error: 'Can only add/remove AI rivals in the lobby.' });
        }

        if (body.action === 'remove' && body.botId) {
          const target = room.players.get(body.botId);
          if (target && target.isBot) {
            room.players.delete(body.botId);
            addSystemChat(room, `🤖 ${target.name} left the room.`);
          }
        } else {
          if (room.players.size >= 8) {
            return sendJson(res, 400, { error: 'Room is full (max 8 players).' });
          }
          const existingNames = new Set(Array.from(room.players.values()).map((p) => p.name));
          const persona = BOT_PERSONAS.find((bp) => !existingNames.has(bp.name)) || {
            name: `Studio Bot ${room.players.size}`,
            style: 'balanced',
            aggression: 1.0
          };
          const botId = generateId('bot');
          room.players.set(botId, {
            id: botId,
            name: persona.name,
            color: PLAYER_COLORS[room.players.size % PLAYER_COLORS.length],
            isBot: true,
            budget: room.settings.startingBudget,
            movies: [],
            clients: new Set()
          });
          addSystemChat(room, `🤖 ${persona.name} (AI Rival) joined the bidding floor.`);
        }

        broadcastRoom(room, 'room_state');
        return sendJson(res, 200, { state: serializeRoom(room, player.id) });
      }

      // POST /api/rooms/:code/custom-movie
      if (req.method === 'POST' && action === 'custom-movie') {
        if (player.id !== room.hostId) {
          return sendJson(res, 403, { error: 'Only the host can manage custom movies.' });
        }
        if (room.phase !== 'lobby') {
          return sendJson(res, 400, { error: 'Custom movies can only be edited in the lobby.' });
        }
        if (body.clearAll) {
          room.customMovies = [];
          broadcastRoom(room, 'room_state');
          return sendJson(res, 200, { state: serializeRoom(room, player.id) });
        }
        if (body.removeId) {
          room.customMovies = room.customMovies.filter((m) => m.id !== body.removeId);
          broadcastRoom(room, 'room_state');
          return sendJson(res, 200, { state: serializeRoom(room, player.id) });
        }
        if (body.updateId) {
          const target = room.customMovies.find((m) => m.id === body.updateId);
          if (!target) return sendJson(res, 404, { error: 'Custom movie not found.' });
          if (body.basePrice !== undefined) {
            target.basePrice = clamp(Math.floor(Number(body.basePrice)) || 0, 0, 10000000);
          }
          if (body.title !== undefined) {
            const nextTitle = sanitizeText(body.title, 60);
            if (nextTitle) target.title = nextTitle;
          }
          broadcastRoom(room, 'room_state');
          return sendJson(res, 200, { state: serializeRoom(room, player.id) });
        }

        const makeCustomMovie = (item) => {
          const matchedCatalog = item.catalogId
            ? MOVIES.find((m) => m.id === item.catalogId)
            : MOVIES.find((m) => m.title.toLowerCase() === String(item.title || '').trim().toLowerCase());
          const title = sanitizeText(item.title || matchedCatalog?.title, 60);
          if (!title) return null;
          return {
            id: generateId('cm'),
            title,
            year: matchedCatalog ? matchedCatalog.year : clamp(Number(item.year) || 2024, 1920, 2030),
            director: matchedCatalog ? matchedCatalog.director : (sanitizeText(item.director, 40) || 'Host Selection'),
            genres: matchedCatalog ? matchedCatalog.genres : [sanitizeText(item.genre, 20) || 'Tamil Feature'],
            tagline: matchedCatalog ? matchedCatalog.tagline : (sanitizeText(item.tagline, 110) || 'Selected by the room host for tonight’s auction.'),
            runtime: matchedCatalog ? matchedCatalog.runtime : `${clamp(Number(item.runtime) || 120, 45, 300)}m`,
            criticScore: matchedCatalog ? matchedCatalog.criticScore : 8.2,
            boxOfficeCr: matchedCatalog ? getMovieBoxOfficeCr(matchedCatalog) : 150,
            basePrice: item.basePrice !== undefined && item.basePrice !== '' && Number(item.basePrice) > 0
              ? clamp(Math.floor(Number(item.basePrice)), 1, 10000000)
              : 0,
            packs: matchedCatalog ? matchedCatalog.packs : ['all'],
            palette: matchedCatalog ? matchedCatalog.palette : ['#1a132b', '#4c1d95', '#e8b84b'],
            motif: matchedCatalog ? matchedCatalog.motif : 'star',
            isCustom: true
          };
        };

        if (Array.isArray(body.movies)) {
          const added = body.movies.map(makeCustomMovie).filter(Boolean);
          if (added.length === 0) {
            return sendJson(res, 400, { error: 'No valid movie titles found.' });
          }
          room.customMovies.push(...added);
          if (room.settings.slateMode === 'pack') {
            room.settings.slateMode = 'custom_only';
            room.settings.shuffleLots = false;
          }
          addSystemChat(room, `🎞️ Host added ${added.length} movie${added.length === 1 ? '' : 's'} to the auction set.`);
          broadcastRoom(room, 'room_state');
          return sendJson(res, 200, { state: serializeRoom(room, player.id) });
        }

        const customMovie = makeCustomMovie(body);
        if (!customMovie) {
          return sendJson(res, 400, { error: 'Movie title is required.' });
        }
        room.customMovies.push(customMovie);
        if (room.settings.slateMode === 'pack') {
          room.settings.slateMode = 'custom_only';
          room.settings.shuffleLots = false;
        }
        const customOpenText = customMovie.basePrice > 0
          ? `Opening: ${formatRupees(customMovie.basePrice, room)}`
          : 'Open Bid';
        addSystemChat(room, `🎞️ Host added "${customMovie.title}" (${customOpenText}) to the slate!`);
        broadcastRoom(room, 'room_state');
        return sendJson(res, 200, { state: serializeRoom(room, player.id) });
      }

      // POST /api/rooms/:code/start
      if (req.method === 'POST' && action === 'start') {
        if (player.id !== room.hostId) {
          return sendJson(res, 403, { error: 'Only the host can start the auction.' });
        }
        if (room.players.size < 2) {
          return sendJson(res, 400, { error: 'Need at least 2 players (invite a friend or add an AI rival!).' });
        }
        if (room.settings.slateMode === 'custom_only' && room.customMovies.length === 0) {
          return sendJson(res, 400, { error: 'Add at least 1 movie to your custom movie set before starting!' });
        }

        for (const p of room.players.values()) {
          p.budget = room.settings.startingBudget;
          p.movies = [];
        }
        room.votes = {};
        room.phase = 'auction';
        const lotQueue = buildLotQueue(room);
        room.auction = {
          lotQueue,
          lotIndex: 0,
          lotStatus: 'bidding',
          currentMovie: null,
          highestBid: 0,
          highestBidderId: null,
          passedIds: new Set(),
          bidHistory: [],
          paused: false,
          pausedRemainingMs: 0,
          endsAt: 0,
          resolveAt: 0,
          nextBotCheckAt: 0
        };
        startLot(room, 0);
        return sendJson(res, 200, { state: serializeRoom(room, player.id) });
      }

      // POST /api/rooms/:code/bid
      if (req.method === 'POST' && action === 'bid') {
        const result = placeBidInternal(room, player, body.amount);
        if (result.error) {
          return sendJson(res, 400, { error: result.error });
        }
        return sendJson(res, 200, { state: serializeRoom(room, player.id) });
      }

      // POST /api/rooms/:code/pass
      if (req.method === 'POST' && action === 'pass') {
        const a = room.auction;
        if (!a || room.phase !== 'auction' || a.lotStatus !== 'bidding') {
          return sendJson(res, 400, { error: 'No active lot to pass on.' });
        }
        if (a.highestBidderId === player.id) {
          return sendJson(res, 400, { error: 'You hold the highest bid!' });
        }
        a.passedIds.add(player.id);
        broadcastRoom(room, 'room_state');
        checkAllPassed(room);
        return sendJson(res, 200, { state: serializeRoom(room, player.id) });
      }

      // POST /api/rooms/:code/host-action
      if (req.method === 'POST' && action === 'host-action') {
        if (player.id !== room.hostId) {
          return sendJson(res, 403, { error: 'Only the host can perform this action.' });
        }
        const cmd = body.command;
        if (cmd === 'pause' && room.auction && room.auction.lotStatus === 'bidding' && !room.auction.paused) {
          room.auction.paused = true;
          room.auction.pausedRemainingMs = Math.max(1000, room.auction.endsAt - Date.now());
          addSystemChat(room, '⏸️ Host paused the auction clock.');
          broadcastRoom(room, 'room_state');
        } else if (cmd === 'resume' && room.auction && room.auction.paused) {
          room.auction.paused = false;
          room.auction.endsAt = Date.now() + room.auction.pausedRemainingMs;
          addSystemChat(room, '▶️ Auction clock resumed!');
          broadcastRoom(room, 'room_state');
        } else if (cmd === 'skip' && room.auction && room.auction.lotStatus === 'bidding') {
          resolveCurrentLot(room);
        } else if (cmd === 'set_base_price' && room.auction && room.auction.lotStatus === 'bidding') {
          if (room.auction.highestBidderId) {
            return sendJson(res, 400, { error: 'Cannot change opening amount after a bid has been placed.' });
          }
          const nextPrice = clamp(Math.floor(Number(body.basePrice)) || 0, 0, 10000000);
          room.auction.currentMovie.basePrice = nextPrice;
          room.auction.passedIds.clear();
          const openingMin = Math.max(1, nextPrice);
          for (const p of room.players.values()) {
            if (getPlayerMaxBid(room, p) < openingMin) {
              room.auction.passedIds.add(p.id);
            }
          }
          addSystemChat(room, nextPrice > 0
            ? `💰 Host set opening bid for "${room.auction.currentMovie.title}" to ${formatRupees(nextPrice, room)}.`
            : `💰 Host reset "${room.auction.currentMovie.title}" to Open Bidding (₹1+).`);
          broadcastRoom(room, 'room_state');
        } else if (cmd === 'play_again') {
          room.phase = 'lobby';
          room.auction = null;
          room.votes = {};
          for (const p of room.players.values()) {
            p.budget = room.settings.startingBudget;
            p.movies = [];
          }
          addSystemChat(room, '🔄 Back to the Green Room for another auction!');
          broadcastRoom(room, 'room_state');
        }
        return sendJson(res, 200, { state: serializeRoom(room, player.id) });
      }

      // POST /api/rooms/:code/chat
      if (req.method === 'POST' && action === 'chat') {
        const text = sanitizeText(body.text, 160);
        if (!text) return sendJson(res, 400, { error: 'Empty message' });
        room.chat.push({
          id: generateId('msg'),
          system: false,
          playerId: player.id,
          playerName: player.name,
          playerColor: player.color,
          text,
          timestamp: Date.now()
        });
        if (room.chat.length > 80) room.chat.shift();
        broadcastRoom(room, 'room_state');
        return sendJson(res, 200, { ok: true });
      }

      // POST /api/rooms/:code/react
      if (req.method === 'POST' && action === 'react') {
        const allowed = ['🎬', '🔥', '💸', '🍿', '😱', '🏆'];
        const emoji = allowed.includes(body.emoji) ? body.emoji : '🍿';
        broadcastToastOrReaction(room, 'reaction', {
          id: generateId('rx'),
          emoji,
          playerName: player.name,
          playerColor: player.color
        });
        return sendJson(res, 200, { ok: true });
      }

      // POST /api/rooms/:code/vote
      if (req.method === 'POST' && action === 'vote') {
        if (room.phase !== 'results') {
          return sendJson(res, 400, { error: 'Voting opens at Premiere Awards Night.' });
        }
        const targetPlayer = room.players.get(body.targetPlayerId);
        if (!targetPlayer) {
          return sendJson(res, 400, { error: 'Invalid player selection.' });
        }
        const reqCount = room.settings.rosterSize || MAX_MOVIES_PER_PLAYER;
        if (targetPlayer.movies.length < reqCount) {
          return sendJson(res, 400, { error: `${targetPlayer.name} was eliminated (< ${reqCount} movies).` });
        }
        room.votes[player.id] = body.targetPlayerId;
        broadcastRoom(room, 'room_state');
        return sendJson(res, 200, { state: serializeRoom(room, player.id) });
      }

      return sendJson(res, 404, { error: 'Unknown API action.' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || 'Bad request' });
    }
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🎬 CineBid Movie Auction running at http://localhost:${PORT}`);
});
