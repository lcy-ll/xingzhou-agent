/* 行舟麻将 · 界面与交互控制 */
(function () {
  'use strict';
  const MJ = window.MJ || {};
  const R = MJ;
  const EngineCtor = MJ.MahjongEngine;
  const SUIT_NAMES = MJ.SUIT_NAMES;
  const STORE_KEY = 'xingzhou_mahjong_v1';
  const TABLE_W = 1180;
  const TABLE_H = 720;
  const AVATARS = ['你', '🐯', '🐼', '🦊'];
  const MELD_TAG = { peng: '碰', minggang: '明杠', angang: '暗杠', bugang: '补杠' };
  const QUERY = new URLSearchParams(location.search);
  const EMBED = QUERY.get('embed') === '1';
  if (EMBED) document.body.classList.add('embed');

  /** 内嵌在行舟群聊面板时，可用 ?opponents=["甲","乙","丙"] 指定三位 AI 对手名称（不足补默认船员名）。 */
  function embedOpponents() {
    const defaults = ['船长', '导航员', '工程师'];
    try {
      const raw = QUERY.get('opponents');
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return defaults;
      const names = parsed.map(x => String(x == null ? '' : x).trim()).filter(Boolean).slice(0, 3);
      for (const d of defaults) { if (names.length >= 3) break; names.push(d); }
      return names;
    } catch (e) { return defaults; }
  }

  const $ = id => document.getElementById(id);
  const dom = {};
  ['roundNo', 'btnSpeed', 'btnSound', 'btnRules', 'btnSummary', 'btnRestart', 'stage', 'table',
    'seat1', 'seat2', 'seat3', 'seat0', 'userInfo', 'userMelds', 'actionBar', 'userHand',
    'zone0', 'zone1', 'zone2', 'zone3', 'wallCount', 'turnText', 'calloutLayer', 'overlayRoot', 'toastRoot'
  ].forEach(id => { dom[id] = $(id); });

  let engine = null;
  let store = loadStore();
  let lastSummary = null;
  let modal = null; // { kind: 'que' | 'result' | 'rules' }
  let resultTimer = null;

  /** 内嵌在行舟面板时，把节奏 / 音效状态回传给父页面（面板顶栏按钮显示用）。 */
  function postFrameState() {
    if (!EMBED) return;
    try { window.parent.postMessage({ type: 'mj-state', speed: store.prefs.speed, sound: !!store.prefs.sound }, '*'); } catch (e) { /* ignore */ }
  }

  /* ================= 持久化 ================= */

  function loadStore() {
    const def = { totals: [0, 0, 0, 0], nextDealer: 0, completedRounds: 0, prefs: { speed: 'normal', sound: true } };
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (raw && Array.isArray(raw.totals) && raw.totals.length === 4 && raw.totals.every(Number.isFinite)) {
        return {
          totals: raw.totals.map(Number),
          nextDealer: Number.isInteger(raw.nextDealer) ? ((raw.nextDealer % 4) + 4) % 4 : 0,
          completedRounds: Number.isInteger(raw.completedRounds) ? Math.max(0, raw.completedRounds) : 0,
          prefs: Object.assign({ speed: 'normal', sound: true }, raw.prefs || {}),
        };
      }
    } catch (e) { /* ignore */ }
    return def;
  }
  function saveStore() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (e) { /* ignore */ }
  }

  /* ================= 音效（WebAudio 合成，无需素材） ================= */

  const sfx = (function () {
    let ctx = null;
    let enabled = true;
    function getCtx() {
      if (!enabled) return null;
      try {
        if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
        if (ctx.state === 'suspended') ctx.resume();
        return ctx;
      } catch (e) { return null; }
    }
    function tone(freq, delay, dur, type, vol, freqEnd) {
      const ac = getCtx();
      if (!ac) return;
      try {
        const t0 = ac.currentTime + (delay || 0);
        const osc = ac.createOscillator();
        const gain = ac.createGain();
        osc.type = type || 'sine';
        osc.frequency.setValueAtTime(freq, t0);
        if (freqEnd) osc.frequency.exponentialRampToValueAtTime(Math.max(30, freqEnd), t0 + dur);
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(vol || 0.08, t0 + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        osc.connect(gain);
        gain.connect(ac.destination);
        osc.start(t0);
        osc.stop(t0 + dur + 0.03);
      } catch (e) { /* ignore */ }
    }
    function clack(vol, freq) {
      const ac = getCtx();
      if (!ac) return;
      try {
        const t0 = ac.currentTime;
        const len = Math.floor(ac.sampleRate * 0.05);
        const buf = ac.createBuffer(1, len, ac.sampleRate);
        const data = buf.getChannelData(0);
        for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.6);
        const src = ac.createBufferSource();
        src.buffer = buf;
        const filter = ac.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.value = freq || 1500;
        filter.Q.value = 1.05;
        const gain = ac.createGain();
        gain.gain.value = vol || 0.2;
        src.connect(filter);
        filter.connect(gain);
        gain.connect(ac.destination);
        src.start(t0);
      } catch (e) { /* ignore */ }
    }
    return {
      setEnabled(v) { enabled = !!v; },
      warm() { getCtx(); },
      tap() { tone(880, 0, 0.045, 'triangle', 0.035, 660); },
      discard() { clack(0.15, 1500); tone(190, 0, 0.05, 'triangle', 0.03, 120); },
      peng() { tone(520, 0, 0.1, 'triangle', 0.075, 660); tone(660, 0.07, 0.15, 'triangle', 0.075, 880); },
      gang() { tone(230, 0, 0.13, 'sawtooth', 0.045, 170); clack(0.22, 900); tone(360, 0.09, 0.17, 'triangle', 0.07, 480); },
      hu() { [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((f, i) => tone(f, i * 0.085, 0.34, 'triangle', 0.075)); },
      win() {
        [523.25, 659.25, 783.99, 1046.5, 1318.5, 1568].forEach((f, i) => tone(f, i * 0.075, 0.42, 'sine', 0.06));
        [261.63, 392, 523.25].forEach(f => tone(f, 0.52, 0.7, 'triangle', 0.045));
      },
      roundEnd() { tone(523.25, 0, 0.25, 'sine', 0.05); tone(659.25, 0.16, 0.3, 'sine', 0.05); tone(783.99, 0.32, 0.5, 'sine', 0.055); },
    };
  })();

  /* ================= 小工具 ================= */

  function fmt(n) { return String(Math.round(n)); }
  function tileHTML(t, cls, opts) {
    const s = R.suitOf(t);
    const mark = (opts && opts.queMark) ? '<span class="que-mark">缺</span>' : '';
    return `<div class="tile s${s} ${cls || ''}" data-tile="${t}"><span class="tr">${R.RANK_NAMES[t % 9]}</span><span class="ts">${SUIT_NAMES[s]}</span>${mark}</div>`;
  }
  function toast(msg) {
    const d = document.createElement('div');
    d.className = 'toast';
    d.textContent = msg;
    dom.toastRoot.appendChild(d);
    setTimeout(() => { if (d.parentNode) d.parentNode.removeChild(d); }, 1900);
  }
  function addCallout(seat, text, kind) {
    const d = document.createElement('div');
    d.className = `callout co-${seat} kind-${kind || 'peng'}`;
    d.textContent = text;
    dom.calloutLayer.appendChild(d);
    setTimeout(() => { if (d.parentNode) d.parentNode.removeChild(d); }, 1260);
  }
  function shakeHand() {
    dom.userHand.classList.remove('shake');
    void dom.userHand.offsetWidth;
    dom.userHand.classList.add('shake');
    setTimeout(() => dom.userHand.classList.remove('shake'), 360);
  }

  /* ================= 渲染 ================= */

  function isActiveSeat(seat) {
    if (!engine) return false;
    const pa = engine.pendingAsk;
    if (pa && pa.seat === seat) return true;
    if ((engine.phase === 'play' || engine.phase === 'claim') && engine.turnSeat === seat && !pa) return true;
    return false;
  }

  function headHTML(p, variant) {
    const que = p.que != null ? `<span class="que-badge s${p.que}">缺${SUIT_NAMES[p.que]}</span>` : '';
    const dealer = engine.dealer === p.seat ? '<span class="dealer-tag" title="庄家">庄</span>' : '';
    const winFlag = (p.won && p.winInfo) ? '<span class="win-flag">胡</span>' : '';
    const delta = Math.round(p.delta);
    const deltaHtml = delta !== 0 ? `<span class="delta ${delta > 0 ? 'pos' : 'neg'}">${delta > 0 ? '+' : ''}${delta}</span>` : '';
    const active = isActiveSeat(p.seat);
    const thinking = active && engine.phase !== 'ended' && p.seat !== 0 && !engine.pendingAsk && !p.won;
    return `<div class="head ${variant || ''}">
      <div class="avatar av${p.seat}">${AVATARS[p.seat]}${dealer}</div>
      <div class="who"><span class="name">${p.name}</span>${que}${winFlag}${thinking ? '<span class="think" title="思考中"><i></i><i></i><i></i></span>' : ''}</div>
      <div class="score">${deltaHtml}<b>${fmt(p.total)}</b></div>
    </div>`;
  }

  function revealTilesHTML(p) {
    let html = '';
    const info = p.winInfo;
    const selfWin = !!(info && info.selfDraw);
    for (let i = 0; i < p.hand.length; i++) {
      const mark = selfWin && i === p.hand.length - 1 ? ' win-tile' : '';
      html += tileHTML(p.hand[i], 'md' + mark);
    }
    if (info && !info.selfDraw && info.winTile != null) html += tileHTML(info.winTile, 'md win-tile');
    return html;
  }

  function meldsHTML(p, cls) {
    if (!p.melds || !p.melds.length) return '';
    const parts = p.melds.map(m => {
      const n = m.type === 'peng' ? 3 : 4;
      let tiles = '';
      for (let i = 0; i < n; i++) tiles += tileHTML(m.tile, 'md');
      return `<div class="meld meld-${m.type}"><div class="meld-tiles">${tiles}</div><span class="meld-tag">${MELD_TAG[m.type] || '杠'}</span></div>`;
    }).join('');
    return `<div class="melds ${cls || ''}">${parts}</div>`;
  }

  function renderTopSeat(p) {
    // 座次 2：对家（上方）
    let handHtml;
    if (p.won) handHtml = `<div class="revealed">${revealTilesHTML(p)}</div>`;
    else handHtml = `<div class="backs top-backs">${'<i class="tile back sm"></i>'.repeat(p.hand.length)}</div>`;
    return headHTML(p) + handHtml + meldsHTML(p, 'melds-top');
  }

  function renderSideSeat(p) {
    // 座次 1（右）/ 3（左）
    let handHtml;
    if (p.won) handHtml = `<div class="revealed side-reveal">${revealTilesHTML(p)}</div>`;
    else handHtml = `<div class="side-backs">${'<i class="tile vsm"></i>'.repeat(p.hand.length)}</div>`;
    return headHTML(p) + handHtml + meldsHTML(p, 'melds-side');
  }

  function zoneHTML(seat) {
    const p = engine.players[seat];
    const ld = engine.lastDiscard;
    let html = '';
    for (let i = 0; i < p.discards.length; i++) {
      const t = p.discards[i];
      const isLast = ld && ld.seat === seat && i === p.discards.length - 1 && ld.tile === t;
      html += tileHTML(t, 'md' + (isLast ? ' just' : ''));
    }
    return html;
  }

  // 按花色变化补 gap，拼接已排序的手牌
  function appendSortedHandTiles(html, tiles, p, canPlay, queCount, state) {
    let prevSuit = state.prevSuit;
    for (const t of tiles) {
      const s = R.suitOf(t);
      const cls = ['lg'];
      if (prevSuit !== -1 && s !== prevSuit) cls.push('gap');
      prevSuit = s;
      if (p.que === s) cls.push('que-tile');
      if (canPlay) {
        if (queCount > 0 && s !== p.que) cls.push('locked');
        else cls.push('playable');
        if (queCount > 0 && s === p.que) cls.push('must');
      } else cls.push('idle');
      html += tileHTML(t, cls.join(' '), { queMark: p.que === s });
    }
    state.prevSuit = prevSuit;
    return html;
  }

  function userHandHTML(p) {
    const req = engine.pendingAsk;
    const canPlay = req && req.type === 'turn';
    const counts = R.countsOf(p.hand);
    const queCount = R.countSuit(counts, p.que);
    const state = { prevSuit: -1 };
    let html = '';

    if (p.won) {
      // 胡牌后：自摸的牌单独放在最右并高亮；点炮/抢杠则把胡的那张牌接在最右并高亮
      const info = p.winInfo || {};
      const body = info.selfDraw ? p.hand.slice(0, -1) : p.hand.slice().sort((a, b) => a - b);
      html = appendSortedHandTiles(html, body, p, false, 0, state);
      let winTile = null;
      if (info.selfDraw) winTile = p.hand.length ? p.hand[p.hand.length - 1] : null;
      else if (info.winTile != null) winTile = info.winTile;
      if (winTile != null) {
        const s = R.suitOf(winTile);
        const cls = ['lg', 'drawn', 'idle', 'win-tile'];
        if (p.que === s) cls.push('que-tile');
        html += tileHTML(winTile, cls.join(' '), { queMark: p.que === s });
      }
      return html;
    }

    const holdDrawn = canPlay && req.mode !== 'discard' && p.hand.length > 0;
    if (holdDrawn) {
      // 摸到的牌先单独放在手牌最右侧（不参与排序），出牌后引擎才整手重排
      const normal = p.hand.slice(0, -1);
      const drawn = p.hand[p.hand.length - 1];
      html = appendSortedHandTiles(html, normal, p, canPlay, queCount, state);
      const s = R.suitOf(drawn);
      const cls = ['lg', 'drawn'];
      if (p.que === s) cls.push('que-tile');
      if (queCount > 0 && s !== p.que) cls.push('locked');
      else cls.push('playable');
      if (queCount > 0 && s === p.que) cls.push('must');
      html += tileHTML(drawn, cls.join(' '), { queMark: p.que === s });
      return html;
    }
    return appendSortedHandTiles(html, p.hand, p, canPlay, queCount, state);
  }

  function turnLabel() {
    if (!engine) return '准备中';
    if (engine.phase === 'ended') return '本局结束';
    if (engine.phase === 'idle') return '准备中';
    if (engine.phase === 'que') return engine.pendingAsk ? '请选择定缺' : '定缺中';
    const req = engine.pendingAsk;
    if (req) {
      if (req.type === 'turn') return req.mustQue ? '请打缺牌' : '轮到你出牌';
      if (req.type === 'claim') {
        const opts = [];
        if (req.canHu) opts.push('胡');
        if (req.canGang) opts.push('杠');
        if (req.canPeng) opts.push('碰');
        return '可' + (opts.join('/') || '响应');
      }
      if (req.type === 'rob') return '可抢杠胡';
    }
    if (engine.phase === 'claim') return '等待响应';
    const s = engine.turnSeat;
    if (s == null) return '';
    return `轮到${engine.players[s].name}`;
  }

  function actionBarHTML() {
    const req = engine.pendingAsk;
    if (!req || req.seat !== 0 || req.type === 'que') return { html: '', buttons: 0 };
    const p = engine.players[0];
    if (req.type === 'turn') {
      const parts = [];
      let buttons = 0;
      if (req.mustQue) parts.push(`<span class="act-hint must">先打缺：<b class="hl s${req.queSuit}">${SUIT_NAMES[req.queSuit]}</b></span>`);
      else parts.push(`<span class="act-hint">${req.mode === 'discard' ? '请出牌' : '轮到你出牌'}</span>`);
      if (req.canHu) {
        let fanInfo = '';
        try {
          const ev = R.evaluateWin(R.countsOf(p.hand), p.melds, {
            selfDraw: true, afterKong: engine.drawCtx.afterKong, haidi: engine.drawCtx.haidi, qiangGang: false,
          });
          if (ev.win) fanInfo = `<em>${ev.fan}番 · ${ev.score}分</em>`;
        } catch (e) { /* ignore */ }
        const label = engine.drawCtx.afterKong ? '杠上开花' : '自摸胡牌';
        parts.push(`<button class="act-btn hu" type="button" data-act="hu">${label}${fanInfo}</button>`);
        buttons++;
      }
      for (const t of req.anGangs) {
        parts.push(`<button class="act-btn gang" type="button" data-act="angang" data-tile="${t}">暗杠 ${R.shortLabel(t)}</button>`);
        buttons++;
      }
      for (const t of req.buGangs) {
        parts.push(`<button class="act-btn gang" type="button" data-act="bugang" data-tile="${t}">补杠 ${R.shortLabel(t)}</button>`);
        buttons++;
      }
      return { html: parts.join(''), buttons };
    }
    if (req.type === 'claim' || req.type === 'rob') {
      const from = engine.players[req.from].name;
      const isRob = req.type === 'rob';
      const s = R.suitOf(req.tile);
      const parts = [`<span class="act-hint${isRob ? ' must' : ''}">${from} ${isRob ? '补杠' : '打出'} <b class="hl s${s}">${R.tileLabel(req.tile)}</b>${isRob ? '，可抢杠胡' : ''}</span>`];
      let buttons = 0;
      if (req.canHu) {
        let fanInfo = '';
        try {
          const counts = R.countsOf(p.hand);
          counts[req.tile] += 1;
          const ev = R.evaluateWin(counts, p.melds, { selfDraw: false, qiangGang: isRob });
          if (ev.win) fanInfo = `<em>${ev.fan}番 · ${ev.score}分</em>`;
        } catch (e) { /* ignore */ }
        parts.push(`<button class="act-btn hu" type="button" data-act="hu">${isRob ? '抢杠胡' : '胡'}${fanInfo}</button>`);
        buttons++;
      }
      if (req.canGang) { parts.push('<button class="act-btn gang" type="button" data-act="gang">杠</button>'); buttons++; }
      if (req.canPeng) { parts.push('<button class="act-btn peng" type="button" data-act="peng">碰</button>'); buttons++; }
      parts.push('<button class="act-btn pass" type="button" data-act="pass">过</button>');
      return { html: parts.join(''), buttons };
    }
    return { html: '', buttons: 0 };
  }

  function renderTopbar() {
    dom.btnSpeed.textContent = '节奏 · ' + (store.prefs.speed === 'fast' ? '快速' : '正常');
    dom.btnSound.textContent = '音效 · ' + (store.prefs.sound ? '开' : '关');
    dom.btnSound.classList.toggle('off', !store.prefs.sound);
    dom.btnSummary.hidden = !(lastSummary && engine && engine.phase === 'ended');
  }

  function renderBoard() {
    if (!engine) return;
    dom.roundNo.textContent = engine.roundNo;
    const seats = engine.players;

    dom.seat2.innerHTML = renderTopSeat(seats[2]);
    dom.seat2.className = 'seat seat-top' + (isActiveSeat(2) ? ' is-turn' : '');
    dom.seat1.innerHTML = renderSideSeat(seats[1]);
    dom.seat1.className = 'seat seat-right' + (isActiveSeat(1) ? ' is-turn' : '');
    dom.seat3.innerHTML = renderSideSeat(seats[3]);
    dom.seat3.className = 'seat seat-left' + (isActiveSeat(3) ? ' is-turn' : '');
    dom.seat0.className = 'seat seat-bottom' + (isActiveSeat(0) ? ' is-turn' : '');

    dom.userInfo.innerHTML = headHTML(seats[0], 'user-head');
    dom.userMelds.innerHTML = meldsHTML(seats[0], 'melds-user');
    const ab = actionBarHTML();
    dom.actionBar.innerHTML = ab.html;
    dom.actionBar.className = 'action-bar' + (ab.html && !ab.buttons ? ' only-hint' : '');
    dom.userHand.innerHTML = userHandHTML(seats[0]);

    dom.zone0.innerHTML = zoneHTML(0);
    dom.zone1.innerHTML = zoneHTML(1);
    dom.zone2.innerHTML = zoneHTML(2);
    dom.zone3.innerHTML = zoneHTML(3);

    dom.wallCount.textContent = engine.wall.length;
    dom.turnText.textContent = turnLabel();
    renderTopbar();
  }

  /* ================= 弹窗 ================= */

  function openModal(kind, html) {
    modal = { kind };
    dom.overlayRoot.innerHTML = `<div class="overlay" data-overlay="1">${html}</div>`;
    renderTopbar();
  }
  function closeModal() {
    if (!modal) return;
    modal = null;
    dom.overlayRoot.innerHTML = '';
    renderTopbar();
  }

  function queModalHTML() {
    const p = engine.players[0];
    const counts = R.countsOf(p.hand);
    const opts = [0, 1, 2].map(s => {
      const tiles = [];
      for (let i = s * 9; i < s * 9 + 9; i++) for (let k = 0; k < counts[i]; k++) tiles.push(i);
      const n = tiles.length;
      return `<button class="que-opt s${s}${n === 0 ? ' zero' : ''}" type="button" data-mj="que" data-suit="${s}">
        <span class="que-suit">${SUIT_NAMES[s]}</span>
        <span class="que-count">手中有 <b>${n}</b> 张</span>
        <span class="que-tiles">${tiles.map(t => tileHTML(t, 'xs')).join('')}</span>
      </button>`;
    }).join('');
    return `<div class="modal" role="dialog" aria-label="选择定缺">
      <div class="modal-head">
        <div class="modal-kicker">定 缺</div>
        <h2 class="modal-title">选择你要缺的花色</h2>
        <p class="modal-sub">定缺后必须<b>优先打光</b>这门牌，<b>不能碰、杠</b>这门牌，胡牌时手里也不能留有这门牌。</p>
      </div>
      <div class="que-grid">${opts}</div>
      <p class="que-note">三位电脑玩家会同时定缺，随后由庄家（${engine.players[engine.dealer].name}）先出牌。</p>
    </div>`;
  }

  function resultModalHTML(summary) {
    const rows = summary.players.map(p => {
      const info = p.winInfo;
      let detail = '';
      const gangText = (p.gangLog && p.gangLog.length)
        ? p.gangLog.map(g => `${MELD_TAG[g.type] || '杠'} ${R.tileLabel(g.tile)} +${g.per * g.payers.length}`).join(' · ')
        : '';
      if (p.won && info) {
        const tags = info.patterns.length
          ? info.patterns.map(x => `<span class="res-tag">${x.name}<b> +${x.fan}番</b></span>`).join('')
          : '<span class="res-tag plain">平胡</span>';
        const scoreTag = `<span class="res-tag plain">${info.capped ? '封顶 ' : ''}${info.fan} 番 · ${info.score} 分</span>`;
        let meta;
        if (info.selfDraw) {
          meta = `${info.qiangGang ? '抢杠胡' : '自摸'}${info.winTile != null ? ' ' + R.tileLabel(info.winTile) : ''} · 其余 ${(info.payers || []).length} 家各付 ${info.score} 分`;
        } else {
          const fromName = summary.players[info.from] ? summary.players[info.from].name : '对方';
          meta = `${fromName} 点炮 ${info.winTile != null ? R.tileLabel(info.winTile) : ''} · 点炮者付 ${info.score} 分`;
        }
        let handHtml = '';
        for (let i = 0; i < p.hand.length; i++) {
          const mark = info.selfDraw && i === p.hand.length - 1 ? 'win-tile' : '';
          handHtml += tileHTML(p.hand[i], mark);
        }
        if (!info.selfDraw && info.winTile != null) handHtml += tileHTML(info.winTile, 'win-tile');
        detail = `<div class="res-tags">${tags}${scoreTag}</div>
          <div class="res-meta">${meta}${info.qiangGang ? '（抢杠胡）' : ''}${gangText ? ' · 杠分：' + gangText : ''}</div>
          <div class="res-hand">${handHtml}</div>`;
      } else {
        detail = `<div class="res-empty">未胡牌${p.que != null ? `（缺${SUIT_NAMES[p.que]}）` : ''}</div>${gangText ? `<div class="res-meta">杠分：${gangText}</div>` : ''}`;
      }
      const d = Math.round(p.delta);
      const dCls = d > 0 ? 'pos' : (d < 0 ? 'neg' : 'zero');
      const dealer = summary.dealer === p.seat ? '<span class="dealer-tag">庄</span>' : '';
      return `<div class="res-row ${p.won ? 'won' : ''}">
        <div class="res-who"><div class="avatar av${p.seat}">${AVATARS[p.seat]}${dealer}</div><span class="res-name">${p.name}</span></div>
        <div class="res-detail">${detail}</div>
        <div class="res-num"><span class="res-delta ${dCls}">${d > 0 ? '+' : ''}${d}</span><span class="res-total">累计 <b>${fmt(p.total)}</b></span></div>
      </div>`;
    }).join('');
    const sub = summary.winCount > 0
      ? `本局共 ${summary.winCount} 家胡牌，牌墙剩余 ${summary.wallLeft} 张。下局庄家：<b>${summary.players[summary.nextDealer].name}</b>`
      : `本局无人胡牌，牌墙剩余 ${summary.wallLeft} 张。下局庄家：<b>${summary.players[summary.nextDealer].name}</b>`;
    return `<div class="modal wide" role="dialog" aria-label="本局结算">
      <div class="modal-head">
        <div class="modal-kicker">第 ${summary.roundNo} 局 · 结算</div>
        <h2 class="modal-title">${summary.title}</h2>
        <p class="modal-sub">${sub}</p>
      </div>
      <div class="result-list">${rows}</div>
      <div class="modal-foot">
        <button class="btn primary" type="button" data-mj="next-round">再来一局</button>
        <button class="btn ghost" type="button" data-mj="view-table">查看牌桌</button>
        <button class="btn link" type="button" data-mj="reset-totals">清零累计</button>
      </div>
    </div>`;
  }

  function rulesModalHTML() {
    return `<div class="modal wide" role="dialog" aria-label="规则说明">
      <div class="modal-head">
        <div class="modal-kicker">规 则</div>
        <h2 class="modal-title">四川麻将 · 血战到底</h2>
      </div>
      <div class="rules-scroll rules-body">
        <h3>牌张与定缺</h3>
        <ul>
          <li>只有<b>万、筒、条</b>三门，每种 1–9 各 4 张，共 <b>108 张</b>，没有字牌和花牌。</li>
          <li>开局每家选一门花色<b>定缺</b>；手里有缺牌时必须<b>先打缺牌</b>。缺门牌<b>不能碰、杠</b>，胡牌时手里也不能留有缺门牌。</li>
          <li>不能吃牌，只能碰、杠。出牌后其他玩家可响应，优先级：<b>胡 &gt; 杠 &gt; 碰</b>。</li>
        </ul>
        <h3>血战到底</h3>
        <ul>
          <li>有人胡牌后对局继续，其余玩家接着打，直到<b>三家胡牌</b>或<b>牌墙摸完</b>结束。</li>
          <li>一张牌可以同时被两家胡（<b>一炮多响</b>），点炮者分别支付。</li>
          <li>已胡的玩家不再摸牌、出牌，也不参与后续赔付。</li>
        </ul>
        <h3>胡牌牌型</h3>
        <ul>
          <li><b>平胡</b>：4 组顺子/刻子 + 1 对将；<b>七对</b>：7 个对子（4 张相同可算两对）。</li>
          <li><b>金钩钓</b>：4 组副露后单吊将；<b>带根</b>：某种牌凑齐 4 张算 1 根（杠牌也算根）。</li>
        </ul>
        <h3>番型与算分（底分 1，每番翻倍，封顶 8 番 = 256 分）</h3>
        <div class="fan-grid">
          <span class="fan-chip">平胡 <b>0 番</b></span>
          <span class="fan-chip">自摸 <b>+1</b></span>
          <span class="fan-chip">对对胡 <b>+1</b></span>
          <span class="fan-chip">金钩钓 <b>+1</b></span>
          <span class="fan-chip">带根 <b>每根 +1</b></span>
          <span class="fan-chip">清一色 <b>+2</b></span>
          <span class="fan-chip">七对 <b>+2</b></span>
          <span class="fan-chip">龙七对 <b>+2 / 双龙七对 +3</b></span>
          <span class="fan-chip">杠上开花 <b>+1</b></span>
          <span class="fan-chip">抢杠胡 <b>+1</b></span>
          <span class="fan-chip">海底捞月 <b>+1</b></span>
        </div>
        <h3>刮风下雨（杠分，立即结算）</h3>
        <ul>
          <li><b>暗杠</b>：其余未胡玩家各付 2 分；<b>补杠</b>：其余未胡玩家各付 1 分；<b>点杠（明杠）</b>：点杠者付 2 分。</li>
          <li>补杠时若别人正好胡这张牌，可以<b>抢杠胡</b>，补杠不成立，由补杠者付分。</li>
          <li>点炮胡由点炮者付分；自摸由其余未胡玩家各付分。已胡玩家不再支付。</li>
        </ul>
        <h3>操作提示</h3>
        <ul>
          <li>轮到你时直接点击手牌出牌；有胡、杠、碰、抢杠机会时，手牌上方右侧会出现对应按钮。</li>
          <li>不想碰、杠、胡可以点「过」。分数自动累计；「重开本局」会重新发牌并回滚本局分数。</li>
        </ul>
      </div>
      <div class="modal-foot">
        <button class="btn primary" type="button" data-mj="close-modal">知道了，继续</button>
        <button class="btn link" type="button" data-mj="reset-totals">清零累计比分</button>
      </div>
    </div>`;
  }

  function syncOverlays() {
    const req = engine && engine.pendingAsk;
    if (req && req.type === 'que') {
      if (!modal || modal.kind !== 'que') openModal('que', queModalHTML());
      return;
    }
    if (modal && modal.kind === 'que') closeModal();
  }

  /* ================= 引擎事件 ================= */

  function handleEngineEvent(ev) {
    switch (ev.type) {
      case 'callout':
        addCallout(ev.seat, ev.text, ev.kind);
        if (ev.kind === 'peng') sfx.peng();
        else if (ev.kind === 'gang') sfx.gang();
        else if (ev.kind === 'hu') sfx.hu();
        break;
      case 'discard':
        sfx.discard();
        break;
      default:
        break;
    }
  }

  /* ================= 开局 / 重开 ================= */

  function startRoundFromStore() {
    if (resultTimer) { clearTimeout(resultTimer); resultTimer = null; }
    if (engine) {
      const old = engine;
      engine = null; // 先断开引用：旧引擎后续的事件/更新一律忽略
      old.abort();
    }
    closeModal();
    lastSummary = null;
    const e = new EngineCtor({
      totals: store.totals.slice(),
      dealer: store.nextDealer,
      roundNo: store.completedRounds,
      names: ['你'].concat(embedOpponents()),
      autoHuman: false,
      speed: store.prefs.speed === 'fast' ? 0.4 : 1,
      sleep: ms => new Promise(res => setTimeout(res, ms)),
    });
    e.onUpdate = () => {
      if (engine !== e) return;
      renderBoard();
      syncOverlays();
    };
    e.onEvent = ev => {
      if (engine !== e) return;
      handleEngineEvent(ev);
    };
    engine = e;
    e.newRound();
    renderTopbar();
    e.playRound().then(summary => {
      if (engine !== e || !summary) return;
      lastSummary = summary;
      store.totals = summary.players.map(p => Math.round(p.total));
      store.nextDealer = summary.nextDealer;
      store.completedRounds = summary.roundNo;
      saveStore();
      if (summary.players[0].won) sfx.win(); else sfx.roundEnd();
      renderTopbar();
      resultTimer = setTimeout(() => {
        resultTimer = null;
        if (engine !== e || lastSummary !== summary || modal) return;
        openModal('result', resultModalHTML(summary));
      }, 460);
    }).catch(err => {
      if (engine !== e) return;
      console.error(err);
      toast('对局出现异常：' + (err && err.message ? err.message : err));
    });
  }

  function resetTotals() {
    store.totals = [0, 0, 0, 0];
    store.nextDealer = 0;
    store.completedRounds = 0;
    saveStore();
    startRoundFromStore();
    toast('累计比分已清零，重新从第 1 局开始');
  }

  /* ================= 点击交互 ================= */

  function onTableClick(e) {
    if (!engine) return;
    const btn = e.target.closest('.action-bar [data-act]');
    if (btn) {
      const req = engine.pendingAsk;
      if (!req || req.seat !== 0) return;
      const act = btn.dataset.act;
      let ans = null;
      if (req.type === 'turn') {
        if (act === 'hu') ans = { action: 'hu' };
        else if (act === 'angang' || act === 'bugang') ans = { action: act, tile: Number(btn.dataset.tile) };
      } else if (req.type === 'claim' || req.type === 'rob') {
        ans = act;
      }
      if (ans == null) return;
      sfx.warm();
      sfx.tap();
      engine.answer(ans);
      return;
    }
    const tileEl = e.target.closest('#userHand .tile');
    if (tileEl) {
      const req = engine.pendingAsk;
      if (!req || req.type !== 'turn') return;
      const p = engine.players[0];
      if (tileEl.classList.contains('locked')) {
        toast(`必须先打出定缺的「${SUIT_NAMES[p.que]}」`);
        shakeHand();
        return;
      }
      if (!tileEl.classList.contains('playable') && !tileEl.classList.contains('must')) return;
      const t = Number(tileEl.dataset.tile);
      sfx.warm();
      if (engine.answer({ action: 'discard', tile: t })) sfx.tap();
      return;
    }
  }

  dom.overlayRoot.addEventListener('click', e => {
    const target = e.target.closest('[data-mj]');
    if (!target) {
      if (e.target && e.target.classList && e.target.classList.contains('overlay') && modal && modal.kind !== 'que') closeModal();
      return;
    }
    const act = target.dataset.mj;
    if (act === 'que') {
      if (!engine || !engine.pendingAsk || engine.pendingAsk.type !== 'que') return;
      sfx.warm();
      sfx.tap();
      const ok = engine.answer(Number(target.dataset.suit));
      if (ok && modal && modal.kind === 'que') closeModal();
    } else if (act === 'next-round') {
      sfx.tap();
      startRoundFromStore();
    } else if (act === 'view-table' || act === 'close-modal') {
      closeModal();
    } else if (act === 'reset-totals') {
      resetTotals();
    }
  });

  function setSpeed(next) {
    store.prefs.speed = next === 'fast' ? 'fast' : 'normal';
    if (engine) engine.speed = store.prefs.speed === 'fast' ? 0.4 : 1;
    saveStore();
    renderTopbar();
    postFrameState();
    toast(store.prefs.speed === 'fast' ? '电脑玩家行动加快' : '恢复正常节奏');
  }
  function setSound(on) {
    store.prefs.sound = !!on;
    sfx.setEnabled(store.prefs.sound);
    if (store.prefs.sound) { sfx.warm(); sfx.tap(); }
    saveStore();
    renderTopbar();
    postFrameState();
  }
  function toggleRules() {
    sfx.warm();
    sfx.tap();
    if (modal && modal.kind === 'rules') { closeModal(); return; }
    openModal('rules', rulesModalHTML());
  }
  function restartFromButton() {
    if (!engine) return;
    sfx.warm();
    sfx.tap();
    const wasEnded = !!lastSummary && engine.phase === 'ended';
    startRoundFromStore();
    toast(wasEnded ? '已开始新的一局' : '本局已重开，本局分数已回滚');
  }
  dom.btnSpeed.addEventListener('click', () => setSpeed(store.prefs.speed === 'fast' ? 'normal' : 'fast'));
  dom.btnSound.addEventListener('click', () => setSound(!store.prefs.sound));
  dom.btnRules.addEventListener('click', toggleRules);
  dom.btnSummary.addEventListener('click', () => {
    if (lastSummary) { sfx.tap(); openModal('result', resultModalHTML(lastSummary)); }
  });
  dom.btnRestart.addEventListener('click', restartFromButton);

  // 行舟内嵌面板顶栏按钮通过 postMessage 发指令进来（embed 模式下游戏自身顶栏隐藏）
  if (EMBED) {
    window.addEventListener('message', ev => {
      const data = ev.data;
      if (!data || data.type !== 'mj-cmd') return;
      if (data.cmd === 'query-state') postFrameState();
      else if (data.cmd === 'toggle-speed') setSpeed(store.prefs.speed === 'fast' ? 'normal' : 'fast');
      else if (data.cmd === 'toggle-sound') setSound(!store.prefs.sound);
      else if (data.cmd === 'rules') toggleRules();
      else if (data.cmd === 'restart') restartFromButton();
    });
  }
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && modal && modal.kind !== 'que') closeModal();
  });

  /* ================= 自适应缩放 ================= */

  function fitTable() {
    const w = dom.stage.clientWidth;
    const h = dom.stage.clientHeight;
    if (!w || !h) return;
    const scale = Math.min(w / (TABLE_W + 16), h / (TABLE_H + 16));
    dom.table.style.transform = `translate(-50%, -50%) scale(${scale.toFixed(4)})`;
  }
  window.addEventListener('resize', fitTable);

  /* ================= 启动 ================= */

  function init() {
    sfx.setEnabled(!!store.prefs.sound);
    dom.table.addEventListener('click', onTableClick);
    fitTable();
    requestAnimationFrame(fitTable);
    startRoundFromStore();
    postFrameState();
  }

  window.mjApp = {
    getEngine: () => engine,
    getStore: () => store,
    startRoundFromStore,
    resetTotals,
  };

  init();
})();
