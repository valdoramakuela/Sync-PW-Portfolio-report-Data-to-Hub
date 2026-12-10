
/**
 * Propertyware -> HubSpot Portfolio Balance Sync
 *
 * MODES:
 *   raw  = Inspect Propertyware GL and unpaid bills.
 *   dry  = Calculate balances without updating HubSpot.
 *   live = Update existing HubSpot Portfolio records only.
 *
 * IMPORTANT:
 *   - Propertyware GL transactions contain nested glentries.
 *   - GL account mappings must be verified.
 *   - Unpaid Bills is inspected separately through /bills.
 *   - No HubSpot records are ever created.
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
    unpaidBillsProperty: "unpaid_bills_by_portfolio"
  },

  concurrency: 3,
  requestTimeout: 60000
};


// ============================================================
// GL ACCOUNT MAPPING
// ============================================================

const BUCKETS = {
  income: new Set([
    1822294081 // RENT
  ]),

  expense: new Set([
    1822294101 // MANAGE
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

if (!process.env.MODE) {
  console.log("MODE not supplied. Defaulting to RAW for safety.");
}


// ============================================================
// GENERAL HELPERS
// ============================================================

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));


function roundMoney(value) {
  return Math.round(
    (Number(value) + Number.EPSILON) * 100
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

  return String(process.env.MODE || "raw").toLowerCase();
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
  } finally {
    clearTimeout(timeout);
  }

  if (
    (response.status === 429 || response.status >= 500) &&
    attempt < 5
  ) {
    const retryAfter = Number(
      response.headers.get("retry-after")
    );

    const wait = retryAfter > 0
      ? retryAfter * 1000
      : 500 * (2 ** attempt);

    console.log(
      `HTTP ${response.status}. Retrying in ${wait}ms.`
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

  if (response.status === 204) {
    return null;
  }

  return response.json();
}


// ============================================================
// PROPERTYWARE API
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

  const start = isoDate(
    new Date(Date.UTC(year, month, 1))
  );

  const end = isoDate(today);

  return { start, end };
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
      if (
        transaction.id !== undefined &&
        transaction.id !== null
      ) {
        transactions.set(
          String(transaction.id),
          transaction
        );
      } else {
        transactions.set(
          JSON.stringify(transaction),
          transaction
        );
      }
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
      accountCode: account.accountCode,
      accountId: account.accountId,
      count: account.count,
      debit: roundMoney(account.debit),
      credit: roundMoney(account.credit),
      netDebit: roundMoney(
        account.debit - account.credit
      )
    }))
    .sort((a, b) =>
      a.accountCode.localeCompare(b.accountCode)
    );

  // FIX: Keep the GL totals calculation separate.
  // Do not call asynchronous functions inside this reduce.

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

  console.log("\nRaw GL inspection completed.");
}


// ============================================================
// PROPERTYWARE UNPAID BILLS DIAGNOSTIC
// ============================================================


async function inspectPortfolioBills(portfolioId) {
  console.log("\n======================================");
  console.log("PROPERTYWARE UNPAID BILLS DIAGNOSTIC");
  console.log("======================================");

  console.log(
    `Inspecting bills for portfolio ID: ${portfolioId}`
  );

  const bills = await pwGetAll("/bills", {
    portfolioID: portfolioId,
    paid: false
  });

  const billDetails = [];

  let totalOutstanding = 0;

  for (const bill of bills) {
    const splits = Array.isArray(bill.billSplits)
      ? bill.billSplits
      : [];

    for (const split of splits) {
      if (
        String(split.portfolioID) !== String(portfolioId)
      ) {
        continue;
      }

      if (split.paid === true) {
        continue;
      }

      const amount = Number(split.amount || 0);
      const amountPaid = Number(split.amountPaid || 0);

      // Preserve signed allocations, including negative credits.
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
        account: split.comments || "",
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
    bills: billDetails
  };
}



// ============================================================
// ACCOUNT MAPPING VALIDATION
// ============================================================

function validateBucketMapping() {
  const requiredBuckets = [
    "income",
    "expense"
  ];

  const missing = requiredBuckets.filter(
    bucket => BUCKETS[bucket].size === 0
  );

  if (missing.length) {
    throw new Error(
      `GL ACCOUNT MAPPING NOT CONFIGURED. ` +
      `Missing account IDs for: ${missing.join(", ")}. ` +
      `Run GitHub Actions in raw mode and inspect the account breakdown.`
    );
  }
}


// ============================================================
// GL BALANCE CALCULATIONS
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
    ),

    available_to_portfolio: null,

    unpaid_bills: null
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
      "Update refused to avoid modifying the wrong record."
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
  if (summary.unpaid_bills === null) {
    throw new Error(
      "Unpaid Bills has not been sourced and verified. " +
      "HubSpot update refused."
    );
  }

  const properties = {
    [CONFIG.hs.balanceProperty]: String(
      summary.ending_balance.toFixed(2)
    ),

    [CONFIG.hs.unpaidBillsProperty]: String(
      summary.unpaid_bills.toFixed(2)
    )
  };

  const url =
    `${CONFIG.hs.base}/crm/v3/objects/` +
    `${CONFIG.hs.objectType}/${recordId}`;

  const result = await request(url, {
    method: "PATCH",
    headers: hsHeaders(),
    body: JSON.stringify({
      properties
    })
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
      portfolio => String(portfolio.id) === String(idArg)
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
  // Inspect GL and Bills for the first selected portfolio.
  // No HubSpot requests or writes are performed.
  // ----------------------------------------------------------

  if (mode === "raw") {
    const portfolio = selected[0];

    console.log(
      `\nInspecting GL for ${portfolio.name} (${portfolio.id}).`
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

    // FIX: Bills diagnostic runs here, outside the GL reduce.
    await inspectPortfolioBills(portfolio.id);

    console.log("\nRAW DIAGNOSTICS COMPLETE.");

    return;
  }


  // ----------------------------------------------------------
  // DRY / LIVE MODE
  // ----------------------------------------------------------

  validateBucketMapping();

  const hubSpotRecords = await getHubSpotPortfolios();

  const results = [];

  for (const portfolio of selected) {
    console.log(
      `\nProcessing ${portfolio.name} (${portfolio.id}).`
    );

    const transactions = await getGLTransactions(
      portfolio.id,
      historyStart,
      end
    );

    const summary = computeSummary(
      transactions,
      start,
      end
    );

    const result = {
      portfolioId: portfolio.id,
      portfolioName: portfolio.name,
      transactionCount: transactions.length,
      ...summary
    };

    results.push(result);

    console.log(
      JSON.stringify(result, null, 2)
    );

    if (mode === "dry") {
      console.log(
        `[DRY RUN] No HubSpot changes for ${portfolio.name}.`
      );

      continue;
    }

    if (summary.unpaid_bills === null) {
      throw new Error(
        `LIVE UPDATE BLOCKED for ${portfolio.name}: ` +
        "Unpaid Bills has not been implemented and verified."
      );
    }

    const hubSpotRecord = findHubSpotPortfolio(
      hubSpotRecords,
      portfolio.name
    );

    await updateExistingHubSpotPortfolio(
      hubSpotRecord.id,
      summary
    );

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
  }
}


// ============================================================
// START
// ============================================================

main().catch(error => {
  console.error("\nSYNC FAILED:");
  console.error(error.stack || error.message);

  process.exit(1);
});
