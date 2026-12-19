/* 行舟麻将 · 电脑玩家决策
 * 纯函数式启发：定缺选最少的花色；出牌看向听数与进张；碰杠看向听是否变优。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./rules.js'));
  else root.MJ = Object.assign(root.MJ || {}, factory(root.MJ));
})(typeof globalThis !== 'undefined' ? globalThis : this, function (R) {
  'use strict';

  const K = R.TILE_KINDS;

  function withoutSuit(counts, suit) {
    const c = counts.slice();
    const b = suit * 9;
    for (let i = b; i < b + 9; i++) c[i] = 0;
    return c;
  }

  function hasSuit(counts, suit) {
    const b = suit * 9;
    for (let i = b; i < b + 9; i++) if (counts[i] > 0) return true;
    return false;
  }

  // 13 张等牌型在“再打一张”后的最小向听（用于 14 张牌时的比较）
  function bestAfterDiscardShanten(counts, melds) {
    let best = 99;
    for (let d = 0; d < K; d++) {
      if (counts[d] <= 0) continue;
      counts[d]--;
      const sh = R.shanten(counts, melds);
      counts[d]++;
      if (sh < best) best = sh;
    }
    return best;
  }

  /** 定缺：优先选张数最少的花色，其次看剩余手牌向听更低 */
  function chooseQue(counts, rng) {
    rng = rng || Math.random;
    let bestKey = null;
    let best = [];
    for (let s = 0; s < 3; s++) {
      const cnt = R.countSuit(counts, s);
      const rem = withoutSuit(counts, s);
      const sh = R.shanten(rem, 0);
      const key = cnt * 100 + sh;
      if (bestKey === null || key < bestKey) { bestKey = key; best = [s]; }
      else if (key === bestKey) best.push(s);
    }
    return best[Math.floor(rng() * best.length) % best.length];
  }

  /**
   * 出牌决策
   * counts：暗手牌计数（14/11 张等 3n+2 形态，或定缺后剩下的牌）
   * melds：副露；que：定缺花色；unseen：从自己视角看不到的剩余牌数（下标 0..26）
   * 返回 { tile, forcedQue?, shanten?, ukeire?, risk? }
   */
  function chooseDiscard(counts, melds, que, unseen, rng) {
    rng = rng || Math.random;
    // 手里有缺牌必须先打缺（且缺门牌留在手里没有任何用处）
    const qb = que * 9;
    for (let i = qb; i < qb + 9; i++) if (counts[i] > 0) return { tile: i, forcedQue: true };

    const avail = unseen || new Array(K).fill(4);
    const c = counts.slice();
    let best = null;
    for (let t = 0; t < K; t++) {
      if (c[t] === 0 || R.suitOf(t) === que) continue;
      c[t]--;
      const sh = R.shanten(c, melds);
      let uke = 0;
      for (let u = 0; u < K; u++) {
        if (R.suitOf(u) === que || avail[u] <= 0) continue;
        c[u]++;
        if (R.shanten(c, melds) < sh) uke += avail[u];
        c[u]--;
      }
      c[t]++;
      const risk = avail[t];
      const cand = { tile: t, shanten: sh, ukeire: uke, risk: risk };
      if (!best || sh < best.shanten
        || (sh === best.shanten && (uke > best.ukeire
          || (uke === best.ukeire && (risk < best.risk
            || (risk === best.risk && rng() < 0.35)))))) {
        best = cand;
      }
    }
    if (!best) {
      // 理论上不会走到这里：兜底打第一张非缺牌
      for (let t = 0; t < K; t++) if (c[t] > 0 && R.suitOf(t) !== que) return { tile: t };
      for (let t = 0; t < K; t++) if (c[t] > 0) return { tile: t };
      return { tile: -1 };
    }
    return best;
  }

  /** 是否碰：碰后向听变少才碰；已听牌时保持听牌的碰也接受 */
  function shouldPeng(counts, melds, que, tile) {
    if (R.suitOf(tile) === que) return false;
    if (counts[tile] < 2) return false;
    const m = melds ? melds.length : 0;
    const queCount = R.countSuit(counts, que);
    const eff = withoutSuit(counts, que);
    const before = R.shanten(eff, m);
    eff[tile] -= 2;
    if (queCount > 0) {
      // 碰完会先打缺牌，相当于白得一次副露
      return R.shanten(eff, m + 1) <= before;
    }
    const after = bestAfterDiscardShanten(eff, m + 1);
    return after < before || (after === before && before === 0);
  }

  /** 是否直杠（明杠）他人打出的牌 */
  function shouldGangMing(counts, melds, que, tile) {
    if (R.suitOf(tile) === que) return false;
    if (counts[tile] < 3) return false;
    const m = melds ? melds.length : 0;
    const eff = withoutSuit(counts, que);
    const before = R.shanten(eff, m);
    eff[tile] -= 3;
    return R.shanten(eff, m + 1) <= before;
  }

  /** 是否暗杠 */
  function shouldAnGang(counts, melds, que, tile) {
    if (R.suitOf(tile) === que) return false;
    if (counts[tile] < 4) return false;
    const m = melds ? melds.length : 0;
    const eff = withoutSuit(counts, que);
    const before = R.shanten(eff, m);
    eff[tile] -= 4;
    return R.shanten(eff, m + 1) <= before;
  }

  /** 是否补杠（巴杠）已有的碰 */
  function shouldBuGang(counts, melds, que, tile) {
    if (R.suitOf(tile) === que) return false;
    if (counts[tile] < 1) return false;
    let hasPeng = false;
    for (let i = 0; i < melds.length; i++) {
      if (melds[i].type === 'peng' && melds[i].tile === tile) { hasPeng = true; break; }
    }
    if (!hasPeng) return false;
    const m = melds ? melds.length : 0;
    const eff = withoutSuit(counts, que);
    const before = bestAfterDiscardShanten(eff, m);
    eff[tile] -= 1;
    return R.shanten(eff, m) <= before;
  }

  return {
    chooseQue: chooseQue,
    chooseDiscard: chooseDiscard,
    shouldPeng: shouldPeng,
    shouldGangMing: shouldGangMing,
    shouldAnGang: shouldAnGang,
    shouldBuGang: shouldBuGang,
    _internal: { withoutSuit: withoutSuit, hasSuit: hasSuit, bestAfterDiscardShanten: bestAfterDiscardShanten },
  };
});
