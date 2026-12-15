#!/usr/bin/env node
/**
 * Lightweight self-test runner.
 *
 * Usage:
 *   node ops/scripts/qa_selftest.mjs [url]
 *
 * Default URL: starts its own server on port 8080 if none provided.
 * If a custom URL is passed as argv[2], uses that directly (no server started).
 */

import { chromium, devices } from 'playwright';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { startServer } from './lib/static_server.mjs';

function die(msg) {
  // Emit a GitHub Actions error annotation so the failure appears in the PR
  // without needing to open the raw job log.
  if (process.env.GITHUB_ACTIONS) console.error(`::error::QA_FAIL: ${msg}`);
  console.error('QA_FAIL:', msg);
  process.exit(1);
}

let activeUrl = process.argv[2] || process.env.QA_URL || 'http://127.0.0.1:8080/?qa=1';

// Chromium's sandbox can't initialize as uid 0, which is how the Playwright CI
// container runs. Drop it only in that case; local (non-root) runs keep it on.
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const launchOptions = {
  ...(isRoot ? { args: ['--no-sandbox'] } : {}),
  // Opt-in override for environments with a pre-provisioned browser whose build
  // differs from the pinned Playwright (unset in CI → normal resolution).
  ...(process.env.PW_EXECUTABLE_PATH ? { executablePath: process.env.PW_EXECUTABLE_PATH } : {}),
};

async function runOnce({ name, contextOptions }) {
  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();

  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && (e.stack || e.message) || e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });

  // Wait for the QA harness to report pass/fail.
  let result;
  try {
    result = await page.waitForFunction(() => {
      // @ts-ignore
      return window.__QA && window.__QA.status && (window.__QA.status === 'pass' || window.__QA.status === 'fail');
    }, { timeout: 30_000 }).then(() => page.evaluate(() => {
      // @ts-ignore
      return window.__QA;
    }));
  } catch (waitErr) {
    await browser.close();
    const errSummary = errors.length
      ? `\nPage errors captured:\n- ${errors.join('\n- ')}`
      : '\n(no page errors captured; __QA.status never changed from pending)';
    die(`${name}: waitForFunction timed out — window.__QA.status never reached pass/fail.${errSummary}`);
  }

  await browser.close();

  if (!result || result.status !== 'pass') {
    const msg = result?.details || 'unknown failure';
    die(`${name}: ${msg}`);
  }
  if (errors.length) {
    // Non-fatal console noise can be normal, but for QA we treat it as a failure.
    die(`${name}: console/page errors:\n- ${errors.join('\n- ')}`);
  }

  console.log('QA_PASS:', name);
}

// Selling (or buying) rebuilds the market panel's .cr-list DOM node every
// render, which used to reset its native scrollTop to 0. Drive the real DOM
// through __QA.api (outside the in-page self-test) to confirm the scroll
// offset survives a same-tab trade but still resets on a tab switch.
async function checkMarketScrollPreservation() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(() => {
    // @ts-ignore
    const api = window.__QA.api;
    api.clearSave();
    api.setPlayer({ gold: 50, inv: { food: 5, grain: 5, wood: 5, tools: 5 }, capacity: 999 });

    if (!api.openMarketUI('valdenmere', 'sell')) return { ok: false, reason: 'market UI did not open' };
    const list = document.querySelector('.cr-list');
    if (!list) return { ok: false, reason: 'cr-list missing after open' };
    list.scrollTop = 40;

    const sellR = api.marketSell('food', 1, 'valdenmere');
    if (!sellR.ok) return { ok: false, reason: 'marketSell failed' };
    api.flushAutosave();
    // Force a deterministic re-render (mirrors the game loop's per-frame domRender call).
    api.openMarketUI('valdenmere', 'sell');
    const afterSell = document.querySelector('.cr-list');
    const sellScrollOk = !!afterSell && afterSell.scrollTop === 40;

    api.openMarketUI('valdenmere', 'buy');
    const afterSwitch = document.querySelector('.cr-list');
    const switchScrollOk = !!afterSwitch && afterSwitch.scrollTop === 0;

    // Live-mode regression: selling can push an item past the ±0.05 pressure
    // threshold, making the "Global Market" pulse block appear at the TOP of
    // the scroll list. A raw scrollTop restore then leaves the numeric offset
    // intact while the item rows shift down — the view visually jumps toward
    // the top. Anchor check: the item row the player was looking at must stay
    // at the same on-screen position after the sale inserts the block.
    api.openMarketUI('valdenmere', 'sell');
    const list2 = document.querySelector('.cr-list');
    list2.scrollTop = 150;
    const rowTopBefore = (() => {
      const card = list2.querySelector('.cr-card[data-idx]');
      return card.getBoundingClientRect().top - list2.getBoundingClientRect().top;
    })();
    api.setEconomyPressure('valdenmere', 'food', -0.2); // simulates the post-sell pressure spike
    api.marketSell('food', 1, 'valdenmere');
    api.flushAutosave();
    api.openMarketUI('valdenmere', 'sell'); // force re-render, same tab
    const list3 = document.querySelector('.cr-list');
    const econBlockShown = !!list3.querySelector('[aria-label="Market pulse"]');
    const rowTopAfter = (() => {
      const card = list3.querySelector('.cr-card[data-idx]');
      return card.getBoundingClientRect().top - list3.getBoundingClientRect().top;
    })();
    const anchorOk = econBlockShown && Math.abs(rowTopAfter - rowTopBefore) <= 2;

    api.setEconomyPressure('valdenmere', 'food', 0); // clean up for later checks
    api.closeUI();
    return {
      ok: sellScrollOk && switchScrollOk && anchorOk,
      sellScrollOk, switchScrollOk, anchorOk, econBlockShown, rowTopBefore, rowTopAfter,
    };
  });

  await browser.close();

  if (!outcome || !outcome.ok) {
    die(`market-scroll-preservation: ${outcome?.reason || JSON.stringify(outcome)}`);
  }
  console.log('QA_PASS: market-scroll-preservation');
}

// The SELL tab must list only items the player actually holds, and when the
// pack is empty it must stay on SELL and show an empty state — not silently
// bounce the player to the BUY tab.
async function checkSellTabFiltering() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(() => {
    // @ts-ignore
    const api = window.__QA.api;
    api.clearSave();

    // Holding 2 item types: sell tab shows exactly those 2 rows (no permit row)
    api.setPlayer({ gold: 50, inv: { coal: 0, grain: 0, food: 5, ore: 3, herbs: 0, potion: 0, relic: 0, ink: 0, gem: 0, copper: 0, silver: 0, gold: 0 }, capacity: 999 });
    if (!api.openMarketUI('valdenmere', 'sell')) return { ok: false, reason: 'market UI did not open' };
    const heldCards = [...document.querySelectorAll('.cr-list .cr-card[data-idx]')];
    const heldCount = heldCards.length;
    const heldTitles = heldCards.map(c => c.querySelector('.cr-card-title')?.textContent || '');
    const onlyHeldShown = heldCount === 2
      && heldTitles.some(t => /rations/i.test(t))
      && heldTitles.some(t => /iron ore/i.test(t));

    // Buy tab still shows the full catalogue + permit row
    api.openMarketUI('valdenmere', 'buy');
    const buyCount = document.querySelectorAll('.cr-list .cr-card[data-idx]').length;
    const buyShowsAll = buyCount > heldCount;

    // Empty pack: sell tab stays selected and shows an empty state
    api.setPlayer({ gold: 50, inv: { food: 0, ore: 0 }, capacity: 999 });
    api.openMarketUI('valdenmere', 'sell');
    const sellSelected = document.querySelector('[data-mode="sell"]')?.getAttribute('aria-selected') === 'true';
    const emptyCards = document.querySelectorAll('.cr-list .cr-card[data-idx]').length;
    const emptyState = !!document.querySelector('.cr-list .cr-empty');
    const emptyOk = sellSelected && emptyCards === 0 && emptyState;

    api.closeUI();
    return { ok: onlyHeldShown && buyShowsAll && emptyOk, onlyHeldShown, buyShowsAll, emptyOk, heldCount, heldTitles, buyCount, sellSelected, emptyCards, emptyState };
  });

  await browser.close();

  if (!outcome || !outcome.ok) {
    die(`sell-tab-filtering: ${outcome?.reason || JSON.stringify(outcome)}`);
  }
  console.log('QA_PASS: sell-tab-filtering');
}

// Mobile market cards must offer a MAX/ALL quantity button, not just single-unit
// trades — emptying a 20-item pack should be one tap, not twenty. Runs under an
// iPhone 12 context so IS_MOBILE (viewport-based) selects the mobile card branch.
async function checkMobileMarketQtyButtons() {
  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({ ...devices['iPhone 12'] });
  const page = await context.newPage();

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(() => {
    // @ts-ignore
    const api = window.__QA.api;
    api.clearSave();
    api.setPlayer({ gold: 500, inv: { coal: 0, grain: 0, food: 7, ore: 0, herbs: 0, potion: 0, relic: 0, ink: 0, gem: 0, copper: 0, silver: 0, gold: 0 }, capacity: 999 });

    // SELL tab: the held item's card must expose an ALL button (qty = holdings)
    if (!api.openMarketUI('valdenmere', 'sell')) return { ok: false, reason: 'market UI did not open' };
    const sellCard = document.querySelector('.cr-list .cr-card[data-idx]');
    if (!sellCard) return { ok: false, reason: 'no sell card rendered' };
    const sellBtns = [...sellCard.querySelectorAll('[data-action="trade"]')];
    const allBtn = sellBtns.find(b => Number(b.getAttribute('data-qty')) === 7);
    if (!allBtn) return { ok: false, reason: `no ALL(qty=7) button; qtys=[${sellBtns.map(b => b.getAttribute('data-qty')).join(',')}]` };
    allBtn.click();
    const soldOut = (api.snapshot().player.inv.food || 0) === 0;

    // BUY tab: cards must expose a MAX button with qty > 1
    api.openMarketUI('valdenmere', 'buy');
    const buyCard = document.querySelector('.cr-list .cr-card[data-idx="0"]');
    if (!buyCard) return { ok: false, reason: 'no buy card rendered' };
    const buyBtns = [...buyCard.querySelectorAll('[data-action="trade"]')];
    const maxBtn = buyBtns.find(b => Number(b.getAttribute('data-qty')) > 1 && !b.disabled);
    if (!maxBtn) return { ok: false, reason: `no MAX(qty>1) buy button; qtys=[${buyBtns.map(b => b.getAttribute('data-qty')).join(',')}]` };
    const maxQty = Number(maxBtn.getAttribute('data-qty'));
    const invBefore = api.snapshot().player.inv;
    const idBefore = JSON.stringify(invBefore);
    maxBtn.click();
    const after = api.snapshot().player.inv;
    // Exactly one item id gained exactly maxQty units in a single tap.
    const gained = Object.keys(after).filter(k => (after[k] || 0) !== (invBefore[k] || 0));
    const boughtMax = gained.length === 1 && (after[gained[0]] || 0) - (invBefore[gained[0]] || 0) === maxQty;

    api.closeUI();
    return { ok: soldOut && boughtMax, soldOut, boughtMax, maxQty, gained, idBefore };
  });

  await browser.close();

  if (!outcome || !outcome.ok) {
    die(`mobile-market-qty-buttons: ${outcome?.reason || JSON.stringify(outcome)}`);
  }
  console.log('QA_PASS: mobile-market-qty-buttons');
}

// Accepting a contract while another is active must not silently discard the
// active one: the first tap arms a confirm, the second tap replaces. The
// active-contract line must also offer an explicit Abandon button.
async function checkContractReplaceAndAbandon() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(() => {
    // @ts-ignore
    const api = window.__QA.api;
    api.clearSave();
    api.setActiveContract(null);
    if (typeof api.openContractsUI !== 'function') return { ok: false, reason: 'openContractsUI QA helper missing' };

    // No active contract: one tap accepts.
    if (!api.openContractsUI('valdenmere')) return { ok: false, reason: 'contracts UI did not open' };
    const firstAccept = document.querySelector('[data-action="accept"]');
    if (!firstAccept) return { ok: false, reason: 'no accept button on board' };
    firstAccept.click();
    const active1 = api.snapshot().contracts.active;
    if (!active1) return { ok: false, reason: 'plain accept did not activate a contract' };

    // Active contract present: first tap must NOT replace, second tap must.
    // A sentinel qty (board jobs never ask for 99) makes replacement detectable
    // even when board jobs are seeded identical to each other.
    api.setActiveContract({ want: 'ore', toId: 'ashport', qty: 99, reward: 5 });
    if (!api.openContractsUI('valdenmere')) return { ok: false, reason: 'contracts UI did not reopen' };
    const secondAccept = document.querySelector('[data-action="accept"]');
    if (!secondAccept) return { ok: false, reason: 'no second job on board' };
    secondAccept.click();
    const afterFirstTap = api.snapshot().contracts.active;
    const notReplacedYet = !!afterFirstTap && afterFirstTap.qty === 99;
    // Re-query: the confirm re-render may rebuild the modal DOM.
    const confirmBtn = document.querySelector('[data-action="accept"]');
    if (!confirmBtn) return { ok: false, reason: 'accept button vanished after confirm arm' };
    confirmBtn.click();
    const afterSecondTap = api.snapshot().contracts.active;
    const replaced = !!afterSecondTap && afterSecondTap.qty !== 99;

    // Abandon: active-contract line offers an explicit button that clears it.
    if (!api.openContractsUI('valdenmere')) return { ok: false, reason: 'contracts UI did not reopen for abandon' };
    const abandonBtn = document.querySelector('[data-action="abandon"]');
    if (!abandonBtn) return { ok: false, reason: 'no abandon button while contract active' };
    abandonBtn.click();
    const cleared = api.snapshot().contracts.active === null;

    api.closeUI();
    return { ok: notReplacedYet && replaced && cleared, notReplacedYet, replaced, cleared };
  });

  await browser.close();

  if (!outcome || !outcome.ok) {
    die(`contract-replace-abandon: ${outcome?.reason || JSON.stringify(outcome)}`);
  }
  console.log('QA_PASS: contract-replace-abandon');
}

// The city notice board shows the Road Chronicle from world_state.chronicle.
// The column is publicly writable, so markup in a headline must stay text.
async function checkChronicleBoard() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(async () => {
    // @ts-ignore
    const api = window.__QA.api;
    if (typeof api.setChronicle !== 'function') return { ok: false, reason: 'setChronicle QA helper missing' };
    const ready = await api.setChronicle({ editions: [
      { edition: 1, at: '2026-12-15T08:00:00.000Z', headlines: [{ kind: 'quiet', text: 'Older news from the roads' }] },
      { edition: 2, at: '2026-12-15T12:00:00.000Z', headlines: [
        { kind: 'big_haul', text: 'Ann hauls Silver Ore to Ashport' },
        { kind: 'glut', text: '<img src=x onerror="window.__pwned=1">Grain piles up' },
      ] },
    ] });
    if (!ready) return { ok: false, reason: 'chronicle module did not load' };
    if (!api.openContractsUI('valdenmere')) return { ok: false, reason: 'contracts UI did not open' };
    const box = document.querySelector('.cr-chronicle');
    if (!box) return { ok: false, reason: 'no .cr-chronicle section on the board' };
    const text = box.textContent || '';
    const shows = text.includes('Ann hauls Silver Ore to Ashport') && text.includes('Older news from the roads');
    const newestFirst = text.indexOf('Ann hauls') < text.indexOf('Older news');
    const escaped = !box.querySelector('img') && text.includes('<img');
    api.closeUI();
    // @ts-ignore
    return { ok: shows && newestFirst && escaped && !window.__pwned, shows, newestFirst, escaped };
  });

  await browser.close();

  if (!outcome || !outcome.ok) {
    die(`chronicle-board: ${outcome?.reason || JSON.stringify(outcome)}`);
  }
  console.log('QA_PASS: chronicle-board');
}

// Bank deposit buttons must scale with the player's wealth (10%/50%/100% of
// gold) rather than the old fixed +10/+50/+100, and a click must deposit the
// labelled amount.
async function checkBankDepositScaling() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(() => {
    // @ts-ignore
    const api = window.__QA.api;
    api.clearSave();
    api.setPlayer({ gold: 1000, capacity: 999 });
    if (typeof api.openBankUI !== 'function') return { ok: false, reason: 'openBankUI QA helper missing' };
    if (!api.openBankUI('valdenmere', 'deposit')) return { ok: false, reason: 'bank UI did not open' };

    const btns = [...document.querySelectorAll('[data-action="dep"]')];
    const amts = btns.map(b => Number(b.getAttribute('data-amt')));
    // 10% / 50% / 100% of 1000g.
    const scaled = JSON.stringify(amts) === JSON.stringify([100, 500, 1000]);
    if (!scaled) return { ok: false, reason: `unexpected deposit amounts: ${JSON.stringify(amts)}` };

    const goldBefore = api.snapshot().player.gold;
    // Click the +500 (half) button.
    btns.find(b => Number(b.getAttribute('data-amt')) === 500).click();
    const goldAfter = api.snapshot().player.gold;
    const deposited = goldBefore - goldAfter === 500;

    api.closeUI();
    return { ok: scaled && deposited, scaled, deposited, goldBefore, goldAfter };
  });

  await browser.close();

  if (!outcome || !outcome.ok) {
    die(`bank-deposit-scaling: ${outcome?.reason || JSON.stringify(outcome)}`);
  }
  console.log('QA_PASS: bank-deposit-scaling');
}

// The market footer must show what the pack sells for at THIS city, using
// sell-side quotes (not buy-side) and summed over current holdings.
async function checkPackValueReadout() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(() => {
    // @ts-ignore
    const api = window.__QA.api;
    api.clearSave();
    // setPlayer merges inv onto the starting pack, so zero every other good to
    // isolate the two items under test.
    api.setPlayer({ gold: 100, capacity: 999, inv: { coal: 0, grain: 0, food: 4, ore: 2, herbs: 0, potion: 0, relic: 0, ink: 0, gem: 0, copper: 0, silver: 0, gold: 0 } });
    if (!api.openMarketUI('valdenmere', 'buy')) return { ok: false, reason: 'market UI did not open' };

    const foot = document.querySelector('.cr-foot');
    const m = (foot?.textContent || '').match(/Pack sells here for ~(\d+)g/);
    if (!m) return { ok: false, reason: `no pack-value readout: ${foot?.textContent?.slice(0, 120)}` };
    const shown = Number(m[1]);

    // Independently sum sell quotes for the same holdings.
    const expectSell = (api.marketQuote('valdenmere', 'food').sell * 4) + (api.marketQuote('valdenmere', 'ore').sell * 2);
    const expectBuy = (api.marketQuote('valdenmere', 'food').buy * 4) + (api.marketQuote('valdenmere', 'ore').buy * 2);
    const matchesSell = shown === expectSell;
    const notBuy = shown !== expectBuy || expectSell === expectBuy;

    // Empty pack: readout disappears.
    api.setPlayer({ inv: { coal: 0, grain: 0, food: 0, ore: 0, herbs: 0, potion: 0, relic: 0, ink: 0, gem: 0, copper: 0, silver: 0, gold: 0 } });
    api.openMarketUI('valdenmere', 'buy');
    const emptyGone = !/Pack sells here/.test(document.querySelector('.cr-foot')?.textContent || '');

    api.closeUI();
    return { ok: matchesSell && notBuy && emptyGone, shown, expectSell, expectBuy, matchesSell, notBuy, emptyGone };
  });

  await browser.close();

  if (!outcome || !outcome.ok) {
    die(`pack-value-readout: ${outcome?.reason || JSON.stringify(outcome)}`);
  }
  console.log('QA_PASS: pack-value-readout');
}

// Contract board rows must show "You hold X/N" reflecting current inventory
// (green when the requirement is met) plus a "cheapest at" source hint.
async function checkContractBoardHints() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(() => {
    // @ts-ignore
    const api = window.__QA.api;
    api.clearSave();
    api.setActiveContract(null);

    // Empty pack: first job shows "You hold 0/N" and a "cheapest at" hint.
    // setPlayer merges inv, so zero every good explicitly (clearSave only wipes
    // localStorage, not the in-memory pack the in-page self-test left behind).
    api.setPlayer({ gold: 50, capacity: 999, inv: { coal: 0, grain: 0, food: 0, ore: 0, herbs: 0, potion: 0, relic: 0, ink: 0, gem: 0, copper: 0, silver: 0, gold: 0 } });
    if (!api.openContractsUI('valdenmere')) return { ok: false, reason: 'contracts UI did not open' };
    const firstCard = document.querySelector('.cr-list .cr-card[data-cidx]');
    if (!firstCard) return { ok: false, reason: 'no job cards' };
    const emptyText = firstCard.textContent || '';
    const showsZeroHold = /You hold 0\/\d+/.test(emptyText);
    const showsCheapest = /cheapest at /i.test(emptyText);

    // Read what the first job wants (data-want) and how many (from the title).
    const m = emptyText.match(/Deliver (\d+)×/);
    if (!m) return { ok: false, reason: `could not parse job qty: ${emptyText.slice(0, 80)}` };
    const needQty = Number(m[1]);
    const wantId = firstCard.getAttribute('data-want');
    if (!wantId) return { ok: false, reason: 'card missing data-want' };

    // Stock the requirement: the label must flip to met (green + ✓).
    const inv = {}; inv[wantId] = needQty;
    api.setPlayer({ inv, capacity: 999 });
    api.openContractsUI('valdenmere');
    const metCard = document.querySelector('.cr-list .cr-card[data-cidx]');
    const metText = metCard.textContent || '';
    const showsMet = new RegExp(`You hold ${needQty}/${needQty} ✓`).test(metText);
    const metSub = metCard.querySelector('.cr-card-sub[style*="86efac"]');
    const isGreen = !!metSub;

    api.closeUI();
    return { ok: showsZeroHold && showsCheapest && showsMet && isGreen, showsZeroHold, showsCheapest, showsMet, isGreen, wantId, needQty };
  });

  await browser.close();

  if (!outcome || !outcome.ok) {
    die(`contract-board-hints: ${outcome?.reason || JSON.stringify(outcome)}`);
  }
  console.log('QA_PASS: contract-board-hints');
}

// The navigate picker must show trip distance + ETA per destination so the
// player can judge a trip before committing, and the ETA must scale with boots.
async function checkNavPickerEta() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(() => {
    // @ts-ignore
    const api = window.__QA.api;
    api.clearSave();
    if (typeof api.openNavPicker !== 'function') return { ok: false, reason: 'openNavPicker QA helper missing' };

    // Slow boots: every destination shows a tiles + ETA line.
    api.setPlayer({ gear: { boots: 0 } });
    if (!api.openNavPicker('valdenmere')) return { ok: false, reason: 'nav picker did not open' };
    const slowBtns = [...document.querySelectorAll('#cr-nav-picker [data-city]')];
    if (slowBtns.length === 0) return { ok: false, reason: 'no destination buttons' };
    const parseEta = (btn) => {
      const m = (btn.textContent || '').match(/~(?:(\d+)m )?(\d+)s at/);
      if (!m) return null;
      return (Number(m[1] || 0) * 60) + Number(m[2]);
    };
    const slowEtas = slowBtns.map(parseEta);
    const allHaveTrip = slowEtas.every(e => e !== null && e > 0);
    const tilesShown = slowBtns.every(b => /~\d+ tiles/.test(b.textContent || ''));
    // Pick a reference destination to compare across boots tiers.
    const refCity = slowBtns[0].getAttribute('data-city');
    const slowEta = parseEta(slowBtns[0]);

    // Faster boots: same route, strictly shorter ETA.
    api.setPlayer({ gear: { boots: 3 } });
    api.openNavPicker('valdenmere');
    const fastBtn = document.querySelector(`#cr-nav-picker [data-city="${refCity}"]`);
    const fastEta = parseEta(fastBtn);
    const fasterIsQuicker = fastEta !== null && slowEta !== null && fastEta < slowEta;

    api.closeUI();
    return { ok: allHaveTrip && tilesShown && fasterIsQuicker, allHaveTrip, tilesShown, fasterIsQuicker, slowEta, fastEta };
  });

  await browser.close();

  if (!outcome || !outcome.ok) {
    die(`nav-picker-eta: ${outcome?.reason || JSON.stringify(outcome)}`);
  }
  console.log('QA_PASS: nav-picker-eta');
}

// The market PRICES tab must remember last-seen quotes per visited city, and
// those quotes must survive a save round-trip.
async function checkPriceLedger() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(() => {
    // @ts-ignore
    const api = window.__QA.api;
    api.clearSave();
    api.setPlayer({ gold: 500, capacity: 999 });

    // Visiting a market records that city's quotes.
    if (!api.openMarketUI('valdenmere', 'buy')) return { ok: false, reason: 'valdenmere market did not open' };
    if (!api.openMarketUI('ashport', 'buy')) return { ok: false, reason: 'ashport market did not open' };

    // The PRICES tab lists both visited cities; the current one is marked (here).
    api.openMarketUI('ashport', 'prices');
    const list = document.querySelector('.cr-list');
    const text = list?.textContent || '';
    const showsValden = /Valdenmere/.test(text);
    const showsAshport = /Ashport/.test(text) && /\(here\)/.test(text);

    // The recorded valdenmere sell quote must match a fresh quote for a spot item.
    const q = api.marketQuote('valdenmere', 'food');
    const led = api.priceLedger ? api.priceLedger() : null;
    const recordedSell = led?.valdenmere?.quotes?.food?.sell ?? null;
    const quoteMatches = recordedSell === q.sell;

    // Save round-trip: trigger an autosave, flush it, and confirm the serialized
    // save carries the ledger for both cities.
    api.marketBuy('food', 1, 'ashport'); // schedules an autosave
    api.flushAutosave();
    const save = api.readSave();
    const persisted = !!(save && save.player && save.player.priceLedger
      && save.player.priceLedger.valdenmere && save.player.priceLedger.ashport);

    api.closeUI();
    return { ok: showsValden && showsAshport && quoteMatches && persisted, showsValden, showsAshport, quoteMatches, persisted, recordedSell, qSell: q.sell };
  });

  await browser.close();

  if (!outcome || !outcome.ok) {
    die(`price-ledger: ${outcome?.reason || JSON.stringify(outcome)}`);
  }
  console.log('QA_PASS: price-ledger');
}

// The market panel must never clip its own footer or item list. The panel is
// capped (max-height + overflow:hidden), so unless the body/list flex-shrink,
// a long list pushes the footer past the clip edge and the list looks "cut
// off" with no scrollbar — which is exactly what happened on desktop, where
// .cr-list had a viewport-based max-height (62vh) inside a canvas-sized panel.
async function checkMarketPanelNotClipped() {
  const browser = await chromium.launch(launchOptions);

  for (const [name, viewport] of [
    ['desktop-720p', { width: 1280, height: 720 }],
    ['desktop-short', { width: 1280, height: 600 }],
  ]) {
    const page = await browser.newPage({ viewport });
    await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForFunction(() => {
      // @ts-ignore
      return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
    }, { timeout: 30_000 });

    const outcome = await page.evaluate(() => {
      // @ts-ignore
      const api = window.__QA.api;
      api.clearSave();
      api.setPlayer({ gold: 500, inv: { coal: 5, grain: 5, food: 5 }, capacity: 999 });
      if (!api.openMarketUI('valdenmere', 'buy')) return { ok: false, reason: 'market UI did not open' };
      const panel = document.querySelector('.cr-panel');
      const foot = document.querySelector('.cr-foot');
      const list = document.querySelector('.cr-list');
      if (!panel || !foot || !list) return { ok: false, reason: 'panel/foot/list missing' };
      const pr = panel.getBoundingClientRect();
      const fr = foot.getBoundingClientRect();
      const lr = list.getBoundingClientRect();
      // The footer must sit fully inside the panel's clip box, and the list's
      // box must end above the footer (i.e. the list shrank and scrolls instead
      // of overflowing past the clip edge).
      const footVisible = fr.bottom <= pr.bottom + 1 && fr.height > 0;
      const listInside = lr.bottom <= pr.bottom + 1;
      const listScrollable = list.scrollHeight > list.clientHeight
        ? (() => { list.scrollTop = 99999; return list.scrollTop > 0; })()
        : true;
      api.closeUI();
      return { ok: footVisible && listInside && listScrollable, footVisible, listInside, listScrollable, panelBottom: pr.bottom, footBottom: fr.bottom, listBottom: lr.bottom };
    });

    if (!outcome || !outcome.ok) {
      await browser.close();
      die(`market-panel-clipping (${name}): ${outcome?.reason || JSON.stringify(outcome)}`);
    }
    await page.close();
  }

  await browser.close();
  console.log('QA_PASS: market-panel-clipping');
}

// Every city must be reachable from every other by auto-nav. A route that
// wedges (auto-nav slides against an obstacle without progressing and never
// recovers) is a movement softlock — the player taps "Navigate To" and is
// stranded on the road. Drive all 12 ordered routes on foot and require each to
// arrive within a generous step budget; a stall aborts that route early.
async function checkAutoNavReachability() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => {
    // @ts-ignore
    return window.__QA && window.__QA.status && window.__QA.status !== 'pending';
  }, { timeout: 30_000 });

  const outcome = await page.evaluate(() => {
    // @ts-ignore
    const api = window.__QA.api;
    const CITIES = ['valdenmere', 'ashport', 'crosshaven', 'ironholt'];
    const failures = [];
    for (const from of CITIES) {
      for (const to of CITIES) {
        if (from === to) continue;
        api.teleportToCity(from);
        api.startAutoNav(to);
        let arrived = false, last = api.getPlayerPos(), frozen = 0;
        for (let i = 0; i < 200; i++) { // 200 chunks × 30 steps = generous
          api.walkSteps(30);
          const nav = api.getAutoNav();
          if (!nav.active) { arrived = true; break; }
          const p = api.getPlayerPos();
          if (Math.hypot(p.x - last.x, p.y - last.y) < 2) {
            if (++frozen >= 15) break; // stalled: no progress for 15 chunks
          } else frozen = 0;
          last = p;
        }
        if (!arrived) {
          const p = api.getPlayerPos();
          failures.push(`${from}->${to} wedged at (${Math.round(p.x)},${Math.round(p.y)})`);
        }
      }
    }
    return { ok: failures.length === 0, failures };
  });

  await browser.close();
  if (!outcome || !outcome.ok) {
    die(`autonav-reachability: ${outcome?.failures?.length || '?'} route(s) unreachable — ${(outcome?.failures || []).join('; ')}`);
  }
  console.log('QA_PASS: autonav-reachability (all 12 routes)');
}

function withParam(url, k, v) {
  const u = new URL(url);
  u.searchParams.set(k, v);
  return u.href;
}

// three.js 3D world: the renderer boots, draws a non-blank frame, and the
// world↔screen mapping that overlays and taps rely on round-trips — proven
// with a real pointerdown on the canvas that must path the player to the clicked tile.
async function check3DRenderer() {
  // Software WebGL so the check is deterministic on GPU-less CI runners.
  const browser = await chromium.launch({
    ...launchOptions,
    args: [...(launchOptions.args || []), '--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && (e.stack || e.message) || e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await page.goto(withParam(activeUrl, 'r', '3d'), { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => window.__QA && window.__QA.status !== 'pending'
    && window.__QA.renderer && window.__QA.renderer().status !== 'pending', { timeout: 30_000 });
  const r = await page.evaluate(() => window.__QA.renderer());
  if (r.status !== 'active') { await browser.close(); die(`renderer-3d: expected status 'active', got ${JSON.stringify(r)}`); }
  if (!(r.chunks > 0 && r.buildings > 0)) { await browser.close(); die(`renderer-3d: empty scene ${JSON.stringify(r)}`); }

  // Put the player on open city floor and find an open floor tile 4 tiles south.
  const setup = await page.evaluate(() => {
    const api = window.__QA.api;
    api.teleportToCity('valdenmere');
    api.step(1 / 60);
    const { tile } = api.qaView();
    const snap = api.snapshot();
    const px = Math.floor(snap.player.x / tile), py = Math.floor(snap.player.y / tile);
    // Taps near a trader open trade, near an NPC start a chat — keep clear.
    const busy = [...api.qaAiTraders(), ...api.getNpcEntities()].filter(o => Number.isFinite(o.x));
    // A floor tap within ±4 tiles of a building tile opens that building
    // (tap-to-interact), so the target must be clear of those too.
    const ACTION_TILES = [6, 7, 8, 12, 13, 14, 15, 16, 18, 19];
    const nearBuilding = (tx, ty) => {
      for (let oy = -4; oy <= 4; oy++) for (let ox = -4; ox <= 4; ox++) {
        if (ACTION_TILES.includes(api.qaTileAt(tx + ox, ty + oy)) || api.qaSlotAt(tx + ox, ty + oy)) return true;
      }
      return false;
    };
    for (let d = 3; d <= 14; d++) {
      for (const [dx, dy] of [[0, d], [d, 0], [-d, 0], [0, -d], [d, d], [-d, d], [d, -d], [-d, -d]]) {
        const tx = px + dx, ty = py + dy;
        if (nearBuilding(tx, ty)) continue;
        // Wagons span ~3 tiles plus the horse, so give traders a wider berth.
        let open = !busy.some(o => Math.hypot(o.x - (tx + 0.5) * tile, o.y - (ty + 0.5) * tile) < tile * (o.state ? 6 : 4));
        for (let oy = -1; oy <= 1 && open; oy++) for (let ox = -1; ox <= 1; ox++) {
          // Open floor only: a tap on a building footprint (even an unbuilt
          // one, which is plain floor) rightly opens that building instead.
          if (![4, 9, 1].includes(api.qaTileAt(tx + ox, ty + oy)) || api.qaSlotAt(tx + ox, ty + oy)) { open = false; break; }
        }
        if (open) return { tx, ty, tile };
      }
    }
    return null;
  });
  if (!setup) { await browser.close(); die('renderer-3d: no open floor tile near the city centre'); }
  // Let the camera settle (it eases after the player) and a few 3D frames render.
  await page.waitForFunction(({ tx, ty, tile }) => {
    const p = window.__QA.api.qaW2S((tx + 0.5) * tile, (ty + 0.5) * tile);
    const prev = window.__qaPrevW2S; window.__qaPrevW2S = p;
    return prev && Math.abs(prev.x - p.x) < 0.01 && Math.abs(prev.y - p.y) < 0.01;
  }, setup, { timeout: 10_000, polling: 100 });

  const outcome = await page.evaluate(({ tx, ty, tile }) => {
    const api = window.__QA.api;
    const wx = (tx + 0.5) * tile, wy = (ty + 0.5) * tile;
    const s = api.qaW2S(wx, wy);
    const back = api.qaS2W(s.x, s.y);
    const tapWorld = back;
    // Non-blank frame: sample the WebGL canvas and count distinct colours.
    const gl = document.getElementById('world3d');
    const c = document.createElement('canvas'); c.width = 64; c.height = 36;
    const g = c.getContext('2d'); g.drawImage(gl, 0, 0, 64, 36);
    const px = g.getImageData(0, 0, 64, 36).data;
    const colors = new Set();
    for (let i = 0; i < px.length; i += 4) colors.add((px[i] >> 3) << 10 | (px[i + 1] >> 3) << 5 | (px[i + 2] >> 3));
    return { wx, wy, s, back, tapWorld, colors: colors.size };
  }, setup);
  if (outcome.colors < 12) { await browser.close(); die(`renderer-3d: WebGL frame looks blank (${outcome.colors} colours)`); }
  const err = Math.hypot(outcome.back.x - outcome.wx, outcome.back.y - outcome.wy);
  if (err > 1.5) { await browser.close(); die(`renderer-3d: w2s→s2w round trip off by ${err.toFixed(2)}px (${JSON.stringify(outcome)})`); }

  // Project and tap in the same JS turn so no camera movement can slip in
  // between (a real pointerdown on #game, through the game's own handler).
  const target = await page.evaluate(({ wx, wy }) => {
    const api = window.__QA.api;
    const s = api.qaW2S(wx, wy), view = api.qaView();
    const game = document.getElementById('game');
    const r = game.getBoundingClientRect();
    game.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0,
      clientX: r.left + s.x * r.width / view.w, clientY: r.top + s.y * r.height / view.h,
    }));
    return api.qaClickTarget();
  }, outcome);
  const tapState = target ? null : await page.evaluate(({ wx, wy }) => {
    const api = window.__QA.api;
    const near = api.qaAiTraders().map(t => ({ id: t.id, state: t.state, d: Math.round(Math.hypot(t.x - wx, t.y - wy)) })).sort((a, b) => a.d - b.d)[0];
    return { dialog: document.getElementById('ui-root').innerText.slice(0, 60), bubble: api.getNpcBubble(), nearestTrader: near };
  }, outcome);

  // HTML dialogs (#ui-root) must stay above the HUD canvas once the WebGL
  // canvas is inserted, or their buttons never receive clicks.
  const dialog = await page.evaluate(() => {
    window.__QA.api.openBankUI('valdenmere', 'deposit');
    const btn = document.querySelector('#ui-root button');
    if (!btn) return { ok: false, why: 'bank dialog rendered no button' };
    const b = btn.getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return { ok: !!(hit && hit.closest('#ui-root')), why: `top element is ${hit ? (hit.id || hit.tagName) : 'none'}` };
  });
  await browser.close();
  if (!dialog.ok) die(`renderer-3d: dialog buttons are covered — ${dialog.why}`);
  if (!target) die(`renderer-3d: clicking the 3D view did not start click-to-move (tap resolved to ${JSON.stringify(outcome.tapWorld)}, wanted ${outcome.wx},${outcome.wy}; state ${JSON.stringify(tapState)})`);
  const miss = Math.hypot(target.x - outcome.wx, target.y - outcome.wy);
  if (miss > setup.tile) die(`renderer-3d: click landed ${miss.toFixed(1)}px from the clicked tile (target ${JSON.stringify(target)}, wanted ${outcome.wx},${outcome.wy})`);
  if (errors.length) die(`renderer-3d: console/page errors:\n- ${errors.join('\n- ')}`);
  console.log(`QA_PASS: renderer-3d (${r.chunks} chunks, ${r.buildings} buildings, ${outcome.colors} colours)`);
}

// ?r=2d opts out: no WebGL canvas, the classic 2D renderer keeps drawing.
async function check2DOptOut() {
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.goto(withParam(activeUrl, 'r', '2d'), { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => window.__QA && window.__QA.renderer && window.__QA.renderer().status !== 'pending', { timeout: 30_000 });
  const out = await page.evaluate(() => ({ r: window.__QA.renderer(), gl: !!document.getElementById('world3d') }));
  await browser.close();
  if (out.r.status !== 'off' || out.gl) die(`renderer-2d-optout: expected 2D only, got ${JSON.stringify(out)}`);
  console.log('QA_PASS: renderer-2d-optout');
}

(async () => {
  let server = null;

  // Auto-start embedded server when no custom URL given
  // This makes `npm test` self-contained — no need for a separate `npm run serve`
  if (!process.argv[2] && !process.env.QA_URL) {
    const PORT = 8080;
    // Resolve repo root: ops/scripts/qa_selftest.mjs → ../../.. = repo root
    const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
    try {
      server = await startServer(ROOT, PORT);
    } catch (e) {
      if (e.code === 'EADDRINUSE') {
        console.log(`[QA] Port ${PORT} already in use — using existing server`);
      } else {
        die(`Failed to start local server: ${e.message}`);
      }
    }
    activeUrl = `http://127.0.0.1:${PORT}/?qa=1`;
  }

  try {
    await runOnce({
      name: 'desktop',
      contextOptions: { viewport: { width: 1280, height: 720 } },
    });

    await runOnce({
      name: 'mobile-iphone',
      contextOptions: { ...devices['iPhone 12'] },
    });

    await checkMarketScrollPreservation();
    await checkSellTabFiltering();
    await checkMobileMarketQtyButtons();
    await checkContractReplaceAndAbandon();
    await checkChronicleBoard();
    await checkBankDepositScaling();
    await checkNavPickerEta();
    await checkContractBoardHints();
    await checkPackValueReadout();
    await checkPriceLedger();
    await checkMarketPanelNotClipped();
    await checkAutoNavReachability();
    await check3DRenderer();
    await check2DOptOut();

    console.log('QA_PASS: all');
  } finally {
    if (server) server.close();
  }
})();
