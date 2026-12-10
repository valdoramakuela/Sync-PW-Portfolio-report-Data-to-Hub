
/**
 * Propertyware -> HubSpot Portfolio Balance Sync
 *
 * Node.js 20+
 *
 * MODES:
 *   raw  = Inspect GL transactions and unpaid bills.
 *   dry  = Calculate balances without changing HubSpot.
 *   live = Update existing HubSpot Portfolio records only.
 *
 * HUBSPOT PROPERTIES UPDATED:
 *   total_portfolio_balance
 *   unpaid_bills_by_portfolio
 *
 * NOT UPDATED:
 *   Available to Portfolio Balance
 *   This is calculated separately in HubSpot:
 *   Total Portfolio Balance - Unpaid Bills
 *
 * SAFETY:
 *   - No HubSpot records are created.
 *   - Bills are calculated using portfolio-specific billSplits.
 *   - Failed bills retrieval blocks HubSpot updates.
 *   - Unmapped GL accounts block LIVE updates.
 *   - LIVE must be explicitly selected.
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
    unpaidBillsProperty: "unpaid_bills_by_portfolio"
  },

  requestTimeout: 60000,
  maxRetries: 5
};


// ============================================================
// GL ACCOUNT MAPPING
// ============================================================
//
// IMPORTANT:
// These mappings are currently verified only for Weijia Yao.
//
// Do not add account IDs to these sets until you have checked
// the corresponding Propertyware Owner Statement.
//
// Mitchell Dobbs has different account IDs and must be mapped
// before LIVE updates are allowed for that portfolio.
//
// ============================================================

const BUCKETS = {
  income: new Set([
    1822294081 // RENT - Weijia Yao
  ]),

  expense: new Set([
    1822294101 // MANAGE - Weijia Yao
  ]),

  adjustment: new Set([]),

  escrow: new Set([]),

  mgmtFee: new Set([
    1822294101 // MANAGE - reporting only
  ])
};


// ============================================================
// ENVIRONMENT VALIDATION
// ============================================================

function requireEnvironment(name) {
  const value = process.env[name];

  if (!value || !String(value).trim()) {
    throw new Error(
      `Missing required environment variable: ${name}`
    );
  }

  return value;
}

requireEnvironment("PW_CLIENT_ID");
requireEnvironment("PW_CLIENT_SECRET");
requireEnvironment("PW_SYSTEM_ID");


// ============================================================
// GENERAL HELPERS
// ============================================================

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));


function roundMoney(value) {
  const number = Number(value);

  if (!Number.isFinite(number)) {
    throw new Error(`Invalid monetary value: ${value}`);
  }

  return Math.round(
    (number + Number.EPSILON) * 100
  ) / 100;
}


function normalizeName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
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

  const found = process.argv.find(value =>
    value.startsWith(prefix)
  );

  return found ? found.slice(prefix.length) : null;
}


function getMode() {
  if (process.argv.includes("--raw")) return "raw";
  if (process.argv.includes("--dry")) return "dry";
  if (process.argv.includes("--live")) return "live";

  return String(process.env.MODE || "raw").toLowerCase();
}


function assertValidDate(value, label) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`${label} must use YYYY-MM-DD format.`);
  }

  const date = new Date(`${value}T00:00:00Z`);

  if (
    Number.isNaN(date.getTime()) ||
    isoDate(date) !== value
  ) {
    throw new Error(`${label} is not a valid date: ${value}`);
  }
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

  let response;

  try {
    response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (error) {
    if (attempt < CONFIG.maxRetries) {
      const wait = 1000 * (2 ** attempt);

      console.log(
        `Network request failed. Retrying in ${wait}ms.`
      );

      await sleep(wait);

      return request(url, options, attempt + 1);
    }

    throw error;
  } finally {
    clearTimeout(timeout);
  }

  if (
    (response.status === 429 || response.status >= 500) &&
    attempt < CONFIG.maxRetries
  ) {
    const retryAfter = Number(
      response.headers.get("retry-after")
    );

    const wait = retryAfter > 0
      ? retryAfter * 1000
      : 1000 * (2 ** attempt);

    console.log(
      `HTTP ${response.status}. Retrying in ${wait}ms.`
    );

    await sleep(wait);

    return request(url, options, attempt + 1);
  }

  if (!response.ok) {
    const body = await response.text();

    throw new Error(
      `HTTP ${response.status} ${url}: ${body.slice(0, 2000)}`
    );
  }

  if (response.status === 204) {
    return null;
  }

  const text = await response.text();

  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `Expected JSON response from ${url}. Response: ${text.slice(0, 1000)}`
    );
  }
}


// ============================================================
// PROPERTYWARE RESPONSE HELPERS
// ============================================================

function extractArray(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }

  if (payload && typeof payload === "object") {
    for (const key of [
      "data",
      "items",
      "results",
      "portfolios",
      "transactions",
      "bills"
    ]) {
      if (Array.isArray(payload[key])) {
        return payload[key];
      }

      if (
        payload[key] &&
        typeof payload[key] === "object"
      ) {
        for (const nestedKey of [
          "items",
          "results",
          "portfolios",
          "transactions",
          "bills"
        ]) {
          if (Array.isArray(payload[key][nestedKey])) {
            return payload[key][nestedKey];
          }
        }
      }
    }
  }

  throw new Error(
    "Unrecognized Propertyware API response. Expected an array."
  );
}


async function pwGetAll(path, params = {}) {
  const records = [];

  for (
    let offset = 0;
    ;
    offset += CONFIG.pw.pageSize
  ) {
    const query = new URLSearchParams({
      ...Object.fromEntries(
        Object.entries(params).map(([key, value]) => [
          key,
          String(value)
        ])
      ),
      offset: String(offset),
      limit: String(CONFIG.pw.pageSize)
    });

    const payload = await request(
      `${CONFIG.pw.base}${path}?${query}`,
      {
        headers: CONFIG.pw.headers
      }
    );

    const page = extractArray(payload);

    records.push(...page);

    console.log(
      `Retrieved ${records.length} records from ${path}.`
    );

    if (page.length < CONFIG.pw.pageSize) {
      break;
    }
  }

  return records;
}


// ============================================================
// PROPERTYWARE PORTFOLIOS
// ============================================================

async function getPortfolios() {
  console.log("Retrieving Propertyware portfolios.");

  return pwGetAll("/portfolios");
}


// ============================================================
// DATE RANGE
// ============================================================

function monthRange() {
  const today = new Date();

  const year = today.getUTCFullYear();
  const month = today.getUTCMonth();

  return {
    start: isoDate(
      new Date(Date.UTC(year, month, 1))
    ),
    end: isoDate(today)
  };
}


// ============================================================
// PROPERTYWARE GENERAL LEDGER
// ============================================================

const MAX_SPAN_DAYS = 29;


async function getGLTransactions(
  portfolioId,
  startDate,
  endDate
) {
  const transactions = new Map();

  for (
    let from = startDate;
    from <= endDate;
    from = addDays(from, MAX_SPAN_DAYS + 1)
  ) {
    const proposedEnd = addDays(from, MAX_SPAN_DAYS);

    const to = proposedEnd < endDate
      ? proposedEnd
      : endDate;

    console.log(
      `Retrieving GL: portfolio ${portfolioId}, ${from} -> ${to}`
    );

    const page = await pwGetAll(
      "/accounting/generalledger",
      {
        portfolioID: portfolioId,
        postDateStart: from,
        postDateEnd: to
      }
    );

    for (const transaction of page) {
      const key =
        transaction.id !== undefined &&
        transaction.id !== null
          ? String(transaction.id)
          : JSON.stringify(transaction);

      transactions.set(key, transaction);
    }
  }

  return [...transactions.values()];
}


// ============================================================
// FLATTEN NESTED GL ENTRIES
// ============================================================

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

        accountCode: String(
          entry.glaccountCode || "UNKNOWN"
        ).toUpperCase(),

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

function printAccountBreakdown(transactions) {
  const entries = flattenGLEntries(transactions);

  if (!entries.length) {
    throw new Error(
      "No nested GL entries found. Check the Propertyware API response."
    );
  }

  const accounts = new Map();

  for (const entry of entries) {
    const key = `${entry.accountCode} | ${entry.accountId}`;

    if (!accounts.has(key)) {
      accounts.set(key, {
        accountCode: entry.accountCode,
        accountId: entry.accountId,
        accountName: entry.accountName,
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
    .map(account => ({
      ...account,
      debit: roundMoney(account.debit),
      credit: roundMoney(account.credit),
      netDebit: roundMoney(
        account.debit - account.credit
      )
    }))
    .sort((a, b) =>
      a.accountCode.localeCompare(b.accountCode)
    );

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
    difference: roundMoney(
      totals.debit - totals.credit
    )
  }]);

  console.log("\n======================================");
  console.log("FIRST 10 FLATTENED GL ENTRIES");
  console.log("======================================");

  console.log(
    JSON.stringify(entries.slice(0, 10), null, 2)
  );

  console.log("\n======================================");
  console.log("ACCOUNT BREAKDOWN JSON");
  console.log("======================================");

  console.log(JSON.stringify(breakdown, null, 2));
}


// ============================================================
// PROPERTYWARE UNPAID BILLS
// ============================================================
//
// Confirmed against Propertyware Owner Statements:
//
// Mitchell Dobbs: $6,148.11
// Weijia Yao:      $0.00
//
// Calculation:
//   outstanding = split.amount - split.amountPaid
//
// Only splits belonging to the selected portfolio are counted.
// Signed amounts are preserved, including negative allocations.
// A failed API request throws an error; it never becomes $0.
// ============================================================

async function getPortfolioUnpaidBills(portfolioId) {
  console.log("\n======================================");
  console.log("PROPERTYWARE UNPAID BILLS");
  console.log("======================================");

  console.log(
    `Portfolio ID: ${portfolioId}`
  );

  const bills = await pwGetAll("/bills", {
    portfolioID: portfolioId,
    paid: false
  });

  const billDetails = [];
  let totalOutstanding = 0;

  for (const bill of bills) {
    if (!Array.isArray(bill.billSplits)) {
      throw new Error(
        `Bill ${bill.id ?? "UNKNOWN"} has no billSplits array. ` +
        "Cannot safely calculate unpaid bills."
      );
    }

    for (const split of bill.billSplits) {
      if (
        String(split.portfolioID) !== String(portfolioId)
      ) {
        continue;
      }

      if (split.paid === true) {
        continue;
      }

      const amount = Number(split.amount ?? 0);
      const amountPaid = Number(split.amountPaid ?? 0);

      if (
        !Number.isFinite(amount) ||
        !Number.isFinite(amountPaid)
      ) {
        throw new Error(
          `Invalid bill split amount on bill ${bill.id}.`
        );
      }

      const outstanding = roundMoney(
        amount - amountPaid
      );

      if (Math.abs(outstanding) < 0.005) {
        continue;
      }

      totalOutstanding += outstanding;

      billDetails.push({
        billId: bill.id,
        billNumber: bill.billNumber,
        billDate: bill.billDate,
        dueDate: bill.dueDate,
        portfolioId: split.portfolioID,
        accountId: split.glAccountID,
        comments: split.comments || "",
        amount: roundMoney(amount),
        amountPaid: roundMoney(amountPaid),
        outstanding
      });
    }
  }

  totalOutstanding = roundMoney(totalOutstanding);

  console.log("\n======================================");
  console.log("PORTFOLIO BILL DETAILS");
  console.log("======================================");

  console.table(billDetails);

  console.log("\n======================================");
  console.log("UNPAID BILLS SUMMARY");
  console.log("======================================");

  console.log(JSON.stringify({
    portfolioId,
    billsRetrieved: bills.length,
    portfolioBillSplits: billDetails.length,
    unpaidBills: totalOutstanding
  }, null, 2));

  return {
    unpaid_bills: totalOutstanding,
    bill_count: billDetails.length,
    bills_retrieved: bills.length,
    bills: billDetails
  };
}


// ============================================================
// GL ACCOUNT MAPPING VALIDATION
// ============================================================

function validateBucketMapping() {
  if (
    BUCKETS.income.size === 0 ||
    BUCKETS.expense.size === 0
  ) {
    throw new Error(
      "GL income and expense account mappings must be configured."
    );
  }
}


// Return account IDs with activity that are not included in
// any configured calculation bucket.
//
// These accounts are not automatically treated as income or
// expenses. Their classification must be verified first.

function getUnmappedAccounts(transactions) {
  const entries = flattenGLEntries(transactions);

  const mappedIds = new Set([
    ...BUCKETS.income,
    ...BUCKETS.expense,
    ...BUCKETS.adjustment,
    ...BUCKETS.escrow
  ]);

  const unmapped = new Map();

  for (const entry of entries) {
    const accountId = Number(entry.accountId);

    if (!Number.isFinite(accountId)) {
      continue;
    }

    if (mappedIds.has(accountId)) {
      continue;
    }

    if (
      Math.abs(entry.debit) < 0.005 &&
      Math.abs(entry.credit) < 0.005
    ) {
      continue;
    }

    const key = String(accountId);

    if (!unmapped.has(key)) {
      unmapped.set(key, {
        accountId,
        accountCode: entry.accountCode,
        accountName: entry.accountName,
        debit: 0,
        credit: 0
      });
    }

    const item = unmapped.get(key);

    item.debit += entry.debit;
    item.credit += entry.credit;
  }

  return [...unmapped.values()].map(item => ({
    ...item,
    debit: roundMoney(item.debit),
    credit: roundMoney(item.credit)
  }));
}


// ============================================================
// GL BALANCE CALCULATION
// ============================================================

function computeSummary(
  transactions,
  periodStart,
  periodEnd
) {
  validateBucketMapping();

  const entries = flattenGLEntries(transactions);

  const summary = {
    previousBalance: 0,
    income: 0,
    expenses: 0,
    managementFees: 0,
    adjustments: 0,
    escrow: 0
  };

  for (const entry of entries) {
    if (!entry.accountId) {
      continue;
    }

    const accountId = Number(entry.accountId);

    const isIncome = BUCKETS.income.has(accountId);
    const isExpense = BUCKETS.expense.has(accountId);
    const isAdjustment = BUCKETS.adjustment.has(accountId);
    const isEscrow = BUCKETS.escrow.has(accountId);
    const isManagementFee = BUCKETS.mgmtFee.has(accountId);

    if (
      !isIncome &&
      !isExpense &&
      !isAdjustment &&
      !isEscrow
    ) {
      continue;
    }

    if (!entry.transactionDate) {
      throw new Error(
        `GL transaction ${entry.transactionId} has no txDate.`
      );
    }

    const incomeAmount = entry.credit - entry.debit;
    const expenseAmount = entry.debit - entry.credit;
    const liabilityAmount = entry.credit - entry.debit;

    if (isEscrow) {
      summary.escrow += liabilityAmount;
      continue;
    }

    if (entry.transactionDate < periodStart) {
      if (isIncome) {
        summary.previousBalance += incomeAmount;
      }

      if (isExpense) {
        summary.previousBalance -= expenseAmount;
      }

      continue;
    }

    if (entry.transactionDate > periodEnd) {
      continue;
    }

    if (isIncome) {
      summary.income += incomeAmount;
    }

    if (isExpense) {
      summary.expenses += expenseAmount;
    }

    if (isManagementFee) {
      // Management fees are already included in expenses.
      // This is a reporting figure only.
      summary.managementFees += expenseAmount;
    }

    if (isAdjustment) {
      summary.adjustments += expenseAmount;
    }
  }

  const endingBalance =
    summary.previousBalance +
    summary.income -
    summary.expenses;

  const dueToPortfolio =
    endingBalance -
    summary.adjustments;

  return {
    previous_balance: roundMoney(
      summary.previousBalance
    ),

    income: roundMoney(summary.income),

    expenses: roundMoney(summary.expenses),

    mgmt_fees: roundMoney(
      summary.managementFees
    ),

    ending_balance: roundMoney(endingBalance),

    adjustments_to_owner_payment: roundMoney(
      summary.adjustments
    ),

    held_in_escrow: roundMoney(
      summary.escrow
    ),

    due_to_portfolio: roundMoney(
      dueToPortfolio
    )
  };
}


// ============================================================
// HUBSPOT API
// ============================================================

function hsHeaders() {
  requireEnvironment("HUBSPOT_ACCESS_TOKEN");

  return {
    Authorization: `Bearer ${CONFIG.hs.token}`,
    "Content-Type": "application/json"
  };
}


async function getHubSpotPortfolios() {
  console.log(
    "Retrieving existing HubSpot Portfolio records."
  );

  const records = [];

  let after = null;

  while (true) {
    const params = new URLSearchParams({
      limit: "100",
      properties: CONFIG.hs.nameProperty
    });

    if (after) {
      params.set("after", after);
    }

    const payload = await request(
      `${CONFIG.hs.base}/crm/v3/objects/${CONFIG.hs.objectType}?${params}`,
      {
        headers: hsHeaders()
      }
    );

    records.push(...(payload.results || []));

    after = payload.paging?.next?.after || null;

    if (!after) {
      break;
    }
  }

  console.log(
    `Existing HubSpot Portfolio records: ${records.length}`
  );

  return records;
}


// ============================================================
// HUBSPOT PORTFOLIO MATCHING
// ============================================================

function findHubSpotPortfolio(records, portfolioName) {
  const key = normalizeName(portfolioName);

  const matches = records.filter(record =>
    normalizeName(
      record.properties?.[CONFIG.hs.nameProperty]
    ) === key
  );

  if (matches.length === 0) {
    throw new Error(
      `No existing HubSpot Portfolio matches "${portfolioName}". ` +
      "No record will be created."
    );
  }

  if (matches.length > 1) {
    throw new Error(
      `Multiple HubSpot Portfolio records match "${portfolioName}". ` +
      "Update refused."
    );
  }

  return matches[0];
}


// ============================================================
// HUBSPOT UPDATE-ONLY
// ============================================================

async function updateExistingHubSpotPortfolio(
  recordId,
  summary
) {
  if (
    !Number.isFinite(summary.ending_balance) ||
    !Number.isFinite(summary.unpaid_bills)
  ) {
    throw new Error(
      "One or more HubSpot update values are missing or invalid."
    );
  }

  const properties = {
    [CONFIG.hs.balanceProperty]:
      summary.ending_balance.toFixed(2),

    [CONFIG.hs.unpaidBillsProperty]:
      summary.unpaid_bills.toFixed(2)
  };

  console.log("\nHubSpot properties to update:");

  console.log(
    JSON.stringify(properties, null, 2)
  );

  const url =
    `${CONFIG.hs.base}/crm/v3/objects/` +
    `${CONFIG.hs.objectType}/${recordId}`;

  const result = await request(url, {
    method: "PATCH",
    headers: hsHeaders(),
    body: JSON.stringify({ properties })
  });

  console.log(
    `Updated existing HubSpot Portfolio record ${recordId}.`
  );

  return result;
}


// ============================================================
// PORTFOLIO SELECTION
// ============================================================

function selectPortfolios(portfolios) {
  const idArg = arg("portfolio") || process.env.P_ID || "";
  const nameArg = arg("name") || process.env.P_NAME || "";

  let selected = portfolios;

  if (idArg) {
    selected = selected.filter(
      portfolio =>
        String(portfolio.id) === String(idArg)
    );
  } else if (nameArg) {
    selected = selected.filter(portfolio =>
      normalizeName(portfolio.name).includes(
        normalizeName(nameArg)
      )
    );
  } else {
    selected = selected.filter(
      portfolio => portfolio.active !== false
    );
  }

  return selected;
}


// ============================================================
// PROCESS ONE PORTFOLIO
// ============================================================

async function processPortfolio(
  portfolio,
  mode,
  historyStart,
  periodStart,
  periodEnd,
  hubSpotRecords
) {
  console.log("\n======================================");
  console.log(
    `PROCESSING: ${portfolio.name} (${portfolio.id})`
  );
  console.log("======================================");

  // 1. Retrieve GL transactions.
  const transactions = await getGLTransactions(
    portfolio.id,
    historyStart,
    periodEnd
  );

  console.log(
    `GL transactions retrieved: ${transactions.length}`
  );

  if (!transactions.length) {
    throw new Error(
      `No GL transactions retrieved for ${portfolio.name}.`
    );
  }

  // 2. Check for unmapped accounts.
  const unmappedAccounts = getUnmappedAccounts(transactions);

  if (unmappedAccounts.length) {
    console.log("\nUNMAPPED GL ACCOUNTS:");

    console.table(unmappedAccounts);
  }

  // 3. Calculate mapped GL balance.
  const glSummary = computeSummary(
    transactions,
    periodStart,
    periodEnd
  );

  // 4. Retrieve and calculate unpaid bills.
  // API failure throws an error; it cannot silently become zero.
  const billSummary = await getPortfolioUnpaidBills(
    portfolio.id
  );

  const summary = {
    ...glSummary,
    unpaid_bills: billSummary.unpaid_bills,
    unpaid_bill_count: billSummary.bill_count,
    bills_retrieved: billSummary.bills_retrieved
  };

  const result = {
    portfolioId: portfolio.id,
    portfolioName: portfolio.name,
    transactionCount: transactions.length,
    unmappedGLAccounts: unmappedAccounts,
    ...summary
  };

  console.log("\n======================================");
  console.log("PORTFOLIO BALANCE SUMMARY");
  console.log("======================================");

  console.log(
    JSON.stringify(result, null, 2)
  );

  // DRY mode: no HubSpot changes.
  if (mode === "dry") {
    if (unmappedAccounts.length) {
      console.log(
        `[WARNING] ${portfolio.name} has unmapped GL accounts. ` +
        "Its calculated total must not be treated as verified."
      );
    }

    console.log(
      `[DRY RUN] No HubSpot changes for ${portfolio.name}.`
    );

    return result;
  }

  // LIVE safety: do not write a balance based on incomplete mapping.
  if (unmappedAccounts.length) {
    throw new Error(
      `LIVE UPDATE BLOCKED for ${portfolio.name}. ` +
      `${unmappedAccounts.length} GL account(s) have not been mapped. ` +
      "Verify these accounts against the Owner Statement before updating HubSpot."
    );
  }

  // 5. Find exactly one existing HubSpot record.
  const hubSpotRecord = findHubSpotPortfolio(
    hubSpotRecords,
    portfolio.name
  );

  // 6. Update only the two requested properties.
  await updateExistingHubSpotPortfolio(
    hubSpotRecord.id,
    summary
  );

  return {
    ...result,
    hubSpotRecordId: hubSpotRecord.id,
    hubSpotUpdated: true
  };
}


// ============================================================
// MAIN
// ============================================================

async function main() {
  const mode = getMode();

  if (!["raw", "dry", "live"].includes(mode)) {
    throw new Error(
      `Invalid MODE "${mode}". Use raw, dry or live.`
    );
  }

  const { start, end } = monthRange();

  const historyStart =
    arg("since") ||
    process.env.HISTORY_START ||
    "2025-01-01";

  assertValidDate(historyStart, "HISTORY_START");

  if (historyStart > start) {
    throw new Error(
      "HISTORY_START must be on or before the statement start date."
    );
  }

  console.log("\n======================================");
  console.log("PROPERTYWARE -> HUBSPOT BALANCE SYNC");
  console.log("======================================");

  console.log(`MODE: ${mode}`);
  console.log(`Statement period: ${start} -> ${end}`);
  console.log(`History start: ${historyStart}`);

  console.log("\nHubSpot target properties:");
  console.log(`  ${CONFIG.hs.balanceProperty}`);
  console.log(`  ${CONFIG.hs.unpaidBillsProperty}`);

  console.log(
    "\nAvailable to Portfolio Balance will NOT be updated by this script."
  );

  // 1. Retrieve portfolios.
  const portfolios = await getPortfolios();

  const selected = selectPortfolios(portfolios);

  if (!selected.length) {
    throw new Error(
      "No Propertyware portfolios matched the selected name or ID."
    );
  }

  console.log(
    `\n${selected.length} portfolio(s) selected.`
  );

  selected.forEach(portfolio => {
    console.log(
      `  ${portfolio.id} | ${portfolio.name}`
    );
  });

  // ----------------------------------------------------------
  // RAW MODE
  // ----------------------------------------------------------

  if (mode === "raw") {
    const portfolio = selected[0];

    console.log(
      `\nRunning RAW diagnostics for ${portfolio.name}.`
    );

    const transactions = await getGLTransactions(
      portfolio.id,
      historyStart,
      end
    );

    console.log(
      `${transactions.length} GL transactions retrieved.`
    );

    printAccountBreakdown(transactions);

    await getPortfolioUnpaidBills(portfolio.id);

    console.log("\nRAW DIAGNOSTICS COMPLETE.");

    return;
  }

  // ----------------------------------------------------------
  // DRY / LIVE MODE
  // ----------------------------------------------------------

  validateBucketMapping();

  if (mode === "live") {
    requireEnvironment("HUBSPOT_ACCESS_TOKEN");

    if (process.env.CONFIRM_LIVE !== "YES") {
      throw new Error(
        "LIVE mode blocked. Set CONFIRM_LIVE=YES explicitly to authorize HubSpot updates."
      );
    }
  }

  // Retrieve HubSpot records for matching.
  // DRY mode reads records but never updates them.
  const hubSpotRecords = await getHubSpotPortfolios();

  const results = [];

  for (const portfolio of selected) {
    const result = await processPortfolio(
      portfolio,
      mode,
      historyStart,
      start,
      end,
      hubSpotRecords
    );

    results.push(result);

    await sleep(150);
  }

  console.log("\n======================================");
  console.log("RUN SUMMARY");
  console.log("======================================");

  console.log(
    JSON.stringify(results, null, 2)
  );

  if (mode === "dry") {
    console.log(
      "\nDRY RUN COMPLETE. No HubSpot records were changed."
    );
  } else {
    console.log(
      "\nLIVE SYNC COMPLETE."
    );
  }
}


// ============================================================
// START
// ============================================================

main().catch(error => {
  console.error("\n======================================");
  console.error("SYNC FAILED");
  console.error("======================================");

  console.error(error.stack || error.message);

  process.exit(1);
});
