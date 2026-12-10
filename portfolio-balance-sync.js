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
 * Optional env:
 *   HISTORY_START        GL history start (default 2025-01-01)
 *   DEDUCT_OWNER_DRAWS   "true" to subtract owner draws from the balance (default false)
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
    balanceProperty: "total_portfolio_balance",
    unpaidBillsProperty: "unpaid_bills_by_portfolio",
    asOfProperty: process.env.HS_ASOF_PROPERTY || ""
  },

  deductOwnerDraws:
    String(process.env.DEDUCT_OWNER_DRAWS || "false").toLowerCase() === "true",

  requestTimeout: 60000
};


// ============================================================
// GL ACCOUNT MAPPING (by glaccountID)
// ============================================================
// income / expense verified from Weijia Yao's December 2026 GL.
// ownerDraw is NOT part of the verified balance logic; see DEDUCT_OWNER_DRAWS.

const BUCKETS = {
  income: new Set([
    1822294081 // RENT
  ]),

  expense: new Set([
    1822294101 // MANAGE
  ]),

  // Reporting only. Management fees are already inside "expense".
  mgmtFee: new Set([
    1822294101 // MANAGE
  ]),

  ownerDraw: new Set([
    1822294094 // OWNDRW (seen in raw output; confirm against the UI)
  ]),

  adjustment: new Set([]),
  escrow: new Set([])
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
  const timeout = setTimeout(() => controller.abort(), CONFIG.requestTimeout);

  let response;

  try {
    response = await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }

  if ((response.status === 429 || response.status >= 500) && attempt < 5) {
    const retryAfter = Number(response.headers.get("retry-after"));
    const wait = retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt;

    console.log(`HTTP ${response.status}. Retrying in ${wait}ms.`);
    await sleep(wait);

    return request(url, options, attempt + 1);
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`HTTP ${response.status} ${url}: ${body.slice(0, 1000)}`);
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

const MAX_SPAN_DAYS = 29;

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


// ============================================================
// PROPERTYWARE UNPAID BILLS
// ============================================================

async function getUnpaidBills(portfolioId) {
  const bills = await pwGetAll("/bills", {
    portfolioID: portfolioId,
    paid: false
  });

  const details = [];
  let total = 0;

  for (const bill of bills) {
    const splits = Array.isArray(bill.billSplits) ? bill.billSplits : [];

    for (const split of splits) {
      if (String(split.portfolioID) !== String(portfolioId)) continue;
      if (split.paid === true) continue;

      const amount = Number(split.amount || 0);
      const amountPaid = Number(split.amountPaid || 0);

      // Signed on purpose: negative splits (credits) reduce the total.
      const outstanding = roundMoney(amount - amountPaid);

      if (Math.abs(outstanding) < 0.005) continue;

      total += outstanding;

      details.push({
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

  return {
    unpaid_bills: roundMoney(total),
    bill_count: details.length,
    bills_retrieved: bills.length,
    bills: details
  };
}


// ============================================================
// ACCOUNT MAPPING VALIDATION
// ============================================================

function validateBucketMapping() {
  const missing = ["income", "expense"].filter(b => BUCKETS[b].size === 0);

  if (missing.length) {
    throw new Error(
      `GL ACCOUNT MAPPING NOT CONFIGURED. Missing account IDs for: ${missing.join(", ")}. ` +
      "Run in raw mode and inspect the account breakdown."
    );
  }
}


// ============================================================
// BALANCE CALCULATION (cumulative through asOf)
// ============================================================

function computeSummary(transactions, portfolioId, periodStart, asOf) {
  validateBucketMapping();

  const entries = flattenGLEntries(transactions).filter(
    e => e.portfolioId === null || String(e.portfolioId) === String(portfolioId)
  );

  const s = {
    prevExDraws: 0,    // income - expenses before the current month
    income: 0,         // month to date
    expenses: 0,       // month to date
    mgmtFees: 0,       // month to date (subset of expenses)
    adjustments: 0,    // month to date
    escrow: 0,         // running balance through asOf
    drawsBefore: 0,    // owner draws before the current month
    drawsMtd: 0        // owner draws month to date
  };

  for (const entry of entries) {
    if (!entry.accountId) continue;

    const id = Number(entry.accountId);

    const isIncome = BUCKETS.income.has(id);
    const isExpense = BUCKETS.expense.has(id);
    const isMgmtFee = BUCKETS.mgmtFee.has(id);
    const isOwnerDraw = BUCKETS.ownerDraw.has(id);
    const isAdjustment = BUCKETS.adjustment.has(id);
    const isEscrow = BUCKETS.escrow.has(id);

    if (!isIncome && !isExpense && !isOwnerDraw && !isAdjustment && !isEscrow) continue;

    if (!entry.transactionDate) {
      throw new Error(`GL transaction ${entry.transactionId} has no txDate.`);
    }

    // Nothing after the as-of date counts toward "today's" balance.
    if (entry.transactionDate > asOf) continue;

    const creditPositive = entry.credit - entry.debit;
    const debitPositive = entry.debit - entry.credit;
    const before = entry.transactionDate < periodStart;

    if (isEscrow) {
      s.escrow += creditPositive;
      continue;
    }

    if (isOwnerDraw) {
      if (before) s.drawsBefore += debitPositive;
      else s.drawsMtd += debitPositive;
      continue;
    }

    if (before) {
      if (isIncome) s.prevExDraws += creditPositive;
      if (isExpense) s.prevExDraws -= debitPositive;
      continue;
    }

    if (isIncome) s.income += creditPositive;
    if (isExpense) s.expenses += debitPositive;
    if (isMgmtFee) s.mgmtFees += debitPositive;
    if (isAdjustment) s.adjustments += debitPositive;
  }

  const endingBeforeDraws = s.prevExDraws + s.income - s.expenses;
  const drawsToDate = s.drawsBefore + s.drawsMtd;

  const deduct = CONFIG.deductOwnerDraws;
  const previousBalance = deduct ? s.prevExDraws - s.drawsBefore : s.prevExDraws;
  const endingBalance = deduct ? endingBeforeDraws - drawsToDate : endingBeforeDraws;

  return {
    as_of_date: asOf,
    previous_balance: roundMoney(previousBalance),
    income: roundMoney(s.income),
    expenses: roundMoney(s.expenses),
    mgmt_fees: roundMoney(s.mgmtFees),
    ending_balance: roundMoney(endingBalance),
    adjustments_to_owner_payment: roundMoney(s.adjustments),
    held_in_escrow: roundMoney(s.escrow),
    due_to_portfolio: roundMoney(endingBalance - s.adjustments),

    // Not derived yet; confirm the rule against the UI before using.
    available_to_portfolio: null,

    // Owner draw visibility, so the UI comparison shows whether they matter.
    owner_draws_to_date: roundMoney(drawsToDate),
    ending_balance_before_owner_draws: roundMoney(endingBeforeDraws),
    owner_draws_deducted: deduct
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
      properties: CONFIG.hs.nameProperty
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

function findHubSpotPortfolio(records, portfolioName) {
  const key = normalizeName(portfolioName);

  const matches = records.filter(
    record => normalizeName(record.properties?.[CONFIG.hs.nameProperty]) === key
  );

  if (matches.length === 0) {
    throw new Error(
      `No existing HubSpot Portfolio matches "${portfolioName}". No record will be created.`
    );
  }

  if (matches.length > 1) {
    throw new Error(
      `Multiple HubSpot Portfolio records match "${portfolioName}". ` +
      "Update refused to avoid modifying the wrong record."
    );
  }

  return matches[0];
}

async function updateExistingHubSpotPortfolio(recordId, summary, unpaidBills) {
  const properties = {
    [CONFIG.hs.balanceProperty]: summary.ending_balance.toFixed(2),
    [CONFIG.hs.unpaidBillsProperty]: unpaidBills.toFixed(2)
  };

  if (CONFIG.hs.asOfProperty) {
    properties[CONFIG.hs.asOfProperty] = summary.as_of_date;
  }

  await request(
    `${CONFIG.hs.base}/crm/v3/objects/${CONFIG.hs.objectType}/${recordId}`,
    {
      method: "PATCH",
      headers: hsHeaders(),
      body: JSON.stringify({ properties })
    }
  );

  console.log(`Updated existing HubSpot Portfolio record ${recordId}.`);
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

  console.log("\n======================================");
  console.log("PROPERTYWARE -> HUBSPOT BALANCE SYNC");
  console.log("======================================");
  console.log(`MODE: ${mode}`);
  console.log(`Balances as of: ${asOf} (month starts ${start})`);
  console.log(`History start: ${historyStart}`);
  console.log(`Owner draws deducted from balance: ${CONFIG.deductOwnerDraws}`);

  const portfolios = await getPortfolios();
  const selected = selectPortfolios(portfolios);

  if (!selected.length) {
    throw new Error("No Propertyware portfolios matched the selected name or ID.");
  }

  console.log(`\n${selected.length} portfolio(s) selected.`);
  selected.slice(0, 20).forEach(p => console.log(`  ${p.id} | ${p.name}`));

  // ---------------- RAW: GL accounts + bill details, no HubSpot ----------------
  if (mode === "raw") {
    const portfolio = selected[0];

    console.log(`\nInspecting ${portfolio.name} (${portfolio.id}).`);

    const transactions = await getGLTransactions(portfolio.id, historyStart, asOf);
    console.log(`${transactions.length} GL transactions retrieved.`);
    printAccountBreakdown(transactions, portfolio.id);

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

  let hubSpotRecords = null;

  if (mode === "live") {
    hubSpotRecords = await getHubSpotPortfolios();
  } else if (CONFIG.hs.token) {
    try {
      hubSpotRecords = await getHubSpotPortfolios();
    } catch (error) {
      console.warn(`HubSpot lookup skipped in dry run: ${error.message}`);
    }
  }

  const results = [];
  const failures = [];

  for (const portfolio of selected) {
    console.log(`\nProcessing ${portfolio.name} (${portfolio.id}).`);

    try {
      const transactions = await getGLTransactions(portfolio.id, historyStart, asOf);
      const summary = computeSummary(transactions, portfolio.id, start, asOf);
      const bills = await getUnpaidBills(portfolio.id);

      const result = {
        portfolioId: portfolio.id,
        portfolioName: portfolio.name,
        transactionCount: transactions.length,
        ...summary,
        unpaid_bills: bills.unpaid_bills,
        unpaid_bill_count: bills.bill_count
      };

      results.push(result);
      console.log(JSON.stringify(result, null, 2));

      if (!CONFIG.deductOwnerDraws && summary.owner_draws_to_date !== 0) {
        console.warn(
          `WARNING: ${portfolio.name} has ${summary.owner_draws_to_date} in owner draws since ` +
          `${historyStart} that are NOT deducted. Compare with the Propertyware UI; ` +
          "set DEDUCT_OWNER_DRAWS=true if the UI balance reflects them."
        );
      }

      if (mode === "dry") {
        if (hubSpotRecords) {
          try {
            const match = findHubSpotPortfolio(hubSpotRecords, portfolio.name);
            console.log(`[DRY RUN] HubSpot match found: record ${match.id}.`);
          } catch (error) {
            console.warn(`[DRY RUN] ${error.message}`);
          }
        }

        console.log(`[DRY RUN] No HubSpot changes for ${portfolio.name}.`);
        continue;
      }

      const record = findHubSpotPortfolio(hubSpotRecords, portfolio.name);
      await updateExistingHubSpotPortfolio(record.id, summary, bills.unpaid_bills);
      await sleep(150);
    } catch (error) {
      // One bad portfolio must not stop the rest.
      console.error(`FAILED ${portfolio.name} (${portfolio.id}): ${error.message}`);
      failures.push({ portfolioId: portfolio.id, name: portfolio.name, error: error.message });
    }
  }

  console.log("\n======================================");
  console.log("RUN SUMMARY");
  console.log("======================================");
  console.log(`Processed: ${results.length}, failed: ${failures.length}`);

  if (failures.length) {
    console.log(JSON.stringify(failures, null, 2));
    throw new Error(`${failures.length} portfolio(s) failed.`);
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
