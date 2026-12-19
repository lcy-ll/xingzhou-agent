/* 行舟麻将 · 规则内核（四川麻将 · 血战到底）
 * 牌张编号：0-8 万(1-9)、9-17 筒(1-9)、18-26 条(1-9)，每种 4 张，共 108 张，无字牌。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MJ = Object.assign(root.MJ || {}, factory());
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SUIT_NAMES = ['万', '筒', '条'];
  const SUIT_KEYS = ['w', 't', 's'];
  const RANK_NAMES = ['一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const TILE_KINDS = 27;
  const MAX_FAN = 8;

  function suitOf(t) { return (t / 9) | 0; }
  function rankOf(t) { return t % 9; }
  function tileLabel(t) { return RANK_NAMES[t % 9] + SUIT_NAMES[(t / 9) | 0]; }
  function shortLabel(t) { return (t % 9 + 1) + SUIT_NAMES[(t / 9) | 0]; }
  function emptyCounts() { return new Array(TILE_KINDS).fill(0); }
  function countsOf(tiles) {
    const c = emptyCounts();
    for (let i = 0; i < tiles.length; i++) c[tiles[i]]++;
    return c;
  }
  function sumCounts(c) {
    let s = 0;
    for (let i = 0; i < TILE_KINDS; i++) s += c[i];
    return s;
  }
  function countSuit(c, suit) {
    const b = suit * 9;
    let s = 0;
    for (let i = 0; i < 9; i++) s += c[b + i];
    return s;
  }
  function makeDeck() {
    const d = [];
    for (let t = 0; t < TILE_KINDS; t++) for (let k = 0; k < 4; k++) d.push(t);
    return d;
  }
  function shuffle(list, rng) {
    const r = rng || Math.random;
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      const tmp = list[i]; list[i] = list[j]; list[j] = tmp;
    }
    return list;
  }

  /* ---------- 面子拆解 ---------- */

  // 把 c 中剩余牌全部拆成 needSets 个面子（刻子或顺子）
  function canFormSets(c, needSets) {
    if (needSets === 0) {
      for (let i = 0; i < TILE_KINDS; i++) if (c[i] !== 0) return false;
      return true;
    }
    let i = 0;
    while (i < TILE_KINDS && c[i] === 0) i++;
    if (i >= TILE_KINDS) return false;
    if (c[i] >= 3) {
      c[i] -= 3;
      const ok = canFormSets(c, needSets - 1);
      c[i] += 3;
      if (ok) return true;
    }
    const r = i % 9;
    if (r <= 6 && c[i + 1] > 0 && c[i + 2] > 0) {
      c[i]--; c[i + 1]--; c[i + 2]--;
      const ok = canFormSets(c, needSets - 1);
      c[i]++; c[i + 1]++; c[i + 2]++;
      if (ok) return true;
    }
    return false;
  }

  /* ---------- 胡牌判定 ---------- */

  /**
   * 判断手牌（含刚摸/刚胡的牌）是否成胡。
   * meldCount：已副露的面子数（碰/杠均按 1 个面子计）。
   * 返回 { win, sevenPairs, standard, allTriplets }
   */
  function checkWin(counts, meldCount) {
    meldCount = meldCount || 0;
    const total = sumCounts(counts);
    if (total !== 3 * (4 - meldCount) + 2) return { win: false, sevenPairs: false, standard: false, allTriplets: false };
    let allPairs = meldCount === 0;
    if (allPairs) {
      for (let i = 0; i < TILE_KINDS; i++) if (counts[i] & 1) { allPairs = false; break; }
    }
    if (allPairs) return { win: true, sevenPairs: true, standard: false, allTriplets: false };

    const c = counts.slice();
    const setsNeed = 4 - meldCount;
    let standard = false;
    for (let t = 0; t < TILE_KINDS && !standard; t++) {
      if (c[t] >= 2) {
        c[t] -= 2;
        if (canFormSets(c, setsNeed)) standard = true;
        c[t] += 2;
      }
    }
    if (!standard) return { win: false, sevenPairs: false, standard: false, allTriplets: false };

    let allTriplets = false;
    for (let t = 0; t < TILE_KINDS && !allTriplets; t++) {
      if (c[t] < 2) continue;
      let ok = true;
      for (let u = 0; u < TILE_KINDS; u++) {
        const v = c[u] - (u === t ? 2 : 0);
        if (v % 3 !== 0) { ok = false; break; }
      }
      if (ok) allTriplets = true;
    }
    return { win: true, sevenPairs: false, standard: true, allTriplets };
  }

  /* ---------- 向听数 ---------- */

  const SUIT_TABLE_CACHE = new Map();

  // 单门花色（9 种牌）可拆出的 [面子数, 搭子数, 是否含将] 组合
  function suitTable(c9) {
    const key = c9.join('');
    const hit = SUIT_TABLE_CACHE.get(key);
    if (hit) return hit;
    const c = c9.slice();
    const set = new Set();
    (function dfs(pos, sets, taatsu, pair) {
      while (pos < 9 && c[pos] === 0) pos++;
      if (pos >= 9) { set.add((sets << 4) | (taatsu << 1) | pair); return; }
      if (c[pos] >= 3) {
        c[pos] -= 3; dfs(pos, sets + 1, taatsu, pair); c[pos] += 3;
      }
      if (pos <= 6 && c[pos + 1] > 0 && c[pos + 2] > 0 && sets + taatsu < 4) {
        c[pos]--; c[pos + 1]--; c[pos + 2]--;
        dfs(pos, sets + 1, taatsu, pair);
        c[pos]++; c[pos + 1]++; c[pos + 2]++;
      }
      if (c[pos] >= 2 && pair === 0) {
        c[pos] -= 2; dfs(pos, sets, taatsu, 1); c[pos] += 2;
      }
      if (c[pos] >= 2 && sets + taatsu < 4) {
        c[pos] -= 2; dfs(pos, sets, taatsu + 1, pair); c[pos] += 2;
      }
      if (pos <= 7 && c[pos + 1] > 0 && sets + taatsu < 4) {
        c[pos]--; c[pos + 1]--; dfs(pos, sets, taatsu + 1, pair); c[pos]++; c[pos + 1]++;
      }
      if (pos <= 6 && c[pos + 2] > 0 && sets + taatsu < 4) {
        c[pos]--; c[pos + 2]--; dfs(pos, sets, taatsu + 1, pair); c[pos]++; c[pos + 2]++;
      }
      c[pos]--; dfs(pos, sets, taatsu, pair); c[pos]++;
    })(0, 0, 0, 0);
    const arr = [];
    set.forEach(k => arr.push([(k >> 4) & 7, (k >> 1) & 7, k & 1]));
    if (SUIT_TABLE_CACHE.size > 20000) SUIT_TABLE_CACHE.clear();
    SUIT_TABLE_CACHE.set(key, arr);
    return arr;
  }

  function standardShanten(counts, meldCount) {
    const cap = 4 - meldCount;
    if (cap < 0) return 0;
    let states = new Set([0]);
    for (let s = 0; s < 3; s++) {
      const table = suitTable(counts.slice(s * 9, s * 9 + 9));
      const next = new Set();
      states.forEach(st => {
        const s0 = st >> 4, t0 = (st >> 1) & 7, p0 = st & 1;
        for (let i = 0; i < table.length; i++) {
          const s1 = table[i][0], t1 = table[i][1], p1 = table[i][2];
          const p = p0 + p1;
          if (p > 1) continue;
          const ss = s0 + s1;
          if (ss > cap) continue;
          let tt = t0 + t1;
          if (ss + tt > cap) tt = cap - ss;
          next.add((ss << 4) | (tt << 1) | p);
        }
      });
      states = next;
    }
    let best = 99;
    states.forEach(st => {
      const s = st >> 4, t = (st >> 1) & 7, p = st & 1;
      const sh = 8 - 2 * (meldCount + s) - t - p;
      if (sh < best) best = sh;
    });
    return best;
  }

  // 七对向听：4 张相同可按两对计（龙七对）
  function sevenPairsShanten(counts) {
    let pairs = 0;
    for (let i = 0; i < TILE_KINDS; i++) pairs += (counts[i] / 2) | 0;
    return 6 - pairs;
  }

  /**
   * 向听数：-1 已胡，0 听牌，1 一向听 ……
   * counts 仅含暗手牌，meldCount 为副露面子数。
   */
  function shanten(counts, meldCount) {
    meldCount = meldCount || 0;
    let best = standardShanten(counts, meldCount);
    if (meldCount === 0) {
      const s7 = sevenPairsShanten(counts);
      if (s7 < best) best = s7;
    }
    return best;
  }

  /* ---------- 番型与算分 ---------- */

  /**
   * handCounts：成胡时的全部暗手牌（含胡的那张牌），不含副露牌
   * melds：副露列表 [{ type: 'peng'|'minggang'|'angang'|'bugang', tile }]
   * opts：{ selfDraw, afterKong, haidi, qiangGang }
   */
  function evaluateWin(handCounts, melds, opts) {
    opts = opts || {};
    melds = melds || [];
    const winRes = checkWin(handCounts, melds.length);
    if (!winRes.win) return { win: false };
    const meldCount = melds.length;

    const total = handCounts.slice();
    let suitMask = 0;
    for (let t = 0; t < TILE_KINDS; t++) {
      if (handCounts[t] > 0) suitMask |= 1 << suitOf(t);
    }
    for (let i = 0; i < melds.length; i++) {
      const m = melds[i];
      suitMask |= 1 << suitOf(m.tile);
      total[m.tile] += (m.type === 'peng') ? 3 : 4;
    }
    let roots = 0;
    for (let t = 0; t < TILE_KINDS; t++) if (total[t] >= 4) roots++;

    const patterns = [];
    let fan = 0;
    const add = (name, f) => { patterns.push({ name: name, fan: f }); fan += f; };

    if (winRes.sevenPairs) {
      add('七对', 2);
      if (roots > 0) add(roots >= 2 ? '双龙七对' : '龙七对', 2 + (roots - 1));
    } else {
      if (roots > 0) add(roots > 1 ? '带根×' + roots : '带根', roots);
      if (winRes.allTriplets) add('对对胡', 1);
      if (meldCount === 4) add('金钩钓', 1);
    }
    if (suitMask !== 0 && (suitMask & (suitMask - 1)) === 0) add('清一色', 2);
    if (opts.selfDraw) add('自摸', 1);
    if (opts.selfDraw && opts.afterKong) add('杠上开花', 1);
    if (opts.selfDraw && opts.haidi) add('海底捞月', 1);
    if (opts.qiangGang) add('抢杠胡', 1);

    const rawFan = fan;
    const capped = rawFan > MAX_FAN;
    if (fan > MAX_FAN) fan = MAX_FAN;
    return {
      win: true,
      sevenPairs: winRes.sevenPairs,
      allTriplets: winRes.allTriplets,
      patterns: patterns,
      fan: fan,
      rawFan: rawFan,
      capped: capped,
      roots: roots,
      score: Math.pow(2, fan),
      selfDraw: !!opts.selfDraw,
    };
  }

  return {
    SUIT_NAMES: SUIT_NAMES,
    SUIT_KEYS: SUIT_KEYS,
    RANK_NAMES: RANK_NAMES,
    TILE_KINDS: TILE_KINDS,
    MAX_FAN: MAX_FAN,
    suitOf: suitOf,
    rankOf: rankOf,
    tileLabel: tileLabel,
    shortLabel: shortLabel,
    emptyCounts: emptyCounts,
    countsOf: countsOf,
    sumCounts: sumCounts,
    countSuit: countSuit,
    makeDeck: makeDeck,
    shuffle: shuffle,
    canFormSets: canFormSets,
    checkWin: checkWin,
    shanten: shanten,
    sevenPairsShanten: sevenPairsShanten,
    evaluateWin: evaluateWin,
  };
});
