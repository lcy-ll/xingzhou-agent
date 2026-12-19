/* 行舟麻将 · 对局引擎（四川麻将 · 血战到底）
 * 状态机：定缺 → 摸牌/出牌 → 响应(胡 > 杠 > 碰) → 血战到底（三家胡牌或牌墙摸完结束）
 * 人类玩家通过 pendingAsk / answer() 交互；autoHuman=true 时四家均由内置 AI 托管（用于测试与模拟）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./rules.js'), require('./ai.js'));
  else root.MJ = Object.assign(root.MJ || {}, factory(root.MJ, root.MJ));
})(typeof globalThis !== 'undefined' ? globalThis : this, function (R, AI) {
  'use strict';

  const ABORT = { aborted: true };
  const SEAT_META = [
    { name: '你', isHuman: true },
    { name: '船长', isHuman: false },
    { name: '导航员', isHuman: false },
    { name: '工程师', isHuman: false },
  ];
  const GANG_SCORE = { angang: 2, minggang: 2, bugang: 1 };
  const GANG_NAME = { angang: '暗杠', minggang: '明杠', bugang: '补杠' };

  class MahjongEngine {
    constructor(opts) {
      opts = opts || {};
      this.rng = opts.rng || Math.random;
      this.sleep = opts.sleep || (ms => new Promise(res => setTimeout(res, ms)));
      this.onUpdate = opts.onUpdate || function () {};
      this.onEvent = opts.onEvent || function () {};
      this.autoHuman = !!opts.autoHuman;
      this.speed = opts.speed != null ? opts.speed : 1;
      this.dealer = opts.dealer != null ? opts.dealer : 0;
      this.roundNo = opts.roundNo || 0;
      const totals = opts.totals || [0, 0, 0, 0];
      const names = Array.isArray(opts.names) ? opts.names : [];

      this.players = SEAT_META.map((m, i) => ({
        seat: i, name: (names[i] && String(names[i]).trim()) || m.name, isHuman: m.isHuman,
        hand: [], melds: [], discards: [],
        que: null, won: false, winInfo: null,
        total: Number(totals[i]) || 0, delta: 0, gangLog: [],
      }));

      this.wall = [];
      this.phase = 'idle';
      this.aborted = false;
      this.pendingAsk = null;
      this.pendingResolve = null;
      this.lastDiscard = null;
      this.lastDrawn = null;
      this.drawCtx = { afterKong: false, haidi: false };
      this.turnSeat = null;
      this.logs = [];
      this.winEvents = [];
      this.summary = null;
      this.totalsBefore = this.players.map(p => p.total);
      this._seq = 0;
      this._winOrder = 0;
      this._winEventId = 0;
    }

    /* ---------- 基础工具 ---------- */

    log(msg) {
      this.logs.push(msg);
      if (this.logs.length > 600) this.logs.splice(0, 200);
    }
    update() { this.onUpdate(this); }
    emit(type, payload) {
      const ev = Object.assign({ type: type }, payload || {});
      this.onEvent(ev, this);
    }
    pause(ms) {
      const wait = ms * this.speed;
      if (wait <= 0) {
        if (this.aborted) throw ABORT;
        return Promise.resolve();
      }
      return this.sleep(wait).then(() => { if (this.aborted) throw ABORT; });
    }
    sortHand(p) { p.hand.sort((a, b) => a - b); }
    removeFromHand(p, tile) {
      const i = p.hand.indexOf(tile);
      if (i < 0) throw new Error('手牌中没有该牌: ' + R.tileLabel(tile));
      p.hand.splice(i, 1);
    }
    removeLastDiscard(p, tile) {
      const i = p.discards.lastIndexOf(tile);
      if (i < 0) throw new Error('牌河中没有该牌: ' + R.tileLabel(tile));
      p.discards.splice(i, 1);
    }
    transfer(fromSeat, toSeat, amount) {
      if (!amount) return;
      const a = this.players[fromSeat], b = this.players[toSeat];
      a.delta -= amount; a.total -= amount;
      b.delta += amount; b.total += amount;
    }
    nextAliveAfter(seat) {
      for (let i = 1; i <= 4; i++) {
        const s = (seat + i) % 4;
        if (!this.players[s].won) return s;
      }
      return null;
    }
    checkRoundFinished() {
      // 血战到底：三家胡牌即结束；牌墙摸完则由下一次摸牌返回流局（碰后仍需先出牌）
      return this.players.filter(p => p.won).length >= 3;
    }

    /** 从 seat 的视角统计看不到的牌数（牌墙 + 其他玩家暗手牌里的未知牌） */
    visibleCounts(seat) {
      const seen = new Array(27).fill(0);
      for (const s of this.players) {
        for (const t of s.discards) seen[t]++;
        for (const m of s.melds) seen[m.tile] += (m.type === 'peng' ? 3 : 4);
        if (s.seat === seat) {
          for (const t of s.hand) seen[t]++;
        } else if (s.won) {
          for (const t of s.hand) seen[t]++;
          if (s.winInfo && !s.winInfo.selfDraw && s.winInfo.winTile != null) seen[s.winInfo.winTile]++;
        }
      }
      const unseen = new Array(27).fill(0);
      for (let t = 0; t < 27; t++) unseen[t] = Math.max(0, 4 - seen[t]);
      return unseen;
    }

    /* ---------- 人类交互 ---------- */

    askHuman(req) {
      return new Promise(resolve => {
        if (this.aborted) { resolve(null); return; }
        this.pendingAsk = req;
        this.pendingResolve = resolve;
        this.emit('ask', { request: req });
        this.update();
      });
    }
    answer(value) {
      if (!this.pendingResolve) return false;
      const resolve = this.pendingResolve;
      this.pendingResolve = null;
      this.pendingAsk = null;
      resolve(value);
      return true;
    }
    abort() {
      if (this.aborted) return;
      this.aborted = true;
      if (this.pendingResolve) {
        const resolve = this.pendingResolve;
        this.pendingResolve = null;
        this.pendingAsk = null;
        resolve(null);
      }
    }

    /* ---------- 发牌 ---------- */

    newRound(opts) {
      opts = opts || {};
      this.aborted = false;
      this.pendingAsk = null;
      this.pendingResolve = null;
      this.roundNo++;
      this.totalsBefore = this.players.map(p => p.total);
      for (const p of this.players) {
        p.hand = []; p.melds = []; p.discards = [];
        p.que = null; p.won = false; p.winInfo = null; p.delta = 0; p.gangLog = [];
      }
      const deck = opts.deck ? opts.deck.slice() : R.shuffle(R.makeDeck(), this.rng);
      for (let k = 0; k < 13; k++) {
        for (let s = 0; s < 4; s++) this.players[s].hand.push(deck.pop());
      }
      for (const p of this.players) this.sortHand(p);
      // 庄家第 14 张先放在手牌末尾（视为“摸到的牌”），第一次出牌后再整手排序
      this.players[this.dealer].hand.push(deck.pop());
      this.wall = deck;
      this.phase = 'que';
      this.lastDiscard = null;
      this.lastDrawn = null;
      this.drawCtx = { afterKong: false, haidi: false };
      this.turnSeat = this.dealer;
      this.summary = null;
      this.winEvents = [];
      this.logs = [];
      this._seq = 0;
      this._winOrder = 0;
      this._winEventId = 0;
      this.log(`第 ${this.roundNo} 局开始，庄家：${this.players[this.dealer].name}`);
      this.update();
      return this;
    }

    /* ---------- 定缺 ---------- */

    async phaseQue() {
      this.phase = 'que';
      const humanSeat = this.autoHuman ? -1 : this.players.findIndex(p => p.isHuman);
      const choices = this.players.map(p => (p.isHuman && !this.autoHuman) ? null : AI.chooseQue(R.countsOf(p.hand), this.rng));
      this.update();

      if (humanSeat >= 0) {
        let choice = null;
        while (choice === null) {
          const c = await this.askHuman({ type: 'que', seat: humanSeat });
          if (c === null || this.aborted) throw ABORT;
          if (Number.isInteger(c) && c >= 0 && c <= 2) choice = c;
          else this.log('无效的定缺选择');
        }
        choices[humanSeat] = choice;
      }
      for (let s = 0; s < 4; s++) this.players[s].que = choices[s];

      for (let s = 0; s < 4; s++) {
        const p = this.players[s];
        const isHuman = p.isHuman && !this.autoHuman;
        this.emit('callout', { seat: s, text: '缺' + R.SUIT_NAMES[p.que], kind: 'que' });
        this.log(`${p.name} 定缺：${R.SUIT_NAMES[p.que]}`);
        this.update();
        if (isHuman) continue;
        await this.pause(240);
      }
      this.emit('queDone', {});
    }

    /* ---------- 一局主流程 ---------- */

    async playRound() {
      try {
        if (this.phase === 'idle' || this.summary) return null;
        await this.phaseQue();
        this.phase = 'play';
        let turn = { seat: this.dealer, mode: 'hand' }; // 庄家起手 14 张，直接出牌
        while (!this.aborted) {
          this.phase = 'play';
          this.turnSeat = turn.seat;
          const res = await this.runTurn(turn);
          if (this.aborted) throw ABORT;
          let nextTurn = null;
          if (res.type === 'liuju') {
            this.finishRound('流局');
            break;
          }
          if (res.type === 'discarded') {
            const claim = await this.resolveDiscard(res.seat, res.tile);
            if (this.aborted) throw ABORT;
            nextTurn = claim.nextTurn || null;
          } else if (res.type === 'selfWin') {
            nextTurn = { seat: this.nextAliveAfter(res.seat), mode: 'draw' };
          } else if (res.type === 'robbed') {
            nextTurn = { seat: this.nextAliveAfter(res.seat), mode: 'draw' };
          }
          if (this.checkRoundFinished()) { this.finishRound('本局结束'); break; }
          if (!nextTurn || nextTurn.seat == null) { this.finishRound('本局结束'); break; }
          turn = nextTurn;
        }
        if (this.aborted) throw ABORT;
        return this.summary;
      } catch (e) {
        if (e === ABORT) return null;
        throw e;
      }
    }

    /* ---------- 单个玩家回合（摸牌 / 杠后补牌 / 碰后出牌 / 起手出牌） ---------- */

    async runTurn(turn) {
      const seat = turn.seat;
      const p = this.players[seat];
      let mode = turn.mode; // 'draw' | 'kongDraw' | 'hand' | 'discard'

      while (true) {
        this.turnSeat = seat;
        if (mode === 'draw' || mode === 'kongDraw') {
          if (this.wall.length === 0) return { type: 'liuju' };
          const t = this.wall.pop();
          // 摸到的牌先放在手牌最右侧（不参与排序），出牌后再整手重排
          this.sortHand(p);
          p.hand.push(t);
          this.lastDrawn = { seat: seat, tile: t };
          this.drawCtx = { afterKong: mode === 'kongDraw', haidi: this.wall.length === 0 };
          this.log(`${p.name} 摸牌${this.drawCtx.afterKong ? '（杠后补牌）' : ''}`);
          this.emit('draw', { seat: seat, tile: this.drawCtx.afterKong ? null : t, afterKong: this.drawCtx.afterKong, haidi: this.drawCtx.haidi });
          this.update();
          await this.pause(this.drawCtx.afterKong ? 320 : 200);
        } else if (mode === 'hand') {
          this.drawCtx = { afterKong: false, haidi: false };
          this.lastDrawn = null;
          this.update();
        }
        // 出牌决策（可连续暗杠/补杠）
        while (true) {
          const counts = R.countsOf(p.hand);
          const queCount = R.countSuit(counts, p.que);
          const isAct = mode !== 'discard';
          const canHu = isAct && queCount === 0 && R.checkWin(counts, p.melds.length).win;
          const canKong = isAct && this.wall.length > 0;
          const anGangs = [];
          const buGangs = [];
          if (canKong) {
            for (let t = 0; t < 27; t++) {
              if (counts[t] === 4 && R.suitOf(t) !== p.que) anGangs.push(t);
              if (counts[t] >= 1 && R.suitOf(t) !== p.que && p.melds.some(m => m.type === 'peng' && m.tile === t)) buGangs.push(t);
            }
          }
          const req = {
            type: 'turn', seat: seat, mode: isAct ? 'act' : 'discard', canHu: canHu,
            anGangs: anGangs, buGangs: buGangs, mustQue: queCount > 0, queSuit: p.que,
          };

          let choice;
          if (p.isHuman && !this.autoHuman) {
            choice = await this.askHuman(req);
            if (choice === null || this.aborted) throw ABORT;
          } else {
            await this.pause(150 + Math.floor(this.rng() * 140));
            choice = this.aiTurnChoice(seat, req, counts);
          }

          const act = this.normalizeTurnChoice(p, req, choice);
          if (act.error) {
            if (p.isHuman && !this.autoHuman) { this.log('无效操作：' + act.error); continue; }
            throw new Error('AI 产生非法操作：' + act.error);
          }

          if (act.action === 'hu') {
            const tile = this.lastDrawn ? this.lastDrawn.tile : null;
            await this.applyWin(seat, tile, { selfDraw: true });
            return { type: 'selfWin', seat: seat };
          }

          if (act.action === 'angang') {
            const t = act.tile;
            for (let k = 0; k < 4; k++) this.removeFromHand(p, t);
            p.melds.push({ type: 'angang', tile: t, from: seat });
            this.lastDrawn = null;
            this.emit('callout', { seat: seat, text: '暗杠', kind: 'gang' });
            this.log(`${p.name} 暗杠 ${R.tileLabel(t)}`);
            this.payGang(seat, 'angang', t, null);
            this.update();
            await this.pause(480);
            mode = 'kongDraw';
            break;
          }

          if (act.action === 'bugang') {
            const t = act.tile;
            const robbers = this.findRobbers(seat, t);
            const claims = await this.collectRobberClaims(seat, t, robbers);
            if (claims.length > 0) {
              this.removeFromHand(p, t);
              this.sortHand(p); // 被抢杠后手牌回到有序状态
              this.lastDrawn = null;
              const eventId = ++this._winEventId;
              for (const rs of claims) {
                await this.applyWin(rs, t, { selfDraw: false, from: seat, qiangGang: true, eventId: eventId });
              }
              return { type: 'robbed', seat: seat };
            }
            this.removeFromHand(p, t);
            const meld = p.melds.find(m => m.type === 'peng' && m.tile === t);
            meld.type = 'bugang';
            this.lastDrawn = null;
            this.emit('callout', { seat: seat, text: '补杠', kind: 'gang' });
            this.log(`${p.name} 补杠 ${R.tileLabel(t)}`);
            this.payGang(seat, 'bugang', t, null);
            this.update();
            await this.pause(480);
            mode = 'kongDraw';
            break;
          }

          if (act.action === 'discard') {
            const t = act.tile;
            this.removeFromHand(p, t);
            this.sortHand(p);
            p.discards.push(t);
            this._seq++;
            this.lastDiscard = { seat: seat, tile: t, seq: this._seq };
            this.lastDrawn = null;
            this.log(`${p.name} 打出 ${R.tileLabel(t)}`);
            this.emit('discard', { seat: seat, tile: t });
            this.update();
            await this.pause(300);
            return { type: 'discarded', seat: seat, tile: t };
          }
        }
        // 杠后回到外层循环补牌
      }
    }

    aiTurnChoice(seat, req, counts) {
      const p = this.players[seat];
      if (req.canHu) return { action: 'hu' };
      for (const t of req.anGangs) {
        if (AI.shouldAnGang(counts, p.melds, p.que, t)) return { action: 'angang', tile: t };
      }
      for (const t of req.buGangs) {
        if (AI.shouldBuGang(counts, p.melds, p.que, t)) return { action: 'bugang', tile: t };
      }
      const pick = AI.chooseDiscard(counts, p.melds, p.que, this.visibleCounts(seat), this.rng);
      return { action: 'discard', tile: pick.tile };
    }

    normalizeTurnChoice(p, req, choice) {
      if (!choice || typeof choice !== 'object') return { error: '空操作' };
      const counts = R.countsOf(p.hand);
      const queCount = R.countSuit(counts, p.que);
      if (choice.action === 'hu') {
        if (!req.canHu) return { error: '当前不能胡牌' };
        return { action: 'hu' };
      }
      if (choice.action === 'angang') {
        if (!req.anGangs.includes(choice.tile)) return { error: '不能暗杠该牌' };
        return { action: 'angang', tile: choice.tile };
      }
      if (choice.action === 'bugang') {
        if (!req.buGangs.includes(choice.tile)) return { error: '不能补杠该牌' };
        return { action: 'bugang', tile: choice.tile };
      }
      if (choice.action === 'discard') {
        const t = choice.tile;
        if (!Number.isInteger(t) || counts[t] <= 0) return { error: '手中没有这张牌' };
        if (queCount > 0 && R.suitOf(t) !== p.que) return { error: '必须先打出定缺花色的牌' };
        return { action: 'discard', tile: t };
      }
      return { error: '未知操作' };
    }

    /* ---------- 抢杠 ---------- */

    findRobbers(kongSeat, tile) {
      const res = [];
      for (let i = 1; i < 4; i++) {
        const s = (kongSeat + i) % 4;
        const p = this.players[s];
        if (p.won) continue;
        if (R.suitOf(tile) === p.que) continue;
        const counts = R.countsOf(p.hand);
        if (R.countSuit(counts, p.que) > 0) continue; // 缺牌未打完不能胡
        counts[tile]++;
        if (R.checkWin(counts, p.melds.length).win) res.push({ seat: s, canHu: true });
      }
      return res;
    }

    async collectRobberClaims(kongSeat, tile, robbers) {
      const claims = [];
      for (const r of robbers) {
        const p = this.players[r.seat];
        if (p.isHuman && !this.autoHuman) {
          let ok = null;
          while (ok === null) {
            const c = await this.askHuman({ type: 'rob', seat: r.seat, tile: tile, from: kongSeat, canHu: true });
            if (c === null || this.aborted) throw ABORT;
            if (c === 'pass') ok = false;
            else if (c === 'hu' || (c && c.action === 'hu')) ok = true;
            else this.log('无效的抢杠响应');
          }
          if (ok) claims.push(r.seat);
        } else {
          await this.pause(360);
          claims.push(r.seat); // 能抢必抢
        }
      }
      return claims;
    }

    /* ---------- 出牌后的响应结算：胡 > 杠 > 碰 ---------- */

    async resolveDiscard(fromSeat, tile) {
      this.phase = 'claim';
      this.turnSeat = fromSeat;
      const from = this.players[fromSeat];
      const eligible = [];
      for (let i = 1; i < 4; i++) {
        const s = (fromSeat + i) % 4;
        const p = this.players[s];
        if (p.won) continue;
        if (R.suitOf(tile) === p.que) continue; // 缺门牌不能碰、杠、胡
        const counts = R.countsOf(p.hand);
        const own = counts[tile] || 0;
        let canHu = false;
        if (R.countSuit(counts, p.que) === 0) {
          counts[tile]++;
          canHu = R.checkWin(counts, p.melds.length).win;
          counts[tile]--;
        }
        const canGang = own >= 3 && this.wall.length > 0;
        const canPeng = own >= 2;
        if (canHu || canGang || canPeng) eligible.push({ seat: s, canHu: canHu, canGang: canGang, canPeng: canPeng });
      }

      const decisions = new Map();
      for (const e of eligible) {
        const p = this.players[e.seat];
        if (p.isHuman && !this.autoHuman) {
          let decided = null;
          while (decided === null) {
            const c = await this.askHuman({ type: 'claim', seat: e.seat, tile: tile, from: fromSeat, canHu: e.canHu, canGang: e.canGang, canPeng: e.canPeng });
            if (c === null || this.aborted) throw ABORT;
            if (c === 'pass') decided = 'pass';
            else if (c === 'hu' && e.canHu) decided = 'hu';
            else if (c === 'gang' && e.canGang) decided = 'gang';
            else if (c === 'peng' && e.canPeng) decided = 'peng';
            else this.log('无效的响应');
          }
          decisions.set(e.seat, decided);
        } else {
          let d = 'pass';
          const counts = R.countsOf(p.hand);
          if (e.canHu) d = 'hu';
          else if (e.canGang && AI.shouldGangMing(counts, p.melds, p.que, tile)) d = 'gang';
          else if (e.canPeng && AI.shouldPeng(counts, p.melds, p.que, tile)) d = 'peng';
          if (d !== 'pass') await this.pause(240);
          decisions.set(e.seat, d);
        }
      }

      const hurrers = eligible.filter(e => decisions.get(e.seat) === 'hu').map(e => e.seat);
      if (hurrers.length > 0) {
        this.removeLastDiscard(from, tile);
        this.lastDiscard = null;
        const eventId = ++this._winEventId;
        for (const s of hurrers) {
          await this.applyWin(s, tile, { selfDraw: false, from: fromSeat, eventId: eventId });
        }
        return { nextTurn: { seat: this.nextAliveAfter(fromSeat), mode: 'draw' } };
      }

      const ganger = eligible.find(e => decisions.get(e.seat) === 'gang');
      if (ganger) {
        const p = this.players[ganger.seat];
        for (let k = 0; k < 3; k++) this.removeFromHand(p, tile);
        this.removeLastDiscard(from, tile);
        this.lastDiscard = null;
        p.melds.push({ type: 'minggang', tile: tile, from: fromSeat });
        this.emit('callout', { seat: p.seat, text: '杠', kind: 'gang' });
        this.log(`${p.name} 杠 ${R.tileLabel(tile)}（${from.name} 点杠）`);
        this.payGang(p.seat, 'minggang', tile, fromSeat);
        this.update();
        await this.pause(480);
        return { nextTurn: { seat: p.seat, mode: 'kongDraw' } };
      }

      const penger = eligible.find(e => decisions.get(e.seat) === 'peng');
      if (penger) {
        const p = this.players[penger.seat];
        for (let k = 0; k < 2; k++) this.removeFromHand(p, tile);
        this.removeLastDiscard(from, tile);
        this.lastDiscard = null;
        p.melds.push({ type: 'peng', tile: tile, from: fromSeat });
        this.emit('callout', { seat: p.seat, text: '碰', kind: 'peng' });
        this.log(`${p.name} 碰 ${R.tileLabel(tile)}（${from.name} 打出）`);
        this.update();
        await this.pause(480);
        return { nextTurn: { seat: p.seat, mode: 'discard' } };
      }

      return { nextTurn: { seat: this.nextAliveAfter(fromSeat), mode: 'draw' } };
    }

    /* ---------- 胡牌与算分 ---------- */

    async applyWin(seat, tile, opts) {
      opts = opts || {};
      const p = this.players[seat];
      if (p.won) return null;
      const selfDraw = !!opts.selfDraw;
      const fromSeat = opts.from != null ? opts.from : null;
      const counts = R.countsOf(p.hand);
      if (!selfDraw) counts[tile] += 1; // 点炮/抢杠：胡的那张牌不在暗手里
      const ev = R.evaluateWin(counts, p.melds, {
        selfDraw: selfDraw,
        afterKong: selfDraw ? this.drawCtx.afterKong : false,
        haidi: selfDraw ? this.drawCtx.haidi : false,
        qiangGang: !!opts.qiangGang,
      });
      const winTile = selfDraw ? (tile != null ? tile : (this.lastDrawn ? this.lastDrawn.tile : null)) : tile;
      const eventId = opts.eventId || (++this._winEventId);
      const info = {
        seat: seat, winTile: winTile, selfDraw: selfDraw, from: fromSeat,
        qiangGang: !!opts.qiangGang, patterns: ev.patterns, fan: ev.fan, rawFan: ev.rawFan,
        capped: ev.capped, score: ev.score, order: ++this._winOrder, eventId: eventId, payers: [],
      };
      p.won = true;
      p.winInfo = info;
      this.winEvents.push({ eventId: eventId, seat: seat, tile: winTile, selfDraw: selfDraw, from: fromSeat });

      if (selfDraw) {
        for (let s = 0; s < 4; s++) {
          if (s === seat) continue;
          if (this.players[s].won) continue;
          this.transfer(s, seat, ev.score);
          info.payers.push({ seat: s, amount: ev.score });
        }
      } else if (fromSeat != null) {
        if (!this.players[fromSeat].won) {
          this.transfer(fromSeat, seat, ev.score);
          info.payers.push({ seat: fromSeat, amount: ev.score });
        }
      }

      const calloutText = selfDraw
        ? (this.drawCtx.afterKong ? '杠上开花' : '自摸')
        : (opts.qiangGang ? '抢杠胡' : '胡');
      const patText = ev.patterns.length ? ev.patterns.map(x => x.name + ' ' + x.fan + '番').join('、') : '平胡';
      this.log(`${p.name} ${calloutText} ${winTile != null ? R.tileLabel(winTile) : ''}：${patText}，共 ${ev.fan} 番 ${ev.score} 分`);
      this.emit('callout', { seat: seat, text: calloutText, kind: 'hu' });
      this.emit('win', { seat: seat, info: info });
      this.update();
      await this.pause(820);
      return info;
    }

    payGang(seat, type, tile, fromSeat) {
      const p = this.players[seat];
      const per = GANG_SCORE[type] || 0;
      let payers;
      if (type === 'minggang') payers = [fromSeat];
      else payers = [0, 1, 2, 3].filter(s => s !== seat && !this.players[s].won);
      const paid = [];
      for (const s of payers) {
        if (s == null || s === seat) continue;
        if (this.players[s].won) continue;
        this.transfer(s, seat, per);
        paid.push({ seat: s, amount: per });
      }
      p.gangLog.push({ type: type, tile: tile, per: per, payers: paid.map(x => x.seat) });
      this.log(`${p.name} ${GANG_NAME[type] || type} ${R.tileLabel(tile)}，收 ${paid.length * per} 分`);
      this.emit('gang', { seat: seat, gangType: type, tile: tile, per: per, payers: paid });
    }

    /* ---------- 结束结算 ---------- */

    finishRound(reason) {
      const wonCount = this.players.filter(p => p.won).length;
      let title;
      if (wonCount >= 3) title = '血战到底 · 三家和牌';
      else if (this.wall.length === 0) title = wonCount > 0 ? '牌墙摸完 · 本局结束' : '流局 · 牌墙摸完';
      else title = reason || '本局结束';
      this.phase = 'ended';
      this.pendingAsk = null;
      this.pendingResolve = null;
      this.turnSeat = null;
      this.summary = {
        roundNo: this.roundNo,
        title: title,
        dealer: this.dealer,
        nextDealer: this.players[this.dealer].won ? this.dealer : (this.dealer + 1) % 4,
        wallLeft: this.wall.length,
        winCount: wonCount,
        players: this.players.map(p => ({
          seat: p.seat, name: p.name, isHuman: p.isHuman, que: p.que,
          won: p.won, winInfo: p.winInfo,
          delta: p.delta, total: p.total,
          hand: p.hand.slice(),
          melds: p.melds.map(m => Object.assign({}, m)),
          discards: p.discards.slice(),
          gangLog: p.gangLog.map(g => Object.assign({}, g)),
        })),
      };
      this.emit('roundEnd', { summary: this.summary });
      this.log(`本局结束：${title}`);
      this.update();
      return this.summary;
    }
  }

  return {
    MahjongEngine: MahjongEngine,
    SEAT_META: SEAT_META,
    GANG_SCORE: GANG_SCORE,
  };
});
