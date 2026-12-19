'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../js/rules.js');
const AI = require('../js/ai.js');

const SUIT_BASE = { w: 0, t: 9, s: 18 };
function T(code) { return SUIT_BASE[code[0]] + Number(code[1]) - 1; }
function hand(str) { return str.trim().split(/\s+/).map(T); }
function counts(str) { return R.countsOf(hand(str)); }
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

test('牌墙共 108 张，每种牌 4 张', () => {
  const deck = R.makeDeck();
  assert.equal(deck.length, 108);
  const c = R.countsOf(deck);
  for (let t = 0; t < 27; t++) assert.equal(c[t], 4);
  assert.equal(R.tileLabel(0), '一万');
  assert.equal(R.tileLabel(17), '九筒');
  assert.equal(R.tileLabel(26), '九条');
});

test('checkWin：标准胡、七对、龙七对、对对胡、金钩钓、副露', () => {
  let r = R.checkWin(counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9 t9'), 0);
  assert.equal(r.win, true);
  assert.equal(r.sevenPairs, false);
  assert.equal(r.allTriplets, false);

  r = R.checkWin(counts('w1 w1 w2 w2 w3 w3 t4 t4 t5 t5 s6 s6 s7 s7'), 0);
  assert.equal(r.win, true);
  assert.equal(r.sevenPairs, true);

  // 龙七对：4 张相同可按两对计
  r = R.checkWin(counts('w1 w1 w1 w1 w2 w2 w2 w2 t3 t3 t3 t3 s9 s9'), 0);
  assert.equal(r.win, true);
  assert.equal(r.sevenPairs, true);

  r = R.checkWin(counts('w1 w1 w1 t2 t2 t2 s3 s3 s3 s5 s5 s5 t9 t9'), 0);
  assert.equal(r.win, true);
  assert.equal(r.allTriplets, true);

  // 副露 3 组，手里 5 张
  r = R.checkWin(counts('w1 w1 t2 t3 t4'), 3);
  assert.equal(r.win, true);
  assert.equal(r.allTriplets, false);

  // 金钩钓：4 组副露 + 单吊将
  r = R.checkWin(counts('t9 t9'), 4);
  assert.equal(r.win, true);
  assert.equal(r.allTriplets, true);

  // 未成胡
  r = R.checkWin(counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t4 t6'), 0);
  assert.equal(r.win, false);
  // 张数不符
  r = R.checkWin(counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9'), 0);
  assert.equal(r.win, false);
  // 有缺门牌时不成胡
  r = R.checkWin(counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 w2 w3 w4 t9 t9'), 0);
  assert.equal(r.win, true); // 规则内核只看牌型，缺门约束由引擎判定
});

test('向听数：听牌/胡牌/一向听', () => {
  const tenpai = counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9');
  assert.equal(R.shanten(tenpai, 0), 0);
  const c2 = tenpai.slice(); c2[T('t9')]++;
  assert.equal(R.shanten(c2, 0), -1);
  assert.equal(R.checkWin(c2, 0).win, true);

  const iishanten = counts('w1 w2 w3 w4 w5 w6 t1 t2 t4 t5 t9 s5 s9');
  assert.ok(R.shanten(iishanten, 0) >= 1);

  // 七对听牌：6 对 + 1 单张
  const qidui = counts('w1 w1 w2 w2 w3 w3 t4 t4 t5 t5 s6 s6 s7');
  assert.equal(R.shanten(qidui, 0), 0);
  // 龙七对听牌：4+4+4+1，摸任意一张成对即胡
  const long = counts('w1 w1 w1 w1 w2 w2 w2 w2 t3 t3 t3 t3 s9');
  assert.equal(R.shanten(long, 0), 0);
  const longWin = long.slice(); longWin[T('s9')]++;
  assert.equal(R.checkWin(longWin, 0).win, true);
  assert.equal(R.shanten(longWin, 0), -1);

  // 副露后的向听：3 组副露 + 1 面子 + 单张（单吊听牌），4 组副露 + 将（已胡）
  assert.equal(R.shanten(counts('w1 w2 w3 t9'), 3), 0);
  assert.equal(R.shanten(counts('t9 t9'), 4), -1);
});

test('向听数与胡牌判定在随机牌型上一致', () => {
  const rng = rng32(20261219);
  for (let iter = 0; iter < 400; iter++) {
    const deck = R.shuffle(R.makeDeck(), rng);
    const tiles13 = deck.slice(0, 13);
    const c13 = R.countsOf(tiles13);
    const sh = R.shanten(c13, 0);
    assert.ok(sh >= 0, '13 张未胡手牌向听应 >= 0, got ' + sh);
    let anyWin = false;
    for (let t = 0; t < 27; t++) {
      if (c13[t] >= 4) continue;
      c13[t]++;
      if (R.checkWin(c13, 0).win) anyWin = true;
      c13[t]--;
    }
    assert.equal(sh === 0, anyWin, '向听 0 应与存在成胡牌张等价');
    // 14 张：-1 与成胡等价
    const c14 = c13.slice();
    const extra = deck[13];
    c14[extra]++;
    assert.equal(R.shanten(c14, 0) === -1, R.checkWin(c14, 0).win);
  }
});

test('番型与算分', () => {
  // 平胡点炮：0 番 1 分
  let ev = R.evaluateWin(counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9 t9'), [], {});
  assert.equal(ev.win, true);
  assert.equal(ev.fan, 0);
  assert.equal(ev.score, 1);
  assert.equal(ev.patterns.length, 0);

  // 清一色
  ev = R.evaluateWin(counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 w2 w3 w4 w5 w5'), [], {});
  assert.equal(ev.win, true);
  assert.deepEqual(ev.patterns.map(p => p.name), ['清一色']);
  assert.equal(ev.fan, 2);
  assert.equal(ev.score, 4);

  // 对对胡
  ev = R.evaluateWin(counts('w1 w1 w1 t2 t2 t2 s3 s3 s3 s5 s5 s5 t9 t9'), [], {});
  assert.ok(ev.patterns.some(p => p.name === '对对胡'));
  assert.equal(ev.fan, 1);
  assert.equal(ev.score, 2);

  // 金钩钓 + 对对胡（四组碰 + 单吊将）
  ev = R.evaluateWin(counts('t9 t9'), [{ type: 'peng', tile: 0 }, { type: 'peng', tile: 9 }, { type: 'peng', tile: 18 }, { type: 'peng', tile: 20 }], {});
  assert.equal(ev.win, true);
  const names = ev.patterns.map(p => p.name);
  assert.ok(names.includes('对对胡'));
  assert.ok(names.includes('金钩钓'));
  assert.equal(ev.fan, 2);
  // 杠会带根：两杠各 +1 番
  ev = R.evaluateWin(counts('t9 t9'), [{ type: 'peng', tile: 0 }, { type: 'minggang', tile: 9 }, { type: 'peng', tile: 18 }, { type: 'angang', tile: 20 }], {});
  assert.equal(ev.fan, 4);

  // 七对
  ev = R.evaluateWin(counts('w1 w1 w2 w2 w3 w3 t4 t4 t5 t5 s6 s6 s7 s7'), [], {});
  assert.ok(ev.patterns.some(p => p.name === '七对'));
  assert.equal(ev.fan, 2);

  // 清一色 + 七对 + 龙七对（一根）
  ev = R.evaluateWin(counts('w1 w1 w1 w1 w2 w2 w3 w3 w4 w4 w5 w5 w6 w6'), [], {});
  const names2 = ev.patterns.map(p => p.name);
  assert.ok(names2.includes('清一色'));
  assert.ok(names2.includes('七对'));
  assert.ok(names2.includes('龙七对'));
  assert.equal(ev.fan, 2 + 2 + 2);
  // 双龙七对（两根）
  ev = R.evaluateWin(counts('w1 w1 w1 w1 w2 w2 w2 w2 w3 w3 w4 w4 w5 w5'), [], {});
  assert.ok(ev.patterns.some(p => p.name === '双龙七对'));
  assert.equal(ev.fan, 2 + 3 + 2);

  // 自摸 + 杠上开花 + 带根
  ev = R.evaluateWin(counts('w3 w4 w5 w6 w7 w8 t1 t2 t3 t9 t9'), [{ type: 'angang', tile: 0 }], { selfDraw: true, afterKong: true });
  const names3 = ev.patterns.map(p => p.name);
  assert.deepEqual(names3.sort(), ['带根', '杠上开花', '自摸'].sort());
  assert.equal(ev.fan, 3);
  assert.equal(ev.score, 8);

  // 抢杠胡
  ev = R.evaluateWin(counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9 t9'), [], { selfDraw: false, qiangGang: true });
  assert.deepEqual(ev.patterns.map(p => p.name), ['抢杠胡']);
  assert.equal(ev.fan, 1);

  // 封顶 8 番
  ev = R.evaluateWin(counts('w4 w4'), [{ type: 'angang', tile: 0 }, { type: 'angang', tile: 8 }, { type: 'angang', tile: 1 }, { type: 'peng', tile: 2 }], { selfDraw: true, afterKong: true, haidi: true, qiangGang: true });
  assert.equal(ev.win, true);
  assert.equal(ev.capped, true);
  assert.equal(ev.fan, R.MAX_FAN);
  assert.equal(ev.score, 256);
  assert.ok(ev.rawFan > R.MAX_FAN);
});

test('AI：定缺与出牌合法性', () => {
  const rng = rng32(42);
  // 手里没有条子 → 缺条
  let c = counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9');
  assert.equal(AI.chooseQue(c, rng), 2);
  // 条子最少 → 缺条
  c = counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 s5');
  assert.equal(AI.chooseQue(c, rng), 2);

  // 有缺牌时必须打缺牌
  c = counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 s5');
  let pick = AI.chooseDiscard(c, [], 2, new Array(27).fill(3), rng);
  assert.equal(R.suitOf(pick.tile), 2);
  assert.equal(pick.tile, T('s5'));

  // 无缺牌时不能打出缺门牌（手里也没有）
  c = counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9');
  for (let iter = 0; iter < 30; iter++) {
    pick = AI.chooseDiscard(c, [], 2, new Array(27).fill(3), rng);
    assert.ok(c[pick.tile] > 0);
    assert.notEqual(R.suitOf(pick.tile), 2);
  }
  // 从 14 张里打出一张后仍保持听牌（向听 0）
  const c14 = counts('w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9 t9');
  pick = AI.chooseDiscard(c14, [], 2, new Array(27).fill(3), rng);
  assert.equal(pick.shanten, 0);
  assert.ok(c14[pick.tile] > 0);
  const afterPick = c14.slice(); afterPick[pick.tile]--;
  assert.equal(R.shanten(afterPick, 0), 0);

  // 碰缺门牌一律拒绝
  assert.equal(AI.shouldPeng(counts('s1 s1 w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t9'), [], 2, T('s1')), false);
  // 七对听牌时，碰牌会拆掉七对且明显变差 → 拒绝
  const qidui = counts('w1 w1 w9 w9 t1 t1 t9 t9 w4 w4 t4 t4 t6');
  assert.equal(AI.shouldPeng(qidui, [], 2, T('w1')), false);
  // 缺牌未打完时，碰非缺门对子能加速（缺牌会被先打出）
  const withQue = counts('w1 w1 w2 w3 w4 w5 w6 w7 w8 w9 t1 t2 s9');
  assert.equal(AI.shouldPeng(withQue, [], 2, T('w1')), true);
});

test('AI：杠的判断', () => {
  // 暗杠 4 张孤张不影响牌型 → 杠
  const c = counts('w1 w1 w1 w1 w3 w4 w5 w6 w7 w8 t1 t2 t3 t9');
  assert.equal(AI.shouldAnGang(c, [], 2, T('w1')), true);
  // 缺门牌不能杠
  assert.equal(AI.shouldAnGang(c, [], 0, T('w1')), false);
  // 补杠：手里有该牌且不破坏牌型
  const c2 = counts('w1 w2 w3 w4 w5 w6 t1 t2 t3 t9 s5 s6 s7');
  assert.equal(AI.shouldBuGang(c2, [{ type: 'peng', tile: T('t9') }], 2, T('t9')), true);
  // 手里没有那张牌 / 缺门牌不能补杠
  assert.equal(AI.shouldBuGang(c2, [{ type: 'peng', tile: T('s7') }], 2, T('s7')), false);
  assert.equal(AI.shouldBuGang(c2, [{ type: 'peng', tile: T('t9') }], 1, T('t9')), false);
  // 明杠
  const c3 = counts('w1 w1 w1 w4 w5 w6 w7 w8 w9 t1 t2 t3 t9');
  assert.equal(AI.shouldGangMing(c3, [], 2, T('w1')), true);
});
