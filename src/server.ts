import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import dotenv from "dotenv";
import express from "express";
import { buildClusters, diffClusters } from "./aggregator";
import { runFullScan } from "./index";
import { runQueuedScrapeJobs } from "./job-worker";
import { resolveWorkspaceFilePath, resolveWorkspacePaths } from "./runtime-paths";
import { loadSignalSnapshotCoverageSummary } from "./signal-coverage";
import { buildSignalMarkdownExport } from "./signal-export";
import { runSignalRefresh } from "./signal-refresh";
import { createSignalStorage } from "./signal-storage";
import { getSpotHoldingMinUsd, runSpotHoldingsScan } from "./spot-holdings";
import { hasSupabaseStorage, loadLatestSpotHoldingsDashboard, persistSpotHoldingsSnapshot } from "./spot-storage";
import { classifySpotToken, getSpotTokenFilterConfig, normalizeSpotTokenSymbol } from "./spot-token-filter";
import { createStorage } from "./storage";
import { runSheetSyncToSupabase } from "./sync";
import { loadTrackedTraders } from "./trader-registry";
import { SignalMarketType, SignalTraderRunRecord } from "./types";
import { loadDurableOpenOrderDashboard } from "./open-order-storage";
import { fullScanConfigured, getFullScanStatus, startFallbackFullScan, startFullScan } from "./full-scan-control";
import { checkDailySnapshots } from "./signal-daily-guard";

dotenv.config();

type ScanRuntime = {
  running: boolean;
  logs: string[];
  lastError: string | null;
  lastSnapshotId: number | null;
  syncRunning: boolean;
  syncLastError: string | null;
  syncLastResult: unknown | null;
  jobsRunning: boolean;
  jobsLastError: string | null;
  jobsLastResult: unknown | null;
  signalsRunning: boolean;
  signalsLogs: string[];
  signalsLastError: string | null;
  signalsLastResult: unknown | null;
  signalsCurrentSnapshotId: number | null;
  spotRunning: boolean;
  spotLogs: string[];
  spotLastError: string | null;
  spotLastResult: unknown | null;
};

const app = express();
const cwd = process.cwd();
const paths = resolveWorkspacePaths(cwd);
const runtime: ScanRuntime = {
  running: false,
  logs: [],
  lastError: null,
  lastSnapshotId: null,
  syncRunning: false,
  syncLastError: null,
  syncLastResult: null,
  jobsRunning: false,
  jobsLastError: null,
  jobsLastResult: null,
  signalsRunning: false,
  signalsLogs: [],
  signalsLastError: null,
  signalsLastResult: null,
  signalsCurrentSnapshotId: null,
  spotRunning: false,
  spotLogs: [],
  spotLastError: null,
  spotLastResult: null,
};

const AUTH_COOKIE_NAME = "signals_auth";
const AUTH_COOKIE_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 14;
const AUTH_USERNAME = process.env.APP_USERNAME || process.env.SIGNALS_APP_USERNAME || "admin";
const AUTH_PASSWORD = process.env.APP_PASSWORD || process.env.SIGNALS_APP_PASSWORD || "";
const AUTH_SECRET =
  process.env.APP_COOKIE_SECRET ||
  process.env.SIGNALS_APP_COOKIE_SECRET ||
  process.env.APP_PASSWORD ||
  "local-signals-secret";
const RUN_SYNCHRONOUSLY = Boolean(process.env.VERCEL);
const READ_ONLY_HOSTED = Boolean(process.env.VERCEL) || process.env.LOCAL_UI_PREVIEW === "1";
const HOSTED_MUTATION_ERROR = "Vercel is read-only; run refreshes through GitHub Actions";
let marketPulseCache: { fetchedAt: number; payload: { asOf: string; coins: unknown[]; [key: string]: unknown } } | null = null;

function rejectHostedMutation(res: express.Response): boolean {
  if (!READ_ONLY_HOSTED) return false;
  res.status(409).json({ error: HOSTED_MUTATION_ERROR });
  return true;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  return cookieHeader.split(";").reduce<Record<string, string>>((acc, chunk) => {
    const [key, ...rest] = chunk.split("=");
    const normalizedKey = String(key || "").trim();
    if (!normalizedKey) return acc;
    acc[normalizedKey] = decodeURIComponent(rest.join("=").trim());
    return acc;
  }, {});
}

function signAuthPayload(payload: string): string {
  return crypto.createHmac("sha256", AUTH_SECRET).update(payload).digest("hex");
}

function credentialsMatch(actual: string, expected: string): boolean {
  const actualDigest = crypto.createHash("sha256").update(actual).digest();
  const expectedDigest = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(actualDigest, expectedDigest);
}

function hasAtlasToken(req: express.Request): boolean {
  const expected = String(process.env.ATLAS_STATUS_TOKEN || "").trim();
  const authorization = String(req.get("authorization") || "");
  const provided = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
  if (!expected || !provided) return false;
  return credentialsMatch(provided, expected);
}

function vietnamDay(value: string | null | undefined): string | null {
  if (!value || !Number.isFinite(new Date(value).getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(value));
}

function todayInVietnam(): string {
  return vietnamDay(new Date().toISOString()) || "";
}

function createAuthCookieValue(): string {
  const expiresAt = Date.now() + AUTH_COOKIE_MAX_AGE_MS;
  const payload = JSON.stringify({ expiresAt });
  const encoded = Buffer.from(payload, "utf-8").toString("base64url");
  const signature = signAuthPayload(encoded);
  return `${encoded}.${signature}`;
}

function isAuthenticated(req: express.Request): boolean {
  if (!AUTH_PASSWORD) return true;
  const rawCookie = parseCookies(req.headers.cookie)[AUTH_COOKIE_NAME];
  if (!rawCookie) return false;
  const [encoded, signature] = rawCookie.split(".");
  if (!encoded || !signature) return false;
  if (signAuthPayload(encoded) !== signature) return false;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf-8")) as {
      expiresAt?: number;
    };
    return Number(parsed.expiresAt || 0) > Date.now();
  } catch {
    return false;
  }
}

function buildAuthCookie(req: express.Request, value: string): string {
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https";
  const parts = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(AUTH_COOKIE_MAX_AGE_MS / 1000)}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function buildExpiredAuthCookie(req: express.Request): string {
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https";
  const parts = [
    `${AUTH_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function requireSignalsAuth(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (isAuthenticated(req)) {
    next();
    return;
  }

  const wantsHtml = String(req.headers.accept || "").includes("text/html");
  if (wantsHtml) {
    res.redirect("/login");
    return;
  }

  res.status(401).json({ error: "Authentication required" });
}

function parseMarketType(input: unknown): SignalMarketType {
  return String(input || "").toLowerCase() === "tradfi" ? "tradfi" : "crypto";
}

function buildSpotUrl(walletAddress: string): string {
  return `https://hypurrscan.io/address/${walletAddress}#spot`;
}

function getSpotHoldingsOutputPath() {
  const spotDir = path.join(paths.processedDataDir, "spot-holdings");
  const outputPath = path.join(spotDir, "spot-holdings.json");
  const legacyOutputPath = path.join(spotDir, "spot-holdings-over-50.json");
  return fs.existsSync(outputPath) || !fs.existsSync(legacyOutputPath) ? outputPath : legacyOutputPath;
}

function loadSpotHoldingsDashboardFromFile() {
  const outputPath = getSpotHoldingsOutputPath();
  const minUsd = getSpotHoldingMinUsd();
  if (!fs.existsSync(outputPath)) {
    return {
      generatedAt: null,
      outputPath: resolveWorkspaceFilePath(cwd, outputPath) ? path.relative(cwd, outputPath) : outputPath,
      summary: {
        tradersScanned: 0,
        tradersWithRelevantHoldings: 0,
        failures: 0,
        minUsd,
        rawHoldings: 0,
        keptHoldings: 0,
        relevantHoldings: 0,
        filteredOut: { stable: 0, trash: 0, unrelated: 0 },
        includeTokens: Array.from(getSpotTokenFilterConfig().includeTokens),
        relevantTokens: Array.from(getSpotTokenFilterConfig().includeTokens),
      },
      rows: [],
    };
  }

  const payload = JSON.parse(fs.readFileSync(outputPath, "utf-8")) as {
    generatedAt?: string;
    tradersScanned?: number;
    failures?: number;
    minUsd?: number;
    tokenFilter?: {
      includeTokens?: string[];
      relevantTokens?: string[];
      filteredOut?: { stable?: number; trash?: number; unrelated?: number };
    };
    results?: Array<{
      traderName?: string;
      walletAddress?: string;
      spotUrl?: string;
      holdings?: Array<{ token?: string; valueUsd?: number; valueText?: string }>;
    }>;
  };

  const filterConfig = getSpotTokenFilterConfig();
  const grouped = new Map<
    string,
    {
      token: string;
      holders: Map<
        string,
        {
          traderName: string;
          walletAddress: string;
          spotUrl: string;
          valueUsd: number;
        }
      >;
      totalValueUsd: number;
    }
  >();
  const filteredOut = { stable: 0, trash: 0, unrelated: 0 };
  let rawHoldings = 0;
  let keptHoldings = 0;

  for (const trader of payload.results || []) {
    const traderName = String(trader.traderName || "").trim();
    const walletAddress = String(trader.walletAddress || "").trim().toLowerCase();
    if (!traderName || !walletAddress) continue;

    for (const holding of trader.holdings || []) {
      rawHoldings += 1;
      const token = normalizeSpotTokenSymbol(String(holding.token || ""));
      const valueUsd = Number(holding.valueUsd || 0);
      if (!Number.isFinite(valueUsd) || valueUsd <= minUsd) continue;

      const category = classifySpotToken(token, filterConfig);
      if (category !== "displayable") {
        filteredOut[category] += 1;
        continue;
      }

      keptHoldings += 1;

      const entry =
        grouped.get(token) ||
        {
          token,
          holders: new Map(),
          totalValueUsd: 0,
        };
      const existing = entry.holders.get(walletAddress);
      entry.holders.set(walletAddress, {
        traderName,
        walletAddress,
        spotUrl: String(trader.spotUrl || "") || buildSpotUrl(walletAddress),
        valueUsd: (existing?.valueUsd || 0) + valueUsd,
      });
      entry.totalValueUsd += valueUsd;
      grouped.set(token, entry);
    }
  }

  const rows = Array.from(grouped.values())
    .map((entry) => {
      const holders = Array.from(entry.holders.values()).sort((a, b) => b.valueUsd - a.valueUsd);
      const topHolder = holders[0] || null;
      return {
        token: entry.token,
        holdersCount: holders.length,
        totalValueUsd: Number(entry.totalValueUsd.toFixed(2)),
        avgValueUsd: holders.length ? Number((entry.totalValueUsd / holders.length).toFixed(2)) : 0,
        topHolderName: topHolder?.traderName || null,
        topHolderWallet: topHolder?.walletAddress || null,
        topHolderValueUsd: topHolder?.valueUsd || 0,
        holders,
      };
    })
    .sort((a, b) => {
      if (b.holdersCount !== a.holdersCount) return b.holdersCount - a.holdersCount;
      if (b.totalValueUsd !== a.totalValueUsd) return b.totalValueUsd - a.totalValueUsd;
      return a.token.localeCompare(b.token, undefined, { sensitivity: "base" });
    });

  return {
    generatedAt: payload.generatedAt || null,
    outputPath: path.relative(cwd, outputPath),
    summary: {
      tradersScanned: Number(payload.tradersScanned || 0),
      tradersWithRelevantHoldings: rows.reduce((count, row) => count + row.holdersCount, 0),
      failures: Number(payload.failures || 0),
      minUsd,
      rawHoldings,
      keptHoldings,
      relevantHoldings: keptHoldings,
      filteredOut: payload.tokenFilter?.filteredOut || filteredOut,
      includeTokens: payload.tokenFilter?.includeTokens || payload.tokenFilter?.relevantTokens || Array.from(filterConfig.includeTokens),
      relevantTokens: payload.tokenFilter?.includeTokens || payload.tokenFilter?.relevantTokens || Array.from(filterConfig.includeTokens),
    },
    rows,
  };
}

async function loadSpotHoldingsDashboard() {
  if (process.env.VERCEL && !hasSupabaseStorage()) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required on Vercel for spot holdings");
  }
  if (hasSupabaseStorage()) return loadLatestSpotHoldingsDashboard();
  return loadSpotHoldingsDashboardFromFile();
}

function startSpotHoldingsRefresh(): { started: boolean; alreadyRunning: boolean; promise: Promise<void> | null } {
  if (runtime.spotRunning) {
    return { started: false, alreadyRunning: true, promise: null };
  }

  runtime.spotRunning = true;
  runtime.spotLogs = [];
  runtime.spotLastError = null;
  runtime.spotLastResult = null;

  const logger = (line: string) => {
    const formatted = `${new Date().toISOString()} ${line}`;
    runtime.spotLogs.push(formatted);
    if (runtime.spotLogs.length > 2000) runtime.spotLogs.shift();
    console.log(formatted);
  };

  const promise = runSpotHoldingsScan({ cwd, logger })
    .then(async (result) => {
      if (process.env.VERCEL && !hasSupabaseStorage()) {
        throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required on Vercel for spot persistence");
      }
      const snapshotId = hasSupabaseStorage() ? await persistSpotHoldingsSnapshot(result) : null;
      runtime.spotLastResult = {
        snapshotId,
        generatedAt: result.generatedAt,
        tradersScanned: result.tradersScanned,
        tradersWithFilteredHoldings: result.tradersWithFilteredHoldings,
        failures: result.failures,
      };
    })
    .catch((error) => {
      runtime.spotLastError = (error as Error)?.message || String(error);
      logger(`Spot holdings fatal error: ${runtime.spotLastError}`);
    })
    .finally(() => {
      runtime.spotRunning = false;
    });

  return { started: true, alreadyRunning: false, promise };
}

async function buildSignalRunSummary(storage: ReturnType<typeof createSignalStorage>, snapshotId: number) {
  const runs = await storage.getSignalTraderRuns(snapshotId);
  const latestRuns = getLatestSignalRunsByWallet(runs);
  const failedCount = latestRuns.filter((run) => run.status === "failed").length;
  const zeroPositionCount = latestRuns.filter(
    (run) => run.status === "success" && Number(run.positionsFound || 0) === 0,
  ).length;
  const tradersWithPositionsCount = latestRuns.filter(
    (run) => run.status === "success" && Number(run.positionsFound || 0) > 0,
  ).length;

  return {
    totalRuns: latestRuns.length,
    failedCount,
    zeroPositionCount,
    tradersWithPositionsCount,
  };
}

function getLatestSignalRunsByWallet(runs: SignalTraderRunRecord[]): SignalTraderRunRecord[] {
  const latestByWallet = new Map<string, SignalTraderRunRecord>();
  for (const run of runs) {
    latestByWallet.set(String(run.walletAddress || "").trim().toLowerCase(), run);
  }
  return Array.from(latestByWallet.values());
}

async function buildSignalCoverageSummary(
  storage: ReturnType<typeof createSignalStorage>,
  snapshotId: number,
) {
  return loadSignalSnapshotCoverageSummary(storage, snapshotId);
}

app.use(express.json());
app.use(
  "/dashboard",
  (req, res, next) => {
    if (
      (req.path === "/" || req.path === "/index.html" || req.path === "/admin.html") &&
      !isAuthenticated(req)
    ) {
      res.redirect("/login");
      return;
    }
    next();
  },
  express.static(paths.dashboardDir, { index: false }),
);
app.use("/screenshots", requireSignalsAuth, express.static(paths.screenshotsDir));
app.use("/api/signals", requireSignalsAuth);

app.get("/", (req, res) => {
  res.redirect(isAuthenticated(req) ? "/dashboard" : "/login");
});

app.get("/login", (_req, res) => {
  res.sendFile(path.join(paths.dashboardDir, "login.html"));
});

app.post("/api/auth/login", (req, res) => {
  const username = String(req.body?.username || "");
  const password = String(req.body?.password || "");
  if (
    AUTH_PASSWORD &&
    (!credentialsMatch(username, AUTH_USERNAME) || !credentialsMatch(password, AUTH_PASSWORD))
  ) {
    res.status(401).json({ ok: false, error: "Invalid username or password" });
    return;
  }

  res.setHeader("Set-Cookie", buildAuthCookie(req, createAuthCookieValue()));
  res.json({ ok: true });
});

app.post("/api/auth/logout", (req, res) => {
  res.setHeader("Set-Cookie", buildExpiredAuthCookie(req));
  res.json({ ok: true });
});

app.get("/api/auth/session", (req, res) => {
  res.json({ authenticated: isAuthenticated(req) });
});

app.get("/dashboard", requireSignalsAuth, (_req, res) => {
  res.sendFile(path.join(paths.dashboardDir, "index.html"));
});

app.get("/dashboard/", requireSignalsAuth, (_req, res) => {
  res.sendFile(path.join(paths.dashboardDir, "index.html"));
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    readOnly: READ_ONLY_HOSTED,
    localUiPreview: process.env.LOCAL_UI_PREVIEW === "1",
    scanDemo: process.env.LOCAL_UI_PREVIEW === "1",
    fullScan: { remote: Boolean(process.env.VERCEL) && process.env.LOCAL_UI_PREVIEW !== "1", configured: fullScanConfigured() && Boolean(AUTH_PASSWORD) },
    running: runtime.running,
    syncRunning: runtime.syncRunning,
    jobsRunning: runtime.jobsRunning,
    signalsRunning: runtime.signalsRunning,
    spotRunning: runtime.spotRunning,
  });
});

app.get("/api/atlas-status", async (req, res) => {
  if (!hasAtlasToken(req)) {
    res.status(401).json({ product: "cex", snapshotState: "unavailable" });
    return;
  }

  const storage = createSignalStorage(cwd);
  try {
    const signalSnapshotId = await storage.getLatestSignalSnapshotId();
    const signalSnapshot = signalSnapshotId ? await storage.getSignalSnapshot(signalSnapshotId) : null;
    const spotSnapshot = await loadSpotHoldingsDashboard();
    const spotSnapshotId = "snapshotId" in spotSnapshot ? spotSnapshot.snapshotId : null;
    const today = todayInVietnam();
    const signalIsFresh = vietnamDay(signalSnapshot?.finished_at || signalSnapshot?.created_at) === today;
    const spotIsFresh = vietnamDay(spotSnapshot.generatedAt) === today;
    res.set("Cache-Control", "no-store").json({
      product: "cex",
      snapshotState: signalIsFresh && spotIsFresh ? "fresh" : "missing",
      snapshotKey: signalSnapshotId && spotSnapshotId
        ? `${signalSnapshotId}:${spotSnapshotId}`
        : null,
    });
  } catch {
    res.status(503).set("Cache-Control", "no-store").json({ product: "cex", snapshotState: "unavailable" });
  } finally {
    storage.close();
  }
});

app.get("/api/cron/cex-scan-fallback", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const secret = process.env.CRON_SECRET;
  if (!secret || !credentialsMatch(req.get("authorization") || "", `Bearer ${secret}`)) {
    res.sendStatus(401);
    return;
  }
  // Express also matches HEAD requests to GET handlers.
  if (req.method !== "GET") {
    res.set("Allow", "GET").sendStatus(405);
    return;
  }

  try {
    const { shouldRun } = await checkDailySnapshots();
    if (!shouldRun) {
      res.json({ outcome: "snapshot-complete" });
      return;
    }

    const result = await startFallbackFullScan();
    const outcome = "alreadyRunning" in result && result.alreadyRunning
      ? "already-running"
      : result.pending ? "awaiting-github" : "dispatched";
    res.status(outcome === "already-running" ? 200 : 202).json({
      outcome,
      runId: result.run?.id ?? null,
      requestId: result.requestId,
    });
  } catch (error) {
    console.error("CEX scan fallback failed:", (error as Error).message);
    res.status(503).json({ outcome: "unavailable" });
  }
});

app.use("/api", requireSignalsAuth);

app.get("/api/full-scan/status", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!process.env.VERCEL || process.env.LOCAL_UI_PREVIEW === "1" || !AUTH_PASSWORD) {
    res.status(409).json({ error: "Remote Full Scan is available only on the authenticated hosted dashboard." });
    return;
  }
  try {
    res.json(await getFullScanStatus(typeof req.query.runId === "string" ? req.query.runId : undefined,
      typeof req.query.requestId === "string" ? req.query.requestId : undefined));
  } catch (error) {
    res.status(503).json({ error: (error as Error)?.message || "Unable to read scan progress" });
  }
});

app.post("/api/full-scan", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!process.env.VERCEL || process.env.LOCAL_UI_PREVIEW === "1" || !AUTH_PASSWORD) {
    res.status(409).json({ error: "Remote Full Scan is available only on the authenticated hosted dashboard." });
    return;
  }
  let sameOrigin = false;
  try { sameOrigin = new URL(req.get("origin") || "").host === req.get("host"); } catch { /* Missing origin fails closed. */ }
  if (!sameOrigin || req.get("sec-fetch-site") === "cross-site" || !req.is("application/json")) {
    res.status(403).json({ error: "Start scans from this dashboard." });
    return;
  }
  try { res.status(202).json(await startFullScan()); }
  catch (error) { res.status(503).json({ error: (error as Error)?.message || "Unable to start Full Scan" }); }
});

app.get("/api/market-pulse", async (_req, res) => {
  if (marketPulseCache && Date.now() - marketPulseCache.fetchedAt < 60_000) {
    res.set("Cache-Control", "private, no-store").json(marketPulseCache.payload);
    return;
  }
  try {
    const response = await fetch("https://koalabot.io/api/market-pulse", { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error(`Market Pulse returned ${response.status}`);
    const payload = await response.json() as { asOf?: unknown; coins?: unknown; [key: string]: unknown };
    if (!payload || typeof payload.asOf !== "string" || !Array.isArray(payload.coins)) {
      throw new Error("Market Pulse returned an invalid payload");
    }
    marketPulseCache = { fetchedAt: Date.now(), payload: payload as { asOf: string; coins: unknown[]; [key: string]: unknown } };
    res.set("Cache-Control", "private, no-store").json(payload);
  } catch (error) {
    if (marketPulseCache) {
      res.set("Cache-Control", "private, no-store").set("X-Pulse-Stale", "true")
        .json({ ...marketPulseCache.payload, stale: true });
      return;
    }
    res.status(502).json({ error: (error as Error)?.message || "Market Pulse unavailable" });
  }
});

app.get("/api/artifacts/file", (req, res) => {
  const requestedPath = typeof req.query.path === "string" ? req.query.path : "";
  const resolvedPath = resolveWorkspaceFilePath(cwd, requestedPath);
  if (!resolvedPath || !fs.existsSync(resolvedPath)) {
    res.status(404).json({ error: "Artifact not found" });
    return;
  }

  res.sendFile(resolvedPath);
});

app.get("/api/spot-holdings", async (_req, res) => {
  try {
    res.json(await loadSpotHoldingsDashboard());
  } catch (error) {
    res.status(500).json({ error: (error as Error)?.message || String(error) });
  }
});

app.get("/api/open-orders", async (_req, res) => {
  try {
    const dashboard = await loadDurableOpenOrderDashboard(cwd);
    if (!dashboard) {
      res.status(404).json({ error: "No native open-order snapshot is available yet" });
      return;
    }
    res.set("Cache-Control", "no-store").json({
      snapshot: dashboard.snapshot,
      overview: dashboard.overview,
      assets: dashboard.assets,
    });
  } catch (error) {
    res.status(500).json({ error: (error as Error)?.message || String(error) });
  }
});

app.get("/api/open-orders/:asset", async (req, res) => {
  try {
    const dashboard = await loadDurableOpenOrderDashboard(cwd);
    const asset = decodeURIComponent(req.params.asset);
    const detail = dashboard?.details[asset];
    if (!detail) {
      res.status(404).json({ error: "Open-order asset not found" });
      return;
    }
    res.set("Cache-Control", "no-store").json({ snapshot: dashboard.snapshot, detail });
  } catch (error) {
    res.status(500).json({ error: (error as Error)?.message || String(error) });
  }
});

app.post("/api/spot-holdings/refresh", async (_req, res) => {
  if (READ_ONLY_HOSTED) {
    res.status(409).json({ error: "Refresh runs through GitHub Actions; Vercel is read-only" });
    return;
  }
  const spotRefresh = startSpotHoldingsRefresh();
  if (!spotRefresh.started && spotRefresh.alreadyRunning) {
    res.status(409).json({ error: "Spot holdings refresh already running" });
    return;
  }

  if (RUN_SYNCHRONOUSLY) {
    await spotRefresh.promise;
    if (runtime.spotLastError) {
      res.status(500).json({ ok: false, error: runtime.spotLastError });
      return;
    }
    res.json({ ok: true, started: true, completed: true, result: runtime.spotLastResult });
    return;
  }

  res.json({ ok: true, started: true });
});

app.get("/api/spot-holdings/refresh/status", (_req, res) => {
  res.json({
    running: runtime.spotRunning,
    lastError: runtime.spotLastError,
    lastResult: runtime.spotLastResult,
    logs: runtime.spotLogs.slice(-500),
  });
});

app.get("/api/scans", (_req, res) => {
  const storage = createStorage(cwd);
  try {
    res.json({ scans: storage.getSnapshotSummaries() });
  } finally {
    storage.close();
  }
});

app.get("/api/scan/status", (_req, res) => {
  res.json({
    running: runtime.running,
    lastError: runtime.lastError,
    lastSnapshotId: runtime.lastSnapshotId,
    logs: runtime.logs.slice(-500),
  });
});

app.get("/api/sync/status", (_req, res) => {
  res.json({
    running: runtime.syncRunning,
    lastError: runtime.syncLastError,
    lastResult: runtime.syncLastResult,
  });
});

app.get("/api/jobs/status", (_req, res) => {
  res.json({
    running: runtime.jobsRunning,
    lastError: runtime.jobsLastError,
    lastResult: runtime.jobsLastResult,
  });
});

app.post("/api/signals/refresh", async (_req, res) => {
  if (READ_ONLY_HOSTED) {
    res.status(409).json({ error: "Refresh runs through GitHub Actions; Vercel is read-only" });
    return;
  }
  if (!RUN_SYNCHRONOUSLY && runtime.signalsRunning) {
    res.status(409).json({
      error: "Signals refresh already running",
      snapshotId: runtime.signalsCurrentSnapshotId,
    });
    return;
  }

  const storage = createSignalStorage(cwd);
  let traders = [] as ReturnType<typeof loadTrackedTraders>;
  let snapshotId = 0;

  try {
    traders = loadTrackedTraders(cwd).filter((trader) => trader.isActive);
    await storage.replaceTrackedTraders(traders);
    snapshotId = await storage.createSignalSnapshot(traders.length);
  } catch (error) {
    storage.close();
    res.status(500).json({ ok: false, error: (error as Error)?.message || String(error) });
    return;
  }
  storage.close();

  runtime.signalsRunning = true;
  runtime.signalsLogs = [];
  runtime.signalsLastError = null;
  runtime.signalsLastResult = null;
  runtime.signalsCurrentSnapshotId = snapshotId;

  const logger = (line: string) => {
    const formatted = `${new Date().toISOString()} ${line}`;
    runtime.signalsLogs.push(formatted);
    if (runtime.signalsLogs.length > 2000) runtime.signalsLogs.shift();
    console.log(formatted);
  };

  const refreshPromise = runSignalRefresh({ cwd, logger, snapshotId, traders })
    .then((result) => {
      runtime.signalsLastResult = result;
    })
    .catch((error) => {
      runtime.signalsLastError = (error as Error)?.message || String(error);
      logger(`Signals fatal error: ${runtime.signalsLastError}`);
    })
    .finally(() => {
      runtime.signalsRunning = false;
    });
  const spotRefresh = startSpotHoldingsRefresh();

  if (RUN_SYNCHRONOUSLY) {
    await Promise.all([refreshPromise, spotRefresh.promise || Promise.resolve()]);
    if (runtime.signalsLastError) {
      res.status(500).json({ ok: false, error: runtime.signalsLastError, snapshotId });
      return;
    }
    res.json({
      ok: true,
      started: true,
      completed: true,
      snapshotId,
      tradersTotal: traders.length,
      result: runtime.signalsLastResult,
      spotStarted: spotRefresh.started,
      spotAlreadyRunning: spotRefresh.alreadyRunning,
      spotResult: runtime.spotLastResult,
      spotError: runtime.spotLastError,
    });
    return;
  }

  res.json({
    ok: true,
    started: true,
    snapshotId,
    tradersTotal: traders.length,
    spotStarted: spotRefresh.started,
    spotAlreadyRunning: spotRefresh.alreadyRunning,
  });
});

app.get("/api/signals/refresh/:snapshotId/status", async (req, res) => {
  const snapshotId = Number(req.params.snapshotId);
  if (!Number.isFinite(snapshotId)) {
    res.status(400).json({ error: "Invalid snapshotId" });
    return;
  }

  const storage = createSignalStorage(cwd);
  try {
    const snapshot = await storage.getSignalSnapshot(snapshotId);
    if (!snapshot) {
      res.status(404).json({ error: "Signal snapshot not found" });
      return;
    }

    const runs = await storage.getSignalTraderRuns(snapshotId);
    const isThisSnapshotRunning = runtime.signalsRunning && runtime.signalsCurrentSnapshotId === snapshotId;

    res.json({
      snapshot,
      runs,
      runtime: {
        running: isThisSnapshotRunning,
        snapshotRunning: snapshot.status === "running",
        canContinue:
          !isThisSnapshotRunning &&
          (snapshot.status === "running" || snapshot.status === "partial" || snapshot.status === "failed"),
        logs:
          runtime.signalsCurrentSnapshotId === snapshotId
            ? runtime.signalsLogs.slice(-500)
            : [],
        lastError:
          runtime.signalsCurrentSnapshotId === snapshotId ? runtime.signalsLastError : null,
      },
    });
  } finally {
    storage.close();
  }
});

app.post("/api/signals/refresh/:snapshotId/continue", async (req, res) => {
  if (READ_ONLY_HOSTED) {
    res.status(409).json({ error: "Refresh runs through GitHub Actions; Vercel is read-only" });
    return;
  }
  const snapshotId = Number(req.params.snapshotId);
  if (!Number.isFinite(snapshotId)) {
    res.status(400).json({ error: "Invalid snapshotId" });
    return;
  }

  if (!RUN_SYNCHRONOUSLY && runtime.signalsRunning) {
    res.status(409).json({
      error: "Signals refresh already running",
      snapshotId: runtime.signalsCurrentSnapshotId,
    });
    return;
  }

  runtime.signalsRunning = true;
  runtime.signalsLogs = [];
  runtime.signalsLastError = null;
  runtime.signalsLastResult = null;
  runtime.signalsCurrentSnapshotId = snapshotId;

  const logger = (line: string) => {
    const formatted = `${new Date().toISOString()} ${line}`;
    runtime.signalsLogs.push(formatted);
    if (runtime.signalsLogs.length > 2000) runtime.signalsLogs.shift();
    console.log(formatted);
  };

  const continuePromise = runSignalRefresh({ cwd, logger, snapshotId, retryFailed: true })
    .then((result) => {
      runtime.signalsLastResult = result;
    })
    .catch((error) => {
      const message = (error as Error)?.message || String(error);
      runtime.signalsLastError = message;
      logger(`Signals continuation error: ${message}`);
    })
    .finally(() => {
      runtime.signalsRunning = false;
    });

  if (RUN_SYNCHRONOUSLY) {
    await continuePromise;
    if (runtime.signalsLastError) {
      res.status(500).json({ ok: false, error: runtime.signalsLastError, snapshotId });
      return;
    }
    res.json({ ok: true, continued: true, completed: true, snapshotId, result: runtime.signalsLastResult });
    return;
  }

  res.json({ ok: true, continued: true, snapshotId });
});

app.get("/api/signals/snapshots", async (_req, res) => {
  const storage = createSignalStorage(cwd);
  try {
    const snapshots = await storage.getSignalSnapshots();
    res.json({ snapshots: READ_ONLY_HOSTED
      ? snapshots.filter((snapshot) => snapshot.status === "success" || snapshot.status === "partial")
      : snapshots });
  } finally {
    storage.close();
  }
});

app.get("/api/signals/latest", async (req, res) => {
  const market = parseMarketType(req.query.market);
  const storage = createSignalStorage(cwd);
  try {
    const snapshotId = await storage.getLatestSignalSnapshotId();
    if (!snapshotId) {
      res.json({ snapshot: null, market, rows: [] });
      return;
    }

    res.json({
      snapshot: await storage.getSignalSnapshot(snapshotId),
      market,
      rows: await storage.getTokenSignalMetrics(snapshotId, market),
      runSummary: await buildSignalRunSummary(storage, snapshotId),
      coverageSummary: await buildSignalCoverageSummary(storage, snapshotId),
    });
  } finally {
    storage.close();
  }
});

app.get("/api/signals/:snapshotId", async (req, res) => {
  const snapshotId = Number(req.params.snapshotId);
  const market = parseMarketType(req.query.market);
  if (!Number.isFinite(snapshotId)) {
    res.status(400).json({ error: "Invalid snapshotId" });
    return;
  }

  const storage = createSignalStorage(cwd);
  try {
    const snapshot = await storage.getSignalSnapshot(snapshotId);
    if (!snapshot) {
      res.status(404).json({ error: "Signal snapshot not found" });
      return;
    }

    res.json({
      snapshot,
      market,
      rows: await storage.getTokenSignalMetrics(snapshotId, market),
      runSummary: await buildSignalRunSummary(storage, snapshotId),
      coverageSummary: await buildSignalCoverageSummary(storage, snapshotId),
    });
  } finally {
    storage.close();
  }
});

app.get("/api/signals/:snapshotId/export", async (req, res) => {
  const snapshotId = Number(req.params.snapshotId);
  const market = parseMarketType(req.query.market);
  if (!Number.isFinite(snapshotId)) {
    res.status(400).json({ error: "Invalid snapshotId" });
    return;
  }

  const storage = createSignalStorage(cwd);
  try {
    const snapshot = await storage.getSignalSnapshot(snapshotId);
    if (!snapshot) {
      res.status(404).json({ error: "Signal snapshot not found" });
      return;
    }

    const metrics = await storage.getTokenSignalMetrics(snapshotId, market);
    const positions = await storage.getTraderPositions(snapshotId);
    const runs = await storage.getSignalTraderRuns(snapshotId);

    res.json({
      snapshotId,
      market,
      format: "markdown",
      text: buildSignalMarkdownExport({ snapshot, market, metrics, positions, runs }),
    });
  } finally {
    storage.close();
  }
});

app.get("/api/signals/:snapshotId/token/:token", async (req, res) => {
  const snapshotId = Number(req.params.snapshotId);
  const token = decodeURIComponent(req.params.token);
  if (!Number.isFinite(snapshotId)) {
    res.status(400).json({ error: "Invalid snapshotId" });
    return;
  }

  const storage = createSignalStorage(cwd);
  try {
    const snapshot = await storage.getSignalSnapshot(snapshotId);
    if (!snapshot) {
      res.status(404).json({ error: "Signal snapshot not found" });
      return;
    }

    const cryptoMetrics = await storage.getTokenSignalMetrics(snapshotId, "crypto");
    const tradfiMetrics = await storage.getTokenSignalMetrics(snapshotId, "tradfi");
    const metric = cryptoMetrics
      .concat(tradfiMetrics)
      .find((row) => row.token === token);

    res.json({
      snapshot,
      metric: metric || null,
      ...(await storage.getTokenDrilldown(snapshotId, token)),
    });
  } finally {
    storage.close();
  }
});

app.post("/api/admin/sync-sheet", async (_req, res) => {
  if (rejectHostedMutation(res)) return;
  if (runtime.syncRunning) {
    res.status(409).json({ error: "Sync already running" });
    return;
  }

  runtime.syncRunning = true;
  runtime.syncLastError = null;
  runtime.syncLastResult = null;

  try {
    const result = await runSheetSyncToSupabase({ cwd });
    runtime.syncLastResult = result;
    res.json({ ok: true, result });
  } catch (error) {
    const message = (error as Error)?.message || String(error);
    runtime.syncLastError = message;
    res.status(500).json({ ok: false, error: message });
  } finally {
    runtime.syncRunning = false;
  }
});

app.post("/api/admin/run-scrape-jobs", async (req, res) => {
  if (rejectHostedMutation(res)) return;
  if (runtime.jobsRunning) {
    res.status(409).json({ error: "Scrape jobs already running" });
    return;
  }

  runtime.jobsRunning = true;
  runtime.jobsLastError = null;
  runtime.jobsLastResult = null;

  try {
    const limitRaw = Number(req.body?.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
    const result = await runQueuedScrapeJobs({ cwd, limit });
    runtime.jobsLastResult = result;
    res.json({ ok: true, result });
  } catch (error) {
    const message = (error as Error)?.message || String(error);
    runtime.jobsLastError = message;
    res.status(500).json({ ok: false, error: message });
  } finally {
    runtime.jobsRunning = false;
  }
});

app.post("/api/scan", async (_req, res) => {
  if (rejectHostedMutation(res)) return;
  if (runtime.running) {
    res.status(409).json({ error: "Scan already running" });
    return;
  }

  runtime.running = true;
  runtime.logs = [];
  runtime.lastError = null;
  runtime.lastSnapshotId = null;

  const logger = (line: string) => {
    const formatted = `${new Date().toISOString()} ${line}`;
    runtime.logs.push(formatted);
    if (runtime.logs.length > 2000) runtime.logs.shift();
    console.log(formatted);
  };

  const scanPromise = runFullScan({ cwd, logger })
    .then((result) => {
      runtime.lastSnapshotId = result.snapshotId;
    })
    .catch((error) => {
      runtime.lastError = (error as Error)?.message || String(error);
      logger(`Fatal scan error: ${runtime.lastError}`);
    })
    .finally(() => {
      runtime.running = false;
    });

  if (RUN_SYNCHRONOUSLY) {
    await scanPromise;
    if (runtime.lastError) {
      res.status(500).json({ ok: false, error: runtime.lastError });
      return;
    }
    res.json({ started: true, completed: true, snapshotId: runtime.lastSnapshotId });
    return;
  }

  res.json({ started: true });
});

app.get("/api/wallets", (req, res) => {
  const snapshotId = Number(req.query.snapshotId);
  const storage = createStorage(cwd);
  try {
    const selectedSnapshotId = Number.isFinite(snapshotId) ? snapshotId : storage.getLatestSnapshotId();
    if (!selectedSnapshotId) {
      res.json({ snapshotId: null, wallets: [] });
      return;
    }
    res.json({
      snapshotId: selectedSnapshotId,
      wallets: storage.getWalletNames(selectedSnapshotId),
      scanRecords: storage.getWalletScanRecords(selectedSnapshotId),
    });
  } finally {
    storage.close();
  }
});

app.get("/api/wallet/:label", (req, res) => {
  const storage = createStorage(cwd);
  const snapshotIdInput = Number(req.query.snapshotId);
  const walletLabel = decodeURIComponent(req.params.label);

  try {
    const snapshotId = Number.isFinite(snapshotIdInput)
      ? snapshotIdInput
      : storage.getLatestSnapshotId();
    if (!snapshotId) {
      res.status(404).json({ error: "No snapshots found" });
      return;
    }

    const holdings = storage.getWalletHoldings(snapshotId, walletLabel);
    const scanRecord = storage
      .getWalletScanRecords(snapshotId)
      .find((row) => row.wallet_label === walletLabel);
    res.json({ snapshotId, walletLabel, holdings, scanRecord });
  } finally {
    storage.close();
  }
});

app.get("/api/clusters", (req, res) => {
  const storage = createStorage(cwd);
  const snapshotIdInput = Number(req.query.snapshotId);
  try {
    const snapshotId = Number.isFinite(snapshotIdInput)
      ? snapshotIdInput
      : storage.getLatestSnapshotId();
    if (!snapshotId) {
      res.json({ snapshotId: null, clusters: [] });
      return;
    }
    const rows = storage.getHoldingsBySnapshot(snapshotId);
    const clusters = buildClusters(rows);
    res.json({ snapshotId, clusters });
  } finally {
    storage.close();
  }
});

app.get("/api/diff", (req, res) => {
  const a = Number(req.query.snapshotA);
  const b = Number(req.query.snapshotB);
  const storage = createStorage(cwd);

  try {
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      res.status(400).json({ error: "snapshotA and snapshotB are required numbers" });
      return;
    }
    const clusterA = buildClusters(storage.getHoldingsBySnapshot(a));
    const clusterB = buildClusters(storage.getHoldingsBySnapshot(b));
    const changes = diffClusters(clusterA, clusterB, 10);
    res.json({ snapshotA: a, snapshotB: b, changes });
  } finally {
    storage.close();
  }
});

export function startServer(): void {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "0.0.0.0";
  app.listen(port, host, () => {
    console.log(`Dashboard running at http://${host}:${port}`);
  });
}

if (require.main === module) {
  startServer();
}

export { app };
export default app;
