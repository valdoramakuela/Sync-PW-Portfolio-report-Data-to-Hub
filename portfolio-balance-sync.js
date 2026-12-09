/**
 * Propertyware -> HubSpot portfolio balance sync
 * Rebuilds the "Management" screen numbers from general ledger transactions.
 *
 * Flow: list portfolios -> pull GL transactions per portfolio -> bucket by GL account
 *       -> compute roll-ups -> batch upsert into HubSpot.
 *
 * Node 18+ (built-in fetch).
 * Test one portfolio:
 *   node portfolio-balance-sync.js --name="1114 8th St" --raw   # inspect GL, build BUCKETS
 *   node portfolio-balance-sync.js --name="1114 8th St" --dry   # compute, print, no HubSpot write
 *   node portfolio-balance-sync.js --name="1114 8th St"         # compute + upsert to HubSpot
 * Flags: --portfolio=<id> | --name=<text> | --dry | --raw | --since=YYYY-MM-DD (history start for Previous Balance)
 *
 * VERIFY against the Propertyware OpenAPI spec before first run:
 *   - GL endpoint needs postDateStart/postDateEnd, max 30 days per call (handled by windowing)
 *   - GL transaction field names (amount, glAccountID, postDate, type)
 */

const CONFIG = {
  pw: {
    base: "https://api.propertyware.com/pw/api/rest/v1",
    headers: {
      "x-propertyware-client-id": process.env.PW_CLIENT_ID,
      "x-propertyware-client-secret": process.env.PW_CLIENT_SECRET,
      "x-propertyware-system-id": process.env.PW_SYSTEM_ID,
      "Content-Type": "application/json",
    },
    pageSize: 500,
  },
  hs: {
    token: process.env.HUBSPOT_ACCESS_TOKEN,
    // Object that holds one record per portfolio (custom object or companies).
    objectType: process.env.HS_OBJECT_TYPE || "companies",
    idProperty: "pw_portfolio_id", // must be a unique-value property
  },
  concurrency: 3,
};

// ---- GL account -> bucket mapping (FILL IN from your chart of accounts) ----
// Each bucket feeds one line on the Management screen.
const BUCKETS = {
  income: new Set([/* glAccountIDs for rent income, fees collected, etc. */]),
  expense: new Set([/* glAccountIDs for bills / maintenance expense */]),
  mgmtFee: new Set([/* glAccountIDs for management fee income */]),
  escrow: new Set([/* glAccountIDs for security deposit / escrow liability */]),
  adjustment: new Set([/* glAccountIDs for adjustments to owner payment */]),
};

// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(url, opts = {}, attempt = 0) {
  const res = await fetch(url, opts);
  if ((res.status === 429 || res.status >= 500) && attempt < 5) {
    const wait = Number(res.headers.get("retry-after")) * 1000 || 500 * 2 ** attempt;
    await sleep(wait);
    return request(url, opts, attempt + 1);
  }
  if (!res.ok) throw new Error(`${res.status} ${url}: ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? null : res.json();
}

// ---- Propertyware -----------------------------------------------------------
async function pwGetAll(path, params = {}) {
  const out = [];
  for (let offset = 0; ; offset += CONFIG.pw.pageSize) {
    const qs = new URLSearchParams({ ...params, offset, limit: CONFIG.pw.pageSize });
    const page = await request(`${CONFIG.pw.base}${path}?${qs}`, { headers: CONFIG.pw.headers });
    out.push(...page);
    if (page.length < CONFIG.pw.pageSize) break;
  }
  return out;
}

const getPortfolios = () => pwGetAll("/portfolios");

// The GL endpoint requires a post date range of at most 30 days, so history is pulled in windows.
const MAX_SPAN_DAYS = 29; // start + 29 = 30 days inclusive
const isoDate = (d) => d.toISOString().slice(0, 10);
const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return isoDate(d);
};

async function getGLTransactions(portfolioId, startDate, endDate) {
  const seen = new Map();
  for (let from = startDate; from <= endDate; from = addDays(from, MAX_SPAN_DAYS + 1)) {
    const to = addDays(from, MAX_SPAN_DAYS) < endDate ? addDays(from, MAX_SPAN_DAYS) : endDate;
    const page = await pwGetAll("/accounting/generalledger", {
      portfolioID: portfolioId,
      postDateStart: from,
      postDateEnd: to,
    });
    for (const t of page) seen.set(t.id ?? `${from}:${seen.size}`, t); // de-dupe by id
  }
  return [...seen.values()];
}

// ---- Roll-up logic ------------------------------------------------------------
function bucketOf(txn) {
  for (const [name, ids] of Object.entries(BUCKETS)) if (ids.has(txn.glAccountID)) return name;
  return null;
}

function computeSummary(txns, periodStart, periodEnd) {
  const s = { previousBalance: 0, income: 0, expenses: 0, mgmtFees: 0, escrow: 0, adjustments: 0 };

  for (const t of txns) {
    const amt = Number(t.amount) || 0; // VERIFY sign convention (credit/debit)
    const bucket = bucketOf(t);
    if (!bucket) continue;
    const post = t.postDate;
    const inPeriod = post >= periodStart && post <= periodEnd;

    if (bucket === "escrow") { s.escrow += amt; continue; } // escrow is a running total, not period
    if (post < periodStart) {
      if (bucket === "income") s.previousBalance += amt;
      else if (bucket === "expense" || bucket === "mgmtFee") s.previousBalance -= amt;
      continue;
    }
    if (!inPeriod) continue;
    if (bucket === "income") s.income += amt;
    else if (bucket === "expense") s.expenses += amt;
    else if (bucket === "mgmtFee") s.mgmtFees += amt;
    else if (bucket === "adjustment") s.adjustments += amt;
  }

  const endingBalance = s.previousBalance + s.income - s.expenses - s.mgmtFees;
  // VERIFY: Due To / Available To Portfolio logic against the UI (reserve, escrow, unpaid bills).
  const dueToPortfolio = endingBalance - s.adjustments;
  const r = (n) => Math.round(n * 100) / 100;

  return {
    previous_balance: r(s.previousBalance),
    income: r(s.income),
    expenses: r(s.expenses),
    mgmt_fees: r(s.mgmtFees),
    ending_balance: r(endingBalance),
    adjustments_to_owner_payment: r(s.adjustments),
    held_in_escrow: r(s.escrow),
    due_to_portfolio: r(dueToPortfolio),
    available_to_portfolio: r(dueToPortfolio), // refine once rule is confirmed
  };
}

// ---- HubSpot ----------------------------------------------------------------
async function hsBatchUpsert(rows) {
  const url = `https://api.hubapi.com/crm/v3/objects/${CONFIG.hs.objectType}/batch/upsert`;
  for (let i = 0; i < rows.length; i += 100) {
    const inputs = rows.slice(i, i + 100).map((r) => ({
      idProperty: CONFIG.hs.idProperty,
      id: String(r.portfolioId),
      properties: { [CONFIG.hs.idProperty]: String(r.portfolioId), ...r.properties },
    }));
    await request(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${CONFIG.hs.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ inputs }),
    });
    await sleep(150);
  }
}

// ---- Orchestration ----------------------------------------------------------
function monthRange(d = new Date()) {
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  const iso = (x) => x.toISOString().slice(0, 10);
  return { start: iso(new Date(Date.UTC(y, m, 1))), end: iso(new Date(Date.UTC(y, m + 1, 0))) };
}

async function pool(items, size, fn) {
  const results = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (i < items.length) {
        const idx = i++;
        try { results[idx] = await fn(items[idx]); }
        catch (e) { console.error(`portfolio ${items[idx].id} failed:`, e.message); }
      }
    })
  );
  return results.filter(Boolean);
}

function arg(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

// Debug view: totals per GL account so you can build the BUCKETS map.
function printAccountBreakdown(txns) {
  const byAcct = {};
  for (const t of txns) {
    const k = `${t.glAccountID} | ${t.glAccountName || t.glAccountNumber || ""}`;
    byAcct[k] ??= { count: 0, total: 0 };
    byAcct[k].count++;
    byAcct[k].total += Number(t.amount) || 0;
  }
  console.table(byAcct);
  console.log("First 3 raw transactions (check field names / signs):");
  console.log(JSON.stringify(txns.slice(0, 3), null, 2));
}

async function main() {
  const dry = process.argv.includes("--dry");
  const raw = process.argv.includes("--raw");
  const idArg = arg("portfolio"); // --portfolio=123456
  const nameArg = arg("name");    // --name="1114 8th St"
  const { start, end } = monthRange();
  const historyStart = arg("since") || process.env.HISTORY_START || "2025-01-01";

  let portfolios = await getPortfolios();
  if (idArg) portfolios = portfolios.filter((p) => String(p.id) === idArg);
  else if (nameArg) portfolios = portfolios.filter((p) => (p.name || "").toLowerCase().includes(nameArg.toLowerCase()));
  else portfolios = portfolios.filter((p) => p.active);

  if (!portfolios.length) throw new Error("No matching portfolio");
  console.log(`${portfolios.length} portfolio(s), period ${start} -> ${end}, history from ${historyStart}`);
  portfolios.slice(0, 5).forEach((p) => console.log(`  ${p.id}  ${p.name}`));

  if (raw) {
    // Step 1: inspect the raw ledger for one portfolio. No HubSpot calls.
    const p = portfolios[0];
    const txns = await getGLTransactions(p.id, historyStart, end);
    console.log(`${txns.length} GL transactions for ${p.name}`);
    return printAccountBreakdown(txns);
  }

  const rows = await pool(portfolios, CONFIG.concurrency, async (p) => {
    const txns = await getGLTransactions(p.id, historyStart, end);
    const summary = computeSummary(txns, start, end);
    return {
      portfolioId: p.id,
      properties: {
        name: p.name,
        ...summary,
        balance_as_of: new Date().toISOString().slice(0, 10),
        period_start: start,
        period_end: end,
      },
    };
  });

  if (dry) return console.log(JSON.stringify(rows, null, 2));
  await hsBatchUpsert(rows);
  console.log(`Upserted ${rows.length} portfolio(s)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
