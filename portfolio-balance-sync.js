/**
 * Propertyware -> HubSpot Portfolio Balance Sync (consolidated)
 *
 * MODES (MODE env, or --raw / --dry flags; default raw):
 *   raw  = Inspect GL account totals and unpaid bills for the first selected portfolio.
 *   dry  = Calculate balances + unpaid bills as of today, print them, change nothing.
 *   live = Update EXISTING HubSpot Portfolio records only (never creates records).
 *
 * "As of" date:
 *   Balances are cumulative through today (AS_OF_DATE / --asof=YYYY-MM-DD to override;
 *   REPORT_TIMEZONE picks which timezone defines "today", default UTC).
 *
 * Fetch strategy (FETCH_MODE env: bulk | per_portfolio):
 *   bulk          (default when syncing all portfolios) pulls the whole general ledger and
 *                 all unpaid bills once, then groups them by portfolio. A few hundred API
 *                 calls in total.
 *   per_portfolio (default when a portfolio is selected) pulls each portfolio separately.
 *
 * Live mode only UPDATES existing HubSpot records (matched by portfolio abbreviation:
 * Propertyware "Portfolio Abbreviation" = HubSpot geekly_portfolio_abbreviation), in batches
 * of 100, and skips records whose values have not changed.
 *
 * Optional env:
 *   SHOW_NAMES           comma-separated names to print in full during bulk runs
 *   HISTORY_START        GL history start (default 2025-01-01)
 *   ADD_BACK_OWNER_DRAWS "true" if the Propertyware balance does NOT reflect owner draws (default false)
 *   HS_ASOF_PROPERTY     HubSpot date property to stamp with the as-of date (default: none)
 *   P_ID / P_NAME        Portfolio selection (or --portfolio= / --name=)
 *
 * Node.js 20+
 */

"use strict";

const CONFIG = {
  pw: {
    base: "https://api.propertyware.com/pw/api/rest/v1",
    headers: {
      "x-propertyware-client-id": process.env.PW_CLIENT_ID,
      "x-propertyware-client-secret": process.env.PW_CLIENT_SECRET,
      "x-propertyware-system-id": process.env.PW_SYSTEM_ID,
      Accept: "application/json",
      "Content-Type": "application/json"
    },
    pageSize: 500
  },

  hs: {
    base: "https://api.hubapi.com",
    token: process.env.HUBSPOT_ACCESS_TOKEN,
    objectType: process.env.HS_OBJECT_TYPE || "2-11351437",
    nameProperty: "geekly_portfolio_name",
    abbreviationProperty: "geekly_portfolio_abbreviation",
    balanceProperty: "total_portfolio_balance",
    unpaidBillsProperty: "unpaid_bills_by_portfolio",
    asOfProperty: process.env.HS_ASOF_PROPERTY || ""
  },

  addBackOwnerDraws:
    String(process.env.ADD_BACK_OWNER_DRAWS || "false").toLowerCase() === "true",

  requestTimeout: 180000
};


// ============================================================
// GL ACCOUNT MAPPING (by glaccountID)
// ============================================================
//
// The portfolio balance is computed on a CASH basis from the operating bank
// account: every payment in or out of the portfolio posts a debit/credit to
// BANK-OPER, so the running net of that account is the balance. This does not
// depend on classifying every income/expense account (RENT, REPAIR, LEASEFEE...).
//
// cashOper    = operating bank account(s) whose net debits make up the balance.
// escrow      = bank account(s) holding security deposits (debit-positive).
// ownerDraw   = owner draw account (draws also credit the bank, so they are
//               already inside the bank balance).
// mgmtFee     = reporting only.
// adjustment  = "Adjustments to Owner Payment" accounts (if any).
// heldFunds   = accounts whose cash is in the bank but not the portfolio's.
//
// Verify cashOper/escrow IDs in raw mode (see the "bucket" column).

const BUCKETS = {
  cashOper: new Set([
    1822294066 // BANK-OPER
  ]),

  escrow: new Set([]),

  ownerDraw: new Set([
    1822294094 // OWNDRW
  ]),

  mgmtFee: new Set([
    1822294101 // MANAGE
  ]),

  adjustment: new Set([]),

  // Non-bank accounts whose cash sits in the operating bank account but is NOT
  // portfolio money (e.g. tenant prepayments, security deposits held there).
  // Their cash effect is subtracted from the balance. Fill in from the
  // "WHERE THE BANK BALANCE COMES FROM" table.
  heldFunds: new Set([
    1822294073, // SECDEP: tenant security deposits
    1822294067, // BANK-SECDEP: security deposit bank (offsets SECDEP when deposits are swept)
    1822294075, // PREPAY: tenant prepayments
    2567962624  // RAMP: matched the Propertyware balance for Mitchell Dobbs; confirm what it is
  ])
};


// ============================================================
// ENVIRONMENT VALIDATION
// ============================================================

function requireEnvironment(name) {
  const value = process.env[name];

  if (!value || !String(value).trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

requireEnvironment("PW_CLIENT_ID");
requireEnvironment("PW_CLIENT_SECRET");
requireEnvironment("PW_SYSTEM_ID");


// ============================================================
// GENERAL HELPERS
// ============================================================

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function normalizeName(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// Propertyware "Portfolio Abbreviation". The REST field is expected to be "abbreviation";
// the alternatives are a safety net. Raw mode prints the full record to confirm.
function portfolioAbbreviation(portfolio) {
  for (const key of ["abbreviation", "portfolioAbbreviation", "Abbreviation"]) {
    const value = portfolio?.[key];

    if (value !== null && value !== undefined && String(value).trim()) {
      return String(value).trim();
    }
  }

  return "";
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function addDays(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return isoDate(date);
}

function arg(name) {
  const prefix = `--${name}=`;
  const found = process.argv.find(value => value.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

function getMode() {
  if (process.argv.includes("--raw")) return "raw";
  if (process.argv.includes("--dry")) return "dry";
  return String(process.env.MODE || "raw").toLowerCase();
}

// YYYY-MM-DD for "today" in the given IANA timezone.
function todayInTimezone(timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

// Balances are reported as of this date; the "month" is the month containing it.
function reportDates() {
  const asOf =
    arg("asof") ||
    process.env.AS_OF_DATE ||
    todayInTimezone(process.env.REPORT_TIMEZONE || "UTC");

  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    throw new Error(`Invalid as-of date "${asOf}". Use YYYY-MM-DD.`);
  }

  return { start: `${asOf.slice(0, 8)}01`, asOf };
}


// ============================================================
// HTTP REQUEST HELPER
// ============================================================


async function request(url, options = {}, attempt = 0) {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    CONFIG.requestTimeout
  );

  const method = String(options.method || "GET").toUpperCase();

  let response;

  try {
    response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

  } catch (error) {
    clearTimeout(timeout);

    // Retry timed-out GET requests only.
    // Do not retry writes because their outcome may be uncertain.
    if (
      error.name === "AbortError" &&
      method === "GET" &&
      attempt < 3
    ) {
      const wait = 2000 * (attempt + 1);

      console.warn(
        `Propertyware request timed out. ` +
        `Retry ${attempt + 1}/3 in ${wait / 1000}s.`
      );

      await sleep(wait);

      return request(url, options, attempt + 1);
    }

    throw error;

  } finally {
    clearTimeout(timeout);
  }

  // Retry rate limits and temporary server errors.
  if (
    (response.status === 429 || response.status >= 500) &&
    method === "GET" &&
    attempt < 3
  ) {
    const retryAfter = Number(
      response.headers.get("retry-after")
    );

    const wait = retryAfter > 0
      ? retryAfter * 1000
      : 2000 * (attempt + 1);

    console.warn(
      `HTTP ${response.status}. ` +
      `Retry ${attempt + 1}/3 in ${wait / 1000}s.`
    );

    await sleep(wait);

    return request(url, options, attempt + 1);
  }

  if (!response.ok) {
    const body = await response.text();

    throw new Error(
      `HTTP ${response.status} ${url}: ${body.slice(0, 1000)}`
    );
  }

  if (response.status === 204) return null;

  return response.json();
}

// ============================================================
// PROPERTYWARE API
// ============================================================

function extractArray(payload) {
  if (Array.isArray(payload)) return payload;

  if (payload && typeof payload === "object") {
    const keys = ["data", "items", "results", "portfolios", "transactions", "bills"];
    const nestedKeys = keys.slice(1);

    for (const key of keys) {
      if (Array.isArray(payload[key])) return payload[key];

      if (payload[key] && typeof payload[key] === "object") {
        for (const nested of nestedKeys) {
          if (Array.isArray(payload[key][nested])) return payload[key][nested];
        }
      }
    }
  }

  throw new Error("Unrecognized Propertyware API response. Expected an array.");
}

async function pwGetAll(path, params = {}) {
  const records = [];

  for (let offset = 0; ; offset += CONFIG.pw.pageSize) {
    const query = new URLSearchParams({
      ...Object.fromEntries(
        Object.entries(params).map(([key, value]) => [key, String(value)])
      ),
      offset: String(offset),
      limit: String(CONFIG.pw.pageSize)
    });

    const payload = await request(`${CONFIG.pw.base}${path}?${query}`, {
      headers: CONFIG.pw.headers
    });

    const page = extractArray(payload);
    records.push(...page);

    console.log(`Retrieved ${records.length} records from ${path}.`);

    if (page.length < CONFIG.pw.pageSize) break;
  }

  return records;
}

async function getPortfolios() {
  console.log("Retrieving Propertyware portfolios.");
  return pwGetAll("/portfolios");
}


// ============================================================
// PROPERTYWARE GENERAL LEDGER (30-day windows)
// ============================================================

const MAX_SPAN_DAYS = 7;

async function getGLTransactions(portfolioId, startDate, endDate) {
  const transactions = new Map();

  for (
    let from = startDate;
    from <= endDate;
    from = addDays(from, MAX_SPAN_DAYS + 1)
  ) {
    const proposedEnd = addDays(from, MAX_SPAN_DAYS);
    const to = proposedEnd < endDate ? proposedEnd : endDate;

    console.log(`Retrieving GL: portfolio ${portfolioId}, ${from} -> ${to}`);

    const page = await pwGetAll("/accounting/generalledger", {
      portfolioID: portfolioId,
      postDateStart: from,
      postDateEnd: to
    });

    for (const transaction of page) {
      const key =
        transaction.id !== undefined && transaction.id !== null
          ? String(transaction.id)
          : JSON.stringify(transaction);

      transactions.set(key, transaction);
    }
  }

  return [...transactions.values()];
}

// Pulls the whole ledger (all portfolios) window by window and groups compact
// entries by portfolio. Used for all-portfolio runs instead of ~23 calls per portfolio.
async function getGLEntriesByPortfolio(startDate, endDate) {
  const byPortfolio = new Map();
  const seen = new Set();
  let transactionCount = 0;

  for (
    let from = startDate;
    from <= endDate;
    from = addDays(from, MAX_SPAN_DAYS + 1)
  ) {
    const proposedEnd = addDays(from, MAX_SPAN_DAYS);
    const to = proposedEnd < endDate ? proposedEnd : endDate;

    console.log(`Retrieving full GL: ${from} -> ${to}`);

    const page = await pwGetAll("/accounting/generalledger", {
      postDateStart: from,
      postDateEnd: to
    });

    for (const transaction of page) {
      const key =
        transaction.id !== undefined && transaction.id !== null
          ? String(transaction.id)
          : JSON.stringify(transaction);

      if (seen.has(key)) continue;
      seen.add(key);
      transactionCount++;

      for (const entry of transaction.glentries || []) {
        if (entry.portfolioID === null || entry.portfolioID === undefined) continue;

        const portfolioKey = String(entry.portfolioID);

        if (!byPortfolio.has(portfolioKey)) byPortfolio.set(portfolioKey, []);

        byPortfolio.get(portfolioKey).push({
          transactionId: transaction.id ?? null,
          transactionDate: transaction.txDate || null,
          accountId: entry.glaccountID ?? null,
          debit: Number(entry.debit || 0),
          credit: Number(entry.credit || 0)
        });
      }
    }

    console.log(`  running total: ${transactionCount} transactions`);
  }

  return { byPortfolio, transactionCount };
}

function flattenGLEntries(transactions) {
  const entries = [];

  for (const transaction of transactions) {
    const glEntries = Array.isArray(transaction.glentries)
      ? transaction.glentries
      : [];

    for (const entry of glEntries) {
      entries.push({
        transactionId: transaction.id ?? null,
        transactionDate: transaction.txDate || null,
        transactionType: transaction.transactionType || "",
        transactionComment: transaction.comment || "",
        glEntryId: entry.id ?? null,
        portfolioId: entry.portfolioID ?? null,
        accountCode: String(entry.glaccountCode || "UNKNOWN").toUpperCase(),
        accountId: entry.glaccountID ?? null,
        accountName: entry.glaccountName || "",
        debit: Number(entry.debit || 0),
        credit: Number(entry.credit || 0),
        entryComment: entry.comment || ""
      });
    }
  }

  return entries;
}


// ============================================================
// RAW GL DIAGNOSTICS
// ============================================================

function printAccountBreakdown(transactions, portfolioId) {
  // A transaction can touch several portfolios; show only this portfolio's entries.
  const entries = flattenGLEntries(transactions).filter(
    e => e.portfolioId === null || String(e.portfolioId) === String(portfolioId)
  );

  if (!entries.length) {
    throw new Error("No nested GL entries found. Check the Propertyware API response.");
  }

  const accounts = new Map();

  for (const entry of entries) {
    const key = `${entry.accountCode} | ${entry.accountId}`;

    if (!accounts.has(key)) {
      accounts.set(key, {
        accountCode: entry.accountCode,
        accountId: entry.accountId,
        count: 0,
        debit: 0,
        credit: 0
      });
    }

    const account = accounts.get(key);
    account.count++;
    account.debit += entry.debit;
    account.credit += entry.credit;
  }

  const breakdown = [...accounts.values()]
    .map(a => ({
      accountCode: a.accountCode,
      accountId: a.accountId,
      count: a.count,
      debit: roundMoney(a.debit),
      credit: roundMoney(a.credit),
      netDebit: roundMoney(a.debit - a.credit),
      bucket:
        Object.keys(BUCKETS).filter(b => BUCKETS[b].has(Number(a.accountId))).join("+") ||
        "UNMAPPED"
    }))
    .sort((a, b) => a.accountCode.localeCompare(b.accountCode));

  const totals = entries.reduce(
    (result, entry) => {
      result.debit += entry.debit;
      result.credit += entry.credit;
      return result;
    },
    { debit: 0, credit: 0 }
  );

  console.log("\n======================================");
  console.log("PROPERTYWARE GL ACCOUNT BREAKDOWN");
  console.log("======================================");
  console.table(breakdown);

  console.log("\n======================================");
  console.log("GL TOTALS");
  console.log("======================================");
  console.table([{
    transactions: transactions.length,
    glEntries: entries.length,
    totalDebits: roundMoney(totals.debit),
    totalCredits: roundMoney(totals.credit),
    difference: roundMoney(totals.debit - totals.credit)
  }]);

  console.log("\n======================================");
  console.log("FIRST 10 FLATTENED GL ENTRIES");
  console.log("======================================");
  console.log(JSON.stringify(entries.slice(0, 10), null, 2));

  console.log("\nRaw GL inspection completed.");
}


// Explains the operating bank balance by the accounts on the other side of each
// bank entry. In a balanced transaction, bank net debit = net credit of the other
// entries, so this table adds up to the bank balance and shows what it is made of
// (rent, repairs, security deposits, prepayments, ...).
function printBalanceDecomposition(transactions, portfolioId, asOf) {
  const rows = new Map();
  let bankNet = 0;

  for (const t of transactions) {
    if (!t.txDate || t.txDate > asOf) continue;

    for (const e of t.glentries || []) {
      if (e.portfolioID !== null && e.portfolioID !== undefined &&
          String(e.portfolioID) !== String(portfolioId)) continue;

      const id = Number(e.glaccountID);
      const debit = Number(e.debit || 0);
      const credit = Number(e.credit || 0);

      if (BUCKETS.cashOper.has(id)) {
        bankNet += debit - credit;
        continue;
      }

      const key = `${String(e.glaccountCode || "UNKNOWN").toUpperCase()} | ${id}`;
      if (!rows.has(key)) {
        rows.set(key, {
          account: key,
          entries: 0,
          cashEffect: 0,
          bucket: Object.keys(BUCKETS).filter(b => BUCKETS[b].has(id)).join("+") || "-"
        });
      }
      const row = rows.get(key);
      row.entries++;
      row.cashEffect += credit - debit;
    }
  }

  const table = [...rows.values()]
    .map(r => ({ ...r, cashEffect: roundMoney(r.cashEffect) }))
    .sort((a, b) => Math.abs(b.cashEffect) - Math.abs(a.cashEffect));

  const explained = roundMoney(table.reduce((a, r) => a + r.cashEffect, 0));

  console.log("\n======================================");
  console.log(`WHERE THE BANK BALANCE COMES FROM (through ${asOf})`);
  console.log("======================================");
  console.table(table);
  console.log(JSON.stringify({
    bankNet: roundMoney(bankNet),
    explainedByOtherAccounts: explained,
    difference: roundMoney(bankNet - explained)
  }, null, 2));
}


// The portfolio record may carry fields behind other Management screen numbers
// (for example a reserve or escrow amount). Printed so they can be compared to the UI.
function printPortfolioRecord(portfolio) {
  console.log("\n======================================");
  console.log("PORTFOLIO RECORD (all fields returned by Propertyware)");
  console.log("======================================");
  console.log(JSON.stringify(portfolio, null, 2));
}

// ============================================================
// PROPERTYWARE UNPAID BILLS
// ============================================================

// Outstanding amount per bill split. Signed on purpose: negative splits (credits)
// reduce the total.
function collectUnpaidSplits(bills, portfolioId = null) {
  const details = [];

  for (const bill of bills) {
    const splits = Array.isArray(bill.billSplits) ? bill.billSplits : [];

    for (const split of splits) {
      if (portfolioId !== null && String(split.portfolioID) !== String(portfolioId)) continue;
      if (split.paid === true) continue;

      const amount = Number(split.amount || 0);
      const amountPaid = Number(split.amountPaid || 0);
      const outstanding = roundMoney(amount - amountPaid);

      if (Math.abs(outstanding) < 0.005) continue;

      details.push({
        portfolioId: split.portfolioID ?? null,
        billId: bill.id,
        billNumber: bill.billNumber,
        billDate: bill.billDate,
        dueDate: bill.dueDate,
        accountId: split.glAccountID,
        account: split.comments || "",
        amount: roundMoney(amount),
        amountPaid: roundMoney(amountPaid),
        outstanding
      });
    }
  }

  return details;
}

const sumOutstanding = details =>
  roundMoney(details.reduce((total, d) => total + d.outstanding, 0));

async function getUnpaidBills(portfolioId) {
  const bills = await pwGetAll("/bills", {
    portfolioID: portfolioId,
    paid: false
  });

  const details = collectUnpaidSplits(bills, portfolioId);

  return {
    unpaid_bills: sumOutstanding(details),
    bill_count: details.length,
    bills_retrieved: bills.length,
    bills: details
  };
}

// All unpaid bills once, grouped by portfolio.
async function getUnpaidBillsByPortfolio() {
  const bills = await pwGetAll("/bills", { paid: false });

  const grouped = new Map();

  for (const detail of collectUnpaidSplits(bills)) {
    const key = String(detail.portfolioId);

    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(detail);
  }

  const totals = new Map();

  for (const [key, details] of grouped) {
    totals.set(key, {
      unpaid_bills: sumOutstanding(details),
      bill_count: details.length
    });
  }

  console.log(`Unpaid bills found for ${totals.size} portfolio(s).`);

  return totals;
}


// ============================================================
// ACCOUNT MAPPING VALIDATION
// ============================================================

function validateBucketMapping() {
  if (BUCKETS.cashOper.size === 0) {
    throw new Error(
      "GL ACCOUNT MAPPING NOT CONFIGURED. cashOper (operating bank account ID) is empty. " +
      "Run in raw mode and inspect the account breakdown."
    );
  }
}


// ============================================================
// BALANCE CALCULATION (cash basis, cumulative through asOf)
// ============================================================

function computeSummary(transactions, portfolioId, periodStart, asOf) {
  const entries = flattenGLEntries(transactions).filter(
    e => e.portfolioId === null || String(e.portfolioId) === String(portfolioId)
  );

  return computeSummaryFromEntries(entries, periodStart, asOf);
}

// entries: [{ transactionId, transactionDate, accountId, debit, credit }] for ONE portfolio.
function computeSummaryFromEntries(entries, periodStart, asOf) {
  validateBucketMapping();

  const s = {
    bankBefore: 0,   // operating bank net before the current month
    cashIn: 0,       // bank debits, month to date
    cashOut: 0,      // bank credits, month to date
    mgmtFees: 0,     // month to date
    adjustments: 0,  // month to date
    escrow: 0,       // running balance through asOf
    drawsBefore: 0,
    drawsMtd: 0,
    heldBefore: 0,   // held funds (credit-positive) before the current month
    heldToDate: 0    // held funds through asOf
  };

  for (const entry of entries) {
    if (!entry.accountId) continue;

    const id = Number(entry.accountId);

    const isBank = BUCKETS.cashOper.has(id);
    const isEscrow = BUCKETS.escrow.has(id);
    const isOwnerDraw = BUCKETS.ownerDraw.has(id);
    const isMgmtFee = BUCKETS.mgmtFee.has(id);
    const isAdjustment = BUCKETS.adjustment.has(id);
    const isHeld = BUCKETS.heldFunds.has(id);

    if (!isBank && !isEscrow && !isOwnerDraw && !isMgmtFee && !isAdjustment && !isHeld) continue;

    if (!entry.transactionDate) {
      throw new Error(`GL transaction ${entry.transactionId} has no txDate.`);
    }

    // Nothing after the as-of date counts toward "today's" balance.
    if (entry.transactionDate > asOf) continue;

    const debitPositive = entry.debit - entry.credit;
    const before = entry.transactionDate < periodStart;

    if (isEscrow) {
      s.escrow += debitPositive;
      continue;
    }

    if (isHeld) {
      const cash = entry.credit - entry.debit; // cash effect of this entry on the bank
      s.heldToDate += cash;
      if (before) s.heldBefore += cash;
      continue;
    }

    if (isBank) {
      if (before) {
        s.bankBefore += debitPositive;
      } else {
        s.cashIn += entry.debit;
        s.cashOut += entry.credit;
      }
      continue;
    }

    if (isOwnerDraw) {
      if (before) s.drawsBefore += debitPositive;
      else s.drawsMtd += debitPositive;
      continue;
    }

    if (before) continue;

    if (isMgmtFee) s.mgmtFees += debitPositive;
    if (isAdjustment) s.adjustments += debitPositive;
  }

  const drawsToDate = s.drawsBefore + s.drawsMtd;
  const bankEnding = s.bankBefore + s.cashIn - s.cashOut;

  // Draws are already inside the bank balance. Only add them back if the
  // Propertyware screen turns out not to reflect them.
  const addBack = CONFIG.addBackOwnerDraws;
  const endingBalance =
    (addBack ? bankEnding + drawsToDate : bankEnding) - s.heldToDate;
  const previousBalance =
    (addBack ? s.bankBefore + s.drawsBefore : s.bankBefore) - s.heldBefore;

  return {
    as_of_date: asOf,
    previous_balance: roundMoney(previousBalance),
    cash_in: roundMoney(s.cashIn),
    cash_out_excl_owner_draws: roundMoney(s.cashOut - s.drawsMtd),
    owner_draws_mtd: roundMoney(s.drawsMtd),
    mgmt_fees: roundMoney(s.mgmtFees),
    ending_balance: roundMoney(endingBalance),
    adjustments_to_owner_payment: roundMoney(s.adjustments),
    held_in_escrow: roundMoney(s.escrow),
    due_to_portfolio: roundMoney(endingBalance - s.adjustments),

    // Not derived yet; confirm the rule against the UI before using.
    available_to_portfolio: null,

    // Both candidates, so a UI comparison shows which basis Propertyware uses.
    held_funds_excluded: roundMoney(s.heldToDate),
    bank_balance_raw: roundMoney(bankEnding),
    balance_including_owner_draws: roundMoney(bankEnding - s.heldToDate),
    balance_before_owner_draws: roundMoney(bankEnding + drawsToDate - s.heldToDate),
    owner_draws_to_date: roundMoney(drawsToDate),
    owner_draws_added_back: addBack
  };
}


// ============================================================
// HUBSPOT API
// ============================================================

function hsHeaders() {
  return {
    Authorization: `Bearer ${CONFIG.hs.token}`,
    "Content-Type": "application/json"
  };
}

async function getHubSpotPortfolios() {
  requireEnvironment("HUBSPOT_ACCESS_TOKEN");

  console.log("Retrieving existing HubSpot Portfolio records.");

  const records = [];
  let after = null;

  while (true) {
    const params = new URLSearchParams({
      limit: "100",
      properties: [
        CONFIG.hs.nameProperty,
        CONFIG.hs.abbreviationProperty,
        CONFIG.hs.balanceProperty,
        CONFIG.hs.unpaidBillsProperty
      ].join(",")
    });

    if (after) params.set("after", after);

    const payload = await request(
      `${CONFIG.hs.base}/crm/v3/objects/${CONFIG.hs.objectType}?${params}`,
      { headers: hsHeaders() }
    );

    records.push(...(payload.results || []));
    after = payload.paging?.next?.after || null;

    if (!after) break;
  }

  console.log(`Existing HubSpot Portfolio records: ${records.length}`);

  return records;
}

function indexHubSpotByAbbreviation(records) {
  const index = new Map();

  for (const record of records) {
    const key = normalizeName(record.properties?.[CONFIG.hs.abbreviationProperty]);

    if (!key) continue;
    if (!index.has(key)) index.set(key, []);

    index.get(key).push(record);
  }

  return index;
}

// Matches on abbreviation only. Never guesses: no abbreviation, no match, or several
// matches are reported, not updated.
function lookupHubSpotPortfolio(index, portfolio) {
  const abbreviation = portfolioAbbreviation(portfolio);

  if (!abbreviation) return { status: "no_abbreviation" };

  const matches = index.get(normalizeName(abbreviation)) || [];

  if (matches.length === 0) return { status: "none" };
  if (matches.length > 1) return { status: "duplicate", count: matches.length };

  return { status: "match", record: matches[0] };
}

const hsValueChanged = (current, next) =>
  current === null ||
  current === undefined ||
  current === "" ||
  Math.abs(Number(current) - Number(next)) >= 0.005;

// Returns only the properties that differ from HubSpot, or null if nothing changed.
function buildHubSpotUpdate(record, summary, unpaidBills) {
  const properties = {};
  const current = record.properties || {};

  if (hsValueChanged(current[CONFIG.hs.balanceProperty], summary.ending_balance)) {
    properties[CONFIG.hs.balanceProperty] = summary.ending_balance.toFixed(2);
  }

  if (hsValueChanged(current[CONFIG.hs.unpaidBillsProperty], unpaidBills)) {
    properties[CONFIG.hs.unpaidBillsProperty] = unpaidBills.toFixed(2);
  }

  if (!Object.keys(properties).length) return null;

  if (CONFIG.hs.asOfProperty) {
    properties[CONFIG.hs.asOfProperty] = summary.as_of_date;
  }

  return properties;
}

// Updates existing records only, 100 per request. Never creates records.
async function batchUpdateHubSpot(updates) {
  const url =
    `${CONFIG.hs.base}/crm/v3/objects/${CONFIG.hs.objectType}/batch/update`;

  let updated = 0;
  const failed = [];

  for (let i = 0; i < updates.length; i += 100) {
    const chunk = updates.slice(i, i + 100);

    try {
      const result = await request(url, {
        method: "POST",
        headers: hsHeaders(),
        body: JSON.stringify({
          inputs: chunk.map(u => ({ id: u.id, properties: u.properties }))
        })
      });

      const errors = result?.errors || [];

      if (errors.length) {
        console.error(`HubSpot reported ${errors.length} error(s) in this batch.`);
        errors.slice(0, 5).forEach(e => console.error(JSON.stringify(e).slice(0, 400)));
        failed.push(...chunk.map(u => ({ name: u.name, error: "batch reported errors" })));
      } else {
        updated += chunk.length;
      }

      console.log(`HubSpot batch ${Math.floor(i / 100) + 1}: ${chunk.length} record(s) sent.`);
    } catch (error) {
      console.error(`HubSpot batch failed: ${error.message}`);
      failed.push(...chunk.map(u => ({ name: u.name, error: error.message })));
    }

    await sleep(250);
  }

  return { updated, failed };
}


// ============================================================
// PORTFOLIO SELECTION
// ============================================================

function selectPortfolios(portfolios) {
  const idArg = arg("portfolio") || process.env.P_ID || "";
  const nameArg = arg("name") || process.env.P_NAME || "";

  if (idArg) {
    return portfolios.filter(p => String(p.id) === String(idArg));
  }

  if (nameArg) {
    return portfolios.filter(p =>
      normalizeName(p.name).includes(normalizeName(nameArg))
    );
  }

  return portfolios.filter(p => p.active !== false);
}


// ============================================================
// MAIN
// ============================================================

async function main() {
  const mode = getMode();

  if (!["raw", "dry", "live"].includes(mode)) {
    throw new Error(`Invalid MODE "${mode}". Use raw, dry or live.`);
  }

  const { start, asOf } = reportDates();

  const historyStart =
    arg("since") || process.env.HISTORY_START || "2025-01-01";

  if (historyStart > start) {
    throw new Error("HISTORY_START must be on or before the first day of the as-of month.");
  }

  if (mode !== "raw" && historyStart >= start) {
    const message =
      `HISTORY_START (${historyStart}) is not before the as-of month (${start}). ` +
      "Previous Balance and Ending Balance would ignore everything earlier. " +
      "Use an earlier HISTORY_START, such as 2025-01-01.";

    if (mode === "live") throw new Error(message);
    console.warn(`WARNING: ${message}`);
  }

  const filtered = Boolean(
    arg("portfolio") || process.env.P_ID || arg("name") || process.env.P_NAME
  );

  const fetchMode = String(
    process.env.FETCH_MODE || (filtered ? "per_portfolio" : "bulk")
  ).toLowerCase();

  if (!["bulk", "per_portfolio"].includes(fetchMode)) {
    throw new Error(`Invalid FETCH_MODE "${fetchMode}". Use bulk or per_portfolio.`);
  }

  const bulk = mode !== "raw" && fetchMode === "bulk";

  console.log("\n======================================");
  console.log("PROPERTYWARE -> HUBSPOT BALANCE SYNC");
  console.log("======================================");
  console.log(`MODE: ${mode}`);
  console.log(`Fetch strategy: ${bulk ? "bulk (whole ledger once)" : "per portfolio"}`);
  console.log(`Balances as of: ${asOf} (month starts ${start})`);
  console.log(`History start: ${historyStart}`);
  console.log(`Owner draws added back to balance: ${CONFIG.addBackOwnerDraws}`);

  const portfolios = await getPortfolios();
  const selected = selectPortfolios(portfolios);

  if (!selected.length) {
    throw new Error("No Propertyware portfolios matched the selected name or ID.");
  }

  console.log(`\n${selected.length} portfolio(s) selected.`);
  selected.slice(0, 20).forEach(p => console.log(`  ${p.id} | ${p.name}`));
  if (selected.length > 20) console.log(`  ... and ${selected.length - 20} more`);

  // ---------------- RAW: GL accounts + bill details, no HubSpot ----------------
  if (mode === "raw") {
    const portfolio = selected[0];

    console.log(`\nInspecting ${portfolio.name} (${portfolio.id}).`);

    printPortfolioRecord(portfolio);

    const transactions = await getGLTransactions(portfolio.id, historyStart, asOf);
    console.log(`${transactions.length} GL transactions retrieved.`);
    printAccountBreakdown(transactions, portfolio.id);
    printBalanceDecomposition(transactions, portfolio.id, asOf);

    const bills = await getUnpaidBills(portfolio.id);

    console.log("\n======================================");
    console.log("UNPAID BILLS");
    console.log("======================================");
    console.table(bills.bills);
    console.log(JSON.stringify({
      billsRetrieved: bills.bills_retrieved,
      unpaidBillSplits: bills.bill_count,
      unpaidBills: bills.unpaid_bills
    }, null, 2));

    console.log("\nRAW DIAGNOSTICS COMPLETE.");
    return;
  }

  // ---------------- DRY / LIVE ----------------
  validateBucketMapping();

  if (!selected.some(p => portfolioAbbreviation(p))) {
    throw new Error(
      "None of the selected Propertyware portfolios has an abbreviation. " +
      "Run raw mode and check the PORTFOLIO RECORD output for the abbreviation field name."
    );
  }

  let hubSpotIndex = null;

  if (mode === "live") {
    hubSpotIndex = indexHubSpotByAbbreviation(await getHubSpotPortfolios());
  } else if (CONFIG.hs.token) {
    try {
      hubSpotIndex = indexHubSpotByAbbreviation(await getHubSpotPortfolios());
    } catch (error) {
      console.warn(`HubSpot lookup skipped in dry run: ${error.message}`);
    }
  }

  let glByPortfolio = null;
  let billsByPortfolio = null;

  if (bulk) {
    const gl = await getGLEntriesByPortfolio(historyStart, asOf);

    // Guard: an empty ledger would turn every balance into 0.
    if (gl.transactionCount === 0) {
      throw new Error(
        "Bulk GL fetch returned no transactions. Refusing to continue. " +
        "Check the API response or run with FETCH_MODE=per_portfolio."
      );
    }

    console.log(
      `Bulk GL: ${gl.transactionCount} transactions across ${gl.byPortfolio.size} portfolio(s).`
    );

    glByPortfolio = gl.byPortfolio;
    billsByPortfolio = await getUnpaidBillsByPortfolio();
  }

  const showNames = String(process.env.SHOW_NAMES || "")
    .split(",")
    .map(normalizeName)
    .filter(Boolean);

  const results = [];
  const failures = [];
  const updates = [];
  const unmatched = [];
  const duplicates = [];
  const noAbbreviation = [];
  const sharedAbbreviation = [];
  let unchanged = 0;

  // Two Propertyware portfolios with the same abbreviation would fight over one HubSpot
  // record, so both are skipped and reported.
  const abbreviationCounts = new Map();

  for (const p of portfolios.filter(x => x.active !== false)) {
    const key = normalizeName(portfolioAbbreviation(p));

    if (key) abbreviationCounts.set(key, (abbreviationCounts.get(key) || 0) + 1);
  }

  for (const portfolio of selected) {
    try {
      let summary;
      let bills;
      let transactions = null;

      if (bulk) {
        summary = computeSummaryFromEntries(
          glByPortfolio.get(String(portfolio.id)) || [],
          start,
          asOf
        );

        bills = billsByPortfolio.get(String(portfolio.id)) ||
          { unpaid_bills: 0, bill_count: 0 };
      } else {
        console.log(`\nProcessing ${portfolio.name} (${portfolio.id}).`);

        transactions = await getGLTransactions(portfolio.id, historyStart, asOf);
        summary = computeSummary(transactions, portfolio.id, start, asOf);
        bills = await getUnpaidBills(portfolio.id);
      }

      const result = {
        portfolioId: portfolio.id,
        portfolioName: portfolio.name,
        abbreviation: portfolioAbbreviation(portfolio),
        ...summary,
        unpaid_bills: bills.unpaid_bills,
        unpaid_bill_count: bills.bill_count
      };

      results.push(result);

      const verbose =
        !bulk ||
        showNames.some(name => normalizeName(portfolio.name).includes(name));

      if (verbose) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `${portfolio.name} | balance ${summary.ending_balance.toFixed(2)} | ` +
          `unpaid bills ${bills.unpaid_bills.toFixed(2)}`
        );
      }

      if (!bulk && mode === "dry" && selected.length === 1) {
        printBalanceDecomposition(transactions, portfolio.id, asOf);
        printPortfolioRecord(portfolio);
      }

      if (!hubSpotIndex) continue;

      const label = `${portfolio.name} [${portfolioAbbreviation(portfolio) || "no abbreviation"}]`;

      if ((abbreviationCounts.get(normalizeName(portfolioAbbreviation(portfolio))) || 0) > 1) {
        sharedAbbreviation.push(label);
        continue;
      }

      const match = lookupHubSpotPortfolio(hubSpotIndex, portfolio);

      if (match.status === "no_abbreviation") {
        noAbbreviation.push(portfolio.name);
      } else if (match.status === "none") {
        unmatched.push(label);
      } else if (match.status === "duplicate") {
        duplicates.push(`${label} (${match.count} HubSpot records)`);
      } else {
        const properties = buildHubSpotUpdate(match.record, summary, bills.unpaid_bills);

        if (!properties) {
          unchanged++;
        } else {
          updates.push({
            id: match.record.id,
            name: portfolio.name,
            properties
          });
        }
      }
    } catch (error) {
      // One bad portfolio must not stop the rest.
      console.error(`FAILED ${portfolio.name} (${portfolio.id}): ${error.message}`);
      failures.push({ portfolioId: portfolio.id, name: portfolio.name, error: error.message });
    }
  }

  // A named single-portfolio live run must fail loudly if it cannot find its record.
  if (mode === "live" && filtered) {
    noAbbreviation.forEach(name =>
      failures.push({ name, error: "Propertyware portfolio has no abbreviation. Nothing updated." })
    );
    sharedAbbreviation.forEach(name =>
      failures.push({ name, error: "Abbreviation is shared with another active Propertyware portfolio. Nothing updated." })
    );
    unmatched.forEach(name =>
      failures.push({ name, error: "No existing HubSpot Portfolio matches. Nothing created." })
    );
    duplicates.forEach(name =>
      failures.push({ name, error: "Multiple HubSpot Portfolio records match. Update refused." })
    );
  }

  let updated = 0;

  if (mode === "live" && updates.length) {
    const outcome = await batchUpdateHubSpot(updates);
    updated = outcome.updated;
    failures.push(...outcome.failed);
  }

  console.log("\n======================================");
  console.log("RUN SUMMARY");
  console.log("======================================");
  console.log(JSON.stringify({
    mode,
    asOf,
    portfoliosProcessed: results.length,
    hubspot: {
      checked: hubSpotIndex !== null,
      changed: updates.length,
      unchanged,
      updatedInHubSpot: mode === "live" ? updated : "dry run: nothing written",
      noHubSpotRecord: unmatched.length,
      propertywareWithoutAbbreviation: noAbbreviation.length,
      propertywareSharedAbbreviation: sharedAbbreviation.length,
      duplicateHubSpotRecords: duplicates.length
    },
    failed: failures.length
  }, null, 2));

  if (unmatched.length) {
    console.log(`\nNo HubSpot Portfolio record (first 25 of ${unmatched.length}):`);
    unmatched.slice(0, 25).forEach(name => console.log(`  ${name}`));
  }

  if (noAbbreviation.length) {
    console.log(`\nPropertyware portfolios with no abbreviation, skipped (first 25 of ${noAbbreviation.length}):`);
    noAbbreviation.slice(0, 25).forEach(name => console.log(`  ${name}`));
  }

  if (sharedAbbreviation.length) {
    console.log(`\nAbbreviation shared by several Propertyware portfolios, skipped (first 25 of ${sharedAbbreviation.length}):`);
    sharedAbbreviation.slice(0, 25).forEach(name => console.log(`  ${name}`));
  }

  if (duplicates.length) {
    console.log(`\nDuplicate abbreviations in HubSpot, skipped (first 25 of ${duplicates.length}):`);
    duplicates.slice(0, 25).forEach(name => console.log(`  ${name}`));
  }

  if (failures.length) {
    console.log("\nFailures:");
    console.log(JSON.stringify(failures.slice(0, 50), null, 2));
    throw new Error(`${failures.length} failure(s).`);
  }

  if (mode === "dry") {
    console.log("\nDRY RUN COMPLETE. No HubSpot records were changed.");
  }
}


main().catch(error => {
  console.error("\nSYNC FAILED:");
  console.error(error.stack || error.message);
  process.exit(1);
});
