'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../js/rules.js');
const { MahjongEngine } = require('../js/engine.js');

const SUIT_BASE = { w: 0, t: 9, s: 18 };
function T(code) { return SUIT_BASE[code[0]] + Number(code[1]) - 1; }
function hand(str) { return str.trim().split(/\s+/).map(T); }

function rng32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function validateState(eng, where) {
  let physical = eng.wall.length;
  let virtual = 0;
  const groups = new Map();
  for (const w of eng.winEvents) groups.set(w.eventId, (groups.get(w.eventId) || 0) + 1);
  let extras = 0;
  groups.forEach(k => { extras += k - 1; });

  for (const p of eng.players) {
    const meldTiles = p.melds.reduce((a, m) => a + (m.type === 'peng' ? 3 : 4), 0);
    physical += p.hand.length + meldTiles + p.discards.length;
    assert.ok(p.hand.length <= 14 - 3 * p.melds.length, `${where}: 玩家${p.seat} 手牌过多 ${p.hand.length} / 副露 ${p.melds.length}`);
    assert.ok(p.hand.length >= 0);
    for (const t of p.hand) assert.ok(Number.isInteger(t) && t >= 0 && t < 27);
    for (const m of p.melds) {
      assert.ok(m.type === 'peng' || m.type === 'minggang' || m.type === 'angang' || m.type === 'bugang');
      assert.notEqual(R.suitOf(m.tile), p.que, `${where}: 玩家${p.seat} 副露含缺门牌`);
    }
    // 单个玩家拥有的同种牌不超过 4 张
    const owned = R.countsOf(p.hand.concat(p.discards));
    for (const m of p.melds) owned[m.tile] += (m.type === 'peng' ? 3 : 4);
    for (let t = 0; t < 27; t++) assert.ok(owned[t] <= 4, `${where}: 玩家${p.seat} ${R.tileLabel(t)} 超过 4 张 (${owned[t]})`);
    if (p.won) {
      const info = p.winInfo;
      assert.ok(info && info.winInfo !== null);
      const counts = R.countsOf(p.hand);
      if (!info.selfDraw) {
        assert.ok(info.winTile != null);
        counts[info.winTile]++;
        virtual++;
      }
      assert.equal(R.countSuit(counts, p.que), 0, `${where}: 玩家${p.seat} 胡牌手牌仍含缺门牌`);
      assert.ok(R.checkWin(counts, p.melds.length).win, `${where}: 玩家${p.seat} 胡牌不成立`);
      assert.ok(info.fan >= 0 && info.score === Math.pow(2, info.fan));
      assert.ok(info.payers && info.payers.length > 0);
    }
  }
  assert.equal(physical + virtual, 108 + extras, `${where}: 牌张守恒被破坏 physical=${physical} virtual=${virtual} extras=${extras} wall=${eng.wall.length}`);
  const deltaSum = eng.players.reduce((a, p) => a + p.delta, 0);
  assert.equal(deltaSum, 0, `${where}: 分数非零和 ${deltaSum}`);
  const totalSum = eng.players.reduce((a, p) => a + p.total, 0);
  const beforeSum = eng.totalsBefore.reduce((a, b) => a + b, 0);
  assert.equal(totalSum, beforeSum, `${where}: 总分不等于局前总分`);
}

function setupScenario(eng, spec) {
  eng.newRound();
  eng.phase = 'play';
  eng.lastDiscard = null;
  eng.lastDrawn = null;
  eng.drawCtx = { afterKong: false, haidi: false };
  eng.turnSeat = null;
  eng.winEvents = [];
  eng._winEventId = 0;
  eng._winOrder = 0;
  eng._seq = 0;
  for (let s = 0; s < 4; s++) {
    const p = eng.players[s];
    p.hand = (spec.hands[s] || []).slice().sort((a, b) => a - b);
    p.melds = (spec.melds && spec.melds[s]) ? spec.melds[s].map(m => Object.assign({}, m)) : [];
    p.discards = (spec.discards && spec.discards[s] ? spec.discards[s] : []).slice();
    p.que = spec.que[s];
    p.won = false;
    p.winInfo = null;
    p.delta = 0;
    p.total = 0;
    p.gangLog = [];
  }
  eng.totalsBefore = [0, 0, 0, 0];
  // 把牌墙补齐到 108 张（补牌放在牌墙底部，spec.wall 保持在顶部）
  let used = 0;
  for (const p of eng.players) used += p.hand.length + p.melds.reduce((a, m) => a + (m.type === 'peng' ? 3 : 4), 0) + p.discards.length;
  const top = (spec.wall || []).slice();
  if (spec.noPad) { eng.wall = top; return; }
  const padLen = 108 - used - top.length;
  if (padLen < 0) throw new Error('场景牌数超过 108');
  eng.wall = new Array(padLen).fill(0).concat(top);
}

test('整局托管模拟：大量对局下规则与守恒不变量成立', async () => {
  const t0 = Date.now();
  const stats = { rounds: 0, selfDraw: 0, pointWin: 0, rob: 0, peng: 0, gang: 0, multiWin: 0, liuju: 0, maxWin: 0 };
  const eng = new MahjongEngine({ rng: rng32(20261219), sleep: async () => {}, autoHuman: true, totals: [0, 0, 0, 0] });
  const ROUNDS = 240;
  eng.onUpdate = (e) => validateState(e, 'update');
  eng.onEvent = (ev) => {
    if (ev.type === 'callout') {
      if (ev.text === '碰') stats.peng++;
      else if (ev.text === '杠' || ev.text === '暗杠' || ev.text === '补杠') stats.gang++;
      else if (ev.text === '抢杠胡') stats.rob++;
    }
    if (ev.type === 'win') {
      if (ev.info.selfDraw) stats.selfDraw++; else stats.pointWin++;
    }
  };
  for (let i = 0; i < ROUNDS; i++) {
    if (i > 0) eng.dealer = eng.summary.nextDealer;
    eng.newRound();
    const before = eng.players.map(p => p.total);
    const summary = await eng.playRound();
    assert.ok(summary, 'summary 应存在');
    stats.rounds++;
    // 结束条件
    const wonCount = summary.players.filter(p => p.won).length;
    assert.ok(wonCount >= 3 || summary.wallLeft === 0, `结束条件异常 won=${wonCount} wallLeft=${summary.wallLeft}`);
    assert.equal(summary.winCount, wonCount);
    if (wonCount === 0) stats.liuju++;
    stats.maxWin = Math.max(stats.maxWin, wonCount);
    // 未胡手牌应为 13 - 3 * 副露数
    for (const p of summary.players) {
      if (!p.won) {
        assert.equal(p.hand.length, 13 - 3 * p.melds.length, `未胡玩家手牌数异常 seat=${p.seat}`);
      }
      assert.equal(Math.round(p.total), before[p.seat] + p.delta, '累计分与局前分+本局分一致');
      assert.equal(p.total, eng.players[p.seat].total);
      if (p.won) {
        const info = p.winInfo;
        assert.ok(info.fan > 0 || info.selfDraw === false);
        assert.ok(info.score >= 1);
        if (!info.selfDraw) assert.notEqual(info.from, null);
        // 缺一门
        const counts = R.countsOf(p.hand);
        if (!info.selfDraw) counts[info.winTile]++;
        assert.equal(R.countSuit(counts, p.que), 0);
        assert.ok(R.checkWin(counts, p.melds.length).win);
      }
    }
    // 一炮多响统计
    const byEvent = new Map();
    for (const w of eng.winEvents) if (!w.selfDraw) byEvent.set(w.eventId, (byEvent.get(w.eventId) || 0) + 1);
    byEvent.forEach(k => { if (k >= 2) stats.multiWin++; });
    // 庄家轮转：庄家胡牌连庄，否则下家坐庄
    assert.equal(summary.nextDealer, eng.players[eng.dealer].won ? eng.dealer : (eng.dealer + 1) % 4);
    assert.equal(eng.phase, 'ended');
    assert.equal(eng.pendingAsk, null);
  }
  const totalSum = eng.players.reduce((a, p) => a + p.total, 0);
  assert.equal(totalSum, 0, '多局累计分应始终零和');

  const elapsed = Date.now() - t0;
  console.log('   模拟统计:', JSON.stringify(stats), `耗时 ${elapsed}ms`);
  assert.equal(stats.rounds, ROUNDS);
  assert.ok(stats.selfDraw > 0, '应出现自摸');
  assert.ok(stats.pointWin > 0, '应出现点炮胡');
  assert.ok(stats.peng > 0, '应出现碰');
  assert.ok(stats.gang > 0, '应出现杠');
  assert.ok(stats.liuju > 0, '应出现流局/牌墙摸完');
  assert.ok(elapsed < 60000, '模拟耗时过长');
});

test('一炮多响（双响）：两家同时胡同一张，各算各的分', async () => {
  const eng = new MahjongEngine({ rng: rng32(11), sleep: async () => {}, autoHuman: true, totals: [0, 0, 0, 0] });
  const waitT9 = hand('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9'); // 听 t9 单吊
  setupScenario(eng, {
    que: [2, 2, 2, 2],
    hands: [
      hand('w1 w4 w7 t1 t4 t6 t8 w2 w5 w8 t2 t5 t9'), // 庄家：打出 t9
      waitT9.slice(),
      waitT9.slice(),
      hand('w1 w1 w3 w4 w5 w6 t1 t2 t3 t7 t8 s1 s2'), // 有缺牌，不参与
    ],
    wall: [T('s1'), T('s2'), T('s3'), T('s4')],
  });
  const p0 = eng.players[0];
  p0.hand.splice(p0.hand.indexOf(T('t9')), 1);
  p0.discards.push(T('t9'));
  eng._seq = 1;
  eng.lastDiscard = { seat: 0, tile: T('t9'), seq: 1 };
  eng.update();
  validateState(eng, '一炮多响-出牌后');

  const claim = await eng.resolveDiscard(0, T('t9'));
  validateState(eng, '一炮多响-结算后');

  const p1 = eng.players[1], p2 = eng.players[2], p3 = eng.players[3];
  assert.equal(p1.won, true);
  assert.equal(p2.won, true);
  assert.equal(p3.won, false);
  assert.equal(p0.won, false);
  assert.equal(p1.winInfo.selfDraw, false);
  assert.equal(p1.winInfo.from, 0);
  assert.equal(p1.winInfo.winTile, T('t9'));
  assert.equal(p1.winInfo.fan, 0);
  assert.equal(p1.winInfo.score, 1);
  assert.equal(p2.winInfo.score, 1);
  assert.equal(p1.winInfo.eventId, p2.winInfo.eventId);
  assert.deepEqual([p0.delta, p1.delta, p2.delta, p3.delta], [-2, 1, 1, 0]);
  assert.equal(p0.discards.length, 0, '被胡的牌从牌河移除');
  assert.equal(p1.hand.length, 13, '点炮胡的牌不放进暗手牌数组');
  assert.equal(claim.nextTurn.seat, 3, '两家胡牌后轮到下一个未胡玩家');
  assert.equal(claim.nextTurn.mode, 'draw');
  assert.equal(eng.checkRoundFinished(), false);
});

test('补杠被抢杠胡：杠不成立、抢杠者收分并加抢杠胡番', async () => {
  const eng = new MahjongEngine({ rng: rng32(12), sleep: async () => {}, autoHuman: true, totals: [0, 0, 0, 0] });
  setupScenario(eng, {
    que: [2, 2, 2, 0],
    hands: [
      hand('t1 t1 t2 t2 t3 t3 t4 t4 t5 t5 t6 t6 t7'), // 筒子，不胡 t9
      hand('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9'), // 听 t9
      hand('w1 w1 w2 w2 w3 w3 w4 w4 w5 w5 w6 w6 w7'), // 七对听 w7
      hand('t9 t1 t2 t3 t4 t5 s1 s2 s3 s4 s5'), // 碰了 t9 又摸回 t9，准备补杠
    ],
    melds: [[], [], [], [{ type: 'peng', tile: T('t9'), from: 1 }]],
    wall: [T('s1'), T('s2'), T('s9'), T('w5')],
  });
  validateState(eng, '抢杠-初始');
  const wallBefore = eng.wall.length;

  const res = await eng.runTurn({ seat: 3, mode: 'hand' });
  validateState(eng, '抢杠-结算后');

  assert.equal(res.type, 'robbed');
  assert.equal(res.seat, 3);
  const p0 = eng.players[0], p1 = eng.players[1], p2 = eng.players[2], p3 = eng.players[3];
  assert.equal(p1.won, true);
  assert.equal(p1.winInfo.qiangGang, true);
  assert.equal(p1.winInfo.selfDraw, false);
  assert.equal(p1.winInfo.from, 3);
  assert.equal(p1.winInfo.winTile, T('t9'));
  assert.ok(p1.winInfo.patterns.some(p => p.name === '抢杠胡'));
  assert.equal(p1.winInfo.fan, 1);
  assert.equal(p1.winInfo.score, 2);
  assert.deepEqual([p0.delta, p1.delta, p2.delta, p3.delta], [0, 2, 0, -2]);
  assert.equal(p2.won, false, '七对听 w7，不能胡 t9');
  assert.equal(p3.won, false);
  assert.equal(p3.melds.length, 1);
  assert.equal(p3.melds[0].type, 'peng', '被抢杠后碰仍是碰，没有变成杠');
  assert.equal(p3.hand.length, 10, '被抢走的那张牌从手里移除');
  assert.equal(p3.hand.includes(T('t9')), false);
  assert.ok(p3.hand.every((v, i) => i === 0 || p3.hand[i - 1] <= v), '被抢杠后手牌应恢复有序');
  assert.equal(eng.wall.length, wallBefore, '没有补牌（抢杠发生在补杠之前）');
  assert.equal(eng.nextAliveAfter(3), 0);
});

test('暗杠 + 杠上开花：杠分与自摸分一并结算，带根加番', async () => {
  const eng = new MahjongEngine({ rng: rng32(13), sleep: async () => {}, autoHuman: true, totals: [0, 0, 0, 0] });
  setupScenario(eng, {
    que: [0, 0, 2, 0],
    hands: [
      hand('t1 t2 t3 t4 t4 t6 t7 t8 s1 s2 s3 s4 s5'),
      hand('t1 t1 t2 t2 t3 t3 t4 t4 t5 t5 t6 t6 t7'),
      hand('w1 w1 w1 w1 w3 w4 w5 w6 w7 w8 t1 t2 t3 t9'), // 14 张，庄家位之外多持一张（模拟已摸牌）
      hand('t9 t9 s1 s2 s3 s4 s5 s6 s7 s8 s9 w1 w2'),
    ],
    wall: [T('s5'), T('s6'), T('s7'), T('s8'), T('t9')], // 牌墙顶（最后一个 pop 出来）是 t9
  });
  validateState(eng, '暗杠-初始');
  const p2 = eng.players[2];
  const wallBefore = eng.wall.length;

  const res = await eng.runTurn({ seat: 2, mode: 'hand' });
  validateState(eng, '暗杠-结算后');

  assert.equal(res.type, 'selfWin');
  assert.equal(p2.won, true);
  assert.equal(p2.melds.length, 1);
  assert.equal(p2.melds[0].type, 'angang');
  assert.equal(p2.melds[0].tile, T('w1'));
  const info = p2.winInfo;
  assert.equal(info.selfDraw, true);
  assert.equal(info.winTile, T('t9'));
  const names = info.patterns.map(p => p.name);
  assert.ok(names.includes('自摸'));
  assert.ok(names.includes('杠上开花'));
  assert.ok(names.includes('带根'));
  assert.equal(info.fan, 3);
  assert.equal(info.score, 8);
  // 暗杠：其他三家各付 2；自摸 8 分：其他三家各付 8
  assert.deepEqual(eng.players.map(p => p.delta), [-10, -10, 30, -10]);
  assert.equal(p2.hand.length, 11);
  assert.equal(eng.wall.length, wallBefore - 1);
  assert.equal(p2.gangLog.length, 1);
  assert.equal(p2.gangLog[0].type, 'angang');
  assert.equal(p2.gangLog[0].per, 2);
  assert.ok(eng.logs.some(l => l.includes('暗杠')));
});

test('流局：牌墙摸完时结束，未胡玩家保留手牌与已得分数', async () => {
  const eng = new MahjongEngine({ rng: rng32(14), sleep: async () => {}, autoHuman: true, totals: [0, 0, 0, 0] });
  setupScenario(eng, {
    que: [2, 2, 2, 2],
    hands: [
      hand('w1 w4 w7 t1 t4 t6 t8 w2 w5 w8 t2 t5 t9'),
      hand('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9'),
      hand('w1 w1 w2 w2 w3 w3 t4 t4 t5 t5 s6 s6 s7'),
      hand('w1 w1 w3 w4 w5 w6 t1 t2 t3 t7 t8 s1 s2'),
    ],
    wall: [],
    noPad: true,
  });
  const res = await eng.runTurn({ seat: 0, mode: 'draw' });
  assert.equal(res.type, 'liuju');
  const summary = eng.finishRound('流局');
  assert.ok(summary.title.includes('流局'));
  assert.equal(summary.winCount, 0);
  assert.equal(summary.wallLeft, 0);
  assert.equal(eng.phase, 'ended');
  for (const p of summary.players) {
    assert.equal(p.won, false);
    assert.equal(p.delta, 0);
  }
  assert.equal(summary.nextDealer, 1, '庄家未胡则下家坐庄');
  // 流局场景的牌墙为空、四家仍各持 13 张，是残局快照，不套用整副牌守恒检查
});

test('摸牌顺序：摸到的牌先放在手牌末尾（不参与排序），出牌后整手重排', async () => {
  const isSorted = (arr) => arr.every((v, i) => i === 0 || arr[i - 1] <= v);
  const eng = new MahjongEngine({ rng: rng32(909), sleep: async () => {}, autoHuman: false, totals: [0, 0, 0, 0], dealer: 0 });
  eng.newRound();
  const p0 = eng.players[0];
  // 庄家起手：前 13 张排好序，多摸的第 14 张单独留在末尾
  assert.equal(p0.hand.length, 14);
  assert.ok(isSorted(p0.hand.slice(0, 13)), '庄家前 13 张应有序');
  const extra = p0.hand[13];
  assert.equal(p0.hand[p0.hand.length - 1], extra, '第 14 张应在手牌末尾');

  const seen = { firstTurn: false, drawnAtEnd: 0, sortedAfterDiscard: 0 };
  eng.onUpdate = (e) => {
    if (p0.discards.length >= 1 && p0.hand.length > 0 && isSorted(p0.hand)) seen.sortedAfterDiscard++;
  };
  const done = eng.playRound();
  let safety = 0;
  while (!eng.aborted && !eng.summary && safety++ < 6000) {
    await new Promise(r => setImmediate(r));
    if (seen.firstTurn && seen.drawnAtEnd > 0 && seen.sortedAfterDiscard > 0) {
      eng.abort();
      break;
    }
    const req = eng.pendingAsk;
    if (!req) continue;
    if (req.type === 'que') {
      eng.answer(R.suitOf(p0.hand[0])); // 缺首张的花色，首回合可打出第一张
    } else if (req.type === 'turn') {
      const counts = R.countsOf(p0.hand);
      const queCount = R.countSuit(counts, p0.que);
      if (!seen.firstTurn) {
        seen.firstTurn = true;
        assert.equal(req.mode, 'act');
        assert.equal(eng.lastDrawn, null);
        assert.equal(p0.hand[p0.hand.length - 1], extra, '起手第 14 张应留在末尾');
        assert.ok(isSorted(p0.hand.slice(0, -1)));
      } else if (req.mode === 'act' && eng.lastDrawn && eng.lastDrawn.seat === 0) {
        // 自己刚摸牌（含杠后补牌）：摸到的牌在末尾，其余手牌有序
        assert.equal(p0.hand[p0.hand.length - 1], eng.lastDrawn.tile, '摸到的牌应放在手牌末尾');
        assert.ok(isSorted(p0.hand.slice(0, -1)), '摸牌后其余手牌应保持有序');
        seen.drawnAtEnd++;
      }
      // 出牌：有缺先打缺，否则优先打出末尾那张（摸到的牌），验证出牌后整手重排
      let tile;
      if (queCount > 0) {
        tile = p0.hand.find(t => R.suitOf(t) === p0.que);
      } else {
        tile = p0.hand[p0.hand.length - 1];
      }
      eng.answer({ action: 'discard', tile });
    } else if (req.type === 'claim' || req.type === 'rob') {
      eng.answer('pass');
    }
  }
  await done;
  assert.ok(seen.firstTurn, '应经历庄家首回合');
  assert.ok(seen.drawnAtEnd > 0, '应观察到至少一次“摸牌在末尾”');
  assert.ok(seen.sortedAfterDiscard > 0, '出牌后应整手有序');
  assert.equal(eng.pendingAsk, null);
});

test('自定义对手名：opts.names 可替换三位 AI 名称（用于行舟内嵌面板）', () => {
  const eng = new MahjongEngine({
    rng: rng32(5), sleep: async () => {}, autoHuman: true, totals: [0, 0, 0, 0],
    names: ['你', '阿甲', '', '阿丙'],
  });
  assert.deepEqual(eng.players.map(p => p.name), ['你', '阿甲', '导航员', '阿丙']);
  const def = new MahjongEngine({ sleep: async () => {} });
  assert.deepEqual(def.players.map(p => p.name), ['你', '船长', '导航员', '工程师']);
});

test('人类交互：定缺弹窗、必须先打缺、非法出牌被拒绝并重新询问', async () => {
  const eng = new MahjongEngine({ rng: rng32(77), sleep: async () => {}, autoHuman: false, totals: [5, -2, 1, -4], dealer: 0 });
  eng.newRound();
  const done = eng.playRound();
  const seen = { que: 0, turn: 0, claim: 0, rob: 0, hu: 0, illegalRejected: 0, handDiscards: 0 };
  let safety = 0;

  while (!eng.summary) {
    await new Promise(r => setImmediate(r));
    const req = eng.pendingAsk;
    if (!req) {
      if (++safety > 20000) throw new Error('人类交互测试超时/卡死');
      continue;
    }
    if (req.seat !== 0) throw new Error('只应询问人类玩家 seat 0，实际 ' + req.seat);
    if (req.type === 'que') {
      seen.que++;
      assert.ok(seen.que === 1, '定缺只应询问一次');
      eng.answer(2); // 固定缺条
    } else if (req.type === 'turn') {
      seen.turn++;
      const p = eng.players[0];
      if (req.canHu) { seen.hu++; eng.answer({ action: 'hu' }); continue; }
      const counts = R.countsOf(p.hand);
      if (req.mustQue) {
        // 先故意打一张非缺牌（若手里有），引擎必须拒绝并重新询问
        if (seen.illegalRejected === 0) {
          const bad = p.hand.find(t => R.suitOf(t) !== req.queSuit && counts[t] > 0);
          if (bad !== undefined) {
            const snackCount = p.hand.length;
            eng.answer({ action: 'discard', tile: bad });
            await new Promise(r => setImmediate(r));
            await new Promise(r => setImmediate(r));
            assert.equal(p.hand.length, snackCount, '非法出牌后手牌不应变化');
            assert.ok(eng.pendingAsk && eng.pendingAsk.type === 'turn', '非法出牌后应重新询问');
            seen.illegalRejected++;
            continue;
          }
        }
        const queTile = p.hand.find(t => R.suitOf(t) === req.queSuit);
        eng.answer({ action: 'discard', tile: queTile });
        seen.handDiscards++;
      } else {
        // 用内置 AI 的出牌逻辑替人类选一张合法牌
        const AI = require('../js/ai.js');
        const pick = AI.chooseDiscard(counts, p.melds, p.que, eng.visibleCounts(0), rng32(seen.turn + 1));
        assert.ok(counts[pick.tile] > 0);
        assert.notEqual(R.suitOf(pick.tile), p.que);
        eng.answer({ action: 'discard', tile: pick.tile });
        seen.handDiscards++;
      }
    } else if (req.type === 'claim') {
      seen.claim++;
      // 人类能胡就胡，否则都过
      eng.answer(req.canHu ? 'hu' : 'pass');
    } else if (req.type === 'rob') {
      seen.rob++;
      eng.answer('hu');
    }
  }
  const summary = await done;
  assert.ok(summary);
  validateState(eng, '人类交互-结束');
  assert.equal(seen.que, 1);
  assert.ok(seen.turn > 0);
  assert.ok(seen.turn < 200);
  console.log('   人类交互统计:', JSON.stringify(seen), '结果:', summary.title, '玩家得分:', summary.players.map(p => p.delta).join('/'));
  // 人类全程未胡时也有 13 - 3*副露 张手牌（若未胡）；缺条约束下不应有缺牌副露
  for (const m of eng.players[0].melds) assert.notEqual(R.suitOf(m.tile), 2);
});
