"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.disposeActivation = exports.activationSummary = exports.dismissWhatsNew = exports.whatsNew = exports.dismissGuide = exports.guideVisible = exports.guideSteps = exports.noteThemeChosen = exports.noteToolRun = exports.noteCommand = exports.reach = exports.initActivation = exports.onDidChangeActivation = exports.RELEASE_HIGHLIGHTS = exports.ACTIVATION_MILESTONES = void 0;
const capabilities_1 = require("../platform/capabilities");
const vscode = __importStar(require("vscode"));
const command_registry_1 = require("../utils/command-registry");
/**
 * Activation and onboarding state, kept locally in globalState.
 *
 * It records the first time each core action really happens (a request sent,
 * a scan completed, a database connected - not just a panel opened), the days
 * DevSnip Pro was used, and what the user dismissed. That drives the sidebar's
 * Getting started checklist and What's new card, counts towards the Feature
 * Explorer milestone, and sends one anonymous `activation_milestone` event per
 * first (only when analytics is allowed).
 */
exports.ACTIVATION_MILESTONES = [
    "first_launch", "first_tool", "first_api_request", "first_snippet", "first_ai_tool",
    "first_security_scan", "first_database_connection"
];
/** Firsts that are also Feature Explorer discoveries. */
const DISCOVERY = {
    first_api_request: "api_request",
    first_ai_tool: "ai_tool",
    first_security_scan: "security_scan",
    first_database_connection: "database_connection",
    first_snippet: "snippet"
};
/** The Getting started checklist: five high-value first steps, in a sensible order. */
const GUIDE = [
    { id: "first_api_request", title: "Send an API request", description: "Call any endpoint from the REST API Client.", command: "openGUI" },
    { id: "first_ai_tool", title: "Try an AI tool", description: "Count tokens, compare models or build a prompt.", command: "aiMlHub" },
    { id: "first_security_scan", title: "Run a security scan", description: "Audit this workspace or scan an endpoint.", command: "securityHub" },
    { id: "first_database_connection", title: "Connect a database", description: "Browse and edit Postgres, MySQL, MongoDB, Redis and more.", command: "databaseClient" },
    { id: "theme_chosen", title: "Pick a theme", description: "Preview the themes for every panel; your first 25 points unlock one.", command: "chooseTheme" }
];
/** Highlights per release, newest first. Shown once to users who updated past them. */
exports.RELEASE_HIGHLIGHTS = [
    {
        version: "11.95.3",
        items: [
            { title: "Open Shared Workspace below Database and share files up to 300 MiB", command: "sharedWorkspace" }
        ]
    },
    {
        version: "11.95.2",
        items: [
            { title: "Join a Shared Workspace with a password or workspace ID and password", command: "sharedWorkspace" }
        ]
    },
    {
        version: "11.93.0",
        items: [
            { title: "Find and stop processes using TCP ports in the desktop Port & Network Toolkit", command: "networkTools" }
        ]
    },
    {
        version: "11.92.0",
        items: [
            { title: "Discover models and pricing across 14 providers in the LLM API Tester", command: "llmApiTester" },
            { title: "Stream test requests and track usage, rate limits, and costs", command: "llmApiTester" }
        ]
    },
    {
        version: "11.91.1",
        items: [
            { title: "REST API Client: find the standalone API Studio app for Windows", command: "openGUI" },
            { title: "Database Client: the Database Studio card now shows the app logo", command: "databaseClient" }
        ]
    },
    {
        version: "11.91.0",
        items: [
            { title: "Explore the DevSnip Pro ecosystem: the Chrome extension, JetBrains plugin and Database Studio", command: "ecosystem" },
            { title: "Database Client: a Get it from Microsoft badge for Database Studio on Windows", command: "databaseClient" }
        ]
    },
    {
        version: "11.90.0",
        items: [
            { title: "Code Diff Checker: GitHub-style split and unified diffs with word-level highlights", command: "textDiff" },
            { title: "Code Diff Checker: syntax colours, collapsed unchanged code, change navigation and .diff export", command: "textDiff" },
            { title: "Database Studio for Windows: install the standalone database app from the Microsoft Store", command: "databaseClient" }
        ]
    },
    {
        version: "11.89.0",
        items: [
            { title: "API Response Inspector: explore JSON in a searchable tree and inspect responses up to 2 MB", command: "apiResponseInspector" },
            { title: "cURL Converter: Digest and NTLM auth, Windows cmd quoting, comments and 80 more cURL options", command: "curlConverter" },
            { title: "React / Next.js Generator: formatted, styled UI templates and a file-structure view", command: "reactGenerator" }
        ]
    },
    {
        version: "11.88.0",
        items: [
            { title: "Theme Studio: your own accent, background, corners, borders, shadows and fonts on every panel", command: "themeStudio" },
            { title: "Follow VS Code: pair a dark and a light DevSnip theme with VS Code's light/dark switch", command: "themeStudio" },
            { title: "Five new themes: GitHub Dark, GitHub Light, AMOLED Black, Ocean Blue and Purple Gradient", command: "chooseTheme" }
        ]
    },
    {
        version: "11.87.0",
        items: [
            { title: "Code previews in every tool: line numbers, highlighting for 40 languages, Wrap and Expand", command: "advancedToolsHub" },
            { title: "cURL Converter: 17 targets, batches, Postman/HAR export and redaction", command: "curlConverter" },
            { title: "API Response Inspector: HAR, NDJSON and SSE captures, response comparison and type exports", command: "apiResponseInspector" }
        ]
    },
    { version: "11.86.4", items: [{ title: "The Tools sidebar refreshes cached update alerts immediately at startup", command: "checkForUpdates" }] },
    { version: "11.86.3", items: [{ title: "Available updates now appear in the Tools sidebar, with hourly checks", command: "checkForUpdates" }] },
    {
        version: "11.86.2",
        items: [
            { title: "Database is now the second category in the Tools sidebar and All Tools hub", command: "databaseClient" },
            { title: "Cosmos DB emulator connections now accept the key copied from Microsoft’s documentation", command: "databaseClient" }
        ]
    },
    {
        version: "11.86.0",
        items: [
            { title: "Database Client: AWS, Azure and Google Cloud databases, with IAM, Entra ID and gcloud sign-in", command: "databaseClient" },
            { title: "Large tables stay responsive: SQLite runs off the main thread and row counts are cached", command: "databaseClient" },
            { title: "A status bar item tells you when a DevSnip Pro update is available", command: "checkForUpdates" }
        ]
    },
    { version: "11.85.0", items: [{ title: "Send a bug report, feature idea or feedback from the Milestones & Points header", command: "milestoneTracker" }] },
    { version: "11.84.0", items: [{ title: "Tool pages now start empty, run only when you ask and show when results are out of date", command: "advancedToolsHub" }] },
    { version: "11.83.3", items: [{ title: "Hardened webview resource permissions and improved VS Code guideline alignment", command: "advancedToolsHub" }] },
    { version: "11.83.2", items: [{ title: "Click security findings to open the source file and highlight the reported line", command: "securityHub" }] },
    { version: "11.83.1", items: [{ title: "Read-only repository support for github1s and gitlab1s: copy/open generated output and edit debug logs in scratch documents", command: "advancedToolsHub" }] },
    {
        version: "11.83.0",
        items: [
            { title: "DevSnip Pro now supports VS Code Desktop and Web, with 94 browser-compatible tools and automatic platform detection", command: "advancedToolsHub" },
            { title: "The same sidebar, themes, formatters and generators work across both hosts; Desktop keeps the complete toolkit", command: "advancedToolsHub" }
        ]
    },
    { version: "11.82.1", items: [] },
    {
        version: "11.81.1",
        items: [
            { title: "SCA Scanner: vulnerabilities, CISA known-exploited CVEs and deprecated packages, project by project", command: "scaScanner" },
            { title: "Spring Boot-aware fixes: the lowest Boot release or property override that fixes each CVE, previewed before any edit", command: "scaScanWorkspace" }
        ]
    },
    {
        version: "11.80.1",
        items: [
            { title: "OSV Vulnerability Scanner: known CVEs in npm, PyPI, Maven, Go, Cargo, RubyGems, NuGet and more", command: "osvScanner" },
            { title: "Spring Boot, Maven and Gradle projects are scanned with their full dependency tree, transitive libraries included", command: "osvScanWorkspace" }
        ]
    },
    {
        version: "11.79.1",
        items: [
            { title: "Insert Debug Log (Ctrl+Alt+Shift+L) and Clean Debug Logs for JS/TS, Python, Java, Kotlin, C#, Dart and Swift", command: "insertDebugLog" },
            { title: "Run & Debug Configurations: launch.json for Next.js, Spring Boot, ASP.NET Core, FastAPI, Flutter and more", command: "debugConfigGenerator" },
            { title: "Framework snippets: type ds- for Spring Boot, ASP.NET Core, FastAPI, React, Next.js, Flutter and SwiftUI", command: "frameworkSnippets" },
            { title: "Unused Dependencies, plus NuGet and pub in Dependencies & Installation", command: "unusedDependencies" }
        ]
    },
    {
        version: "11.78.2",
        items: [
            { title: "CSV & Excel editing: click a cell to edit its text with a caret, and name new columns as you add them", command: "csvViewer" }
        ]
    },
    {
        version: "11.78.1",
        items: [
            { title: "Excel Viewer: open and edit .xlsx workbooks, keeping every sheet, style and formula", command: "excelViewer" },
            { title: "CSV / TSV Viewer: search, sort, stats, export, and edit and save in place", command: "csvViewer" },
            { title: "XML → JSON Converter: strict validation, namespaces, CDATA, a lossless mode and large files", command: "xmlToJson" }
        ]
    },
    {
        version: "11.77.1",
        items: [
            { title: "Database Client: Oracle, MariaDB, CockroachDB and ClickHouse, plus a form to connect", command: "databaseClient" },
            { title: "Query editor: highlighting, Format, cancel long queries, and errors underlined where they are", command: "databaseClient" }
        ]
    },
    // Analytics-only patches: no items, so updating from 11.76.3 shows no What's New card.
    { version: "11.76.6", items: [] },
    { version: "11.76.5", items: [] },
    { version: "11.76.4", items: [] },
    {
        version: "11.76.3",
        items: [{ title: "A better daily spin: real odds, the prize you actually won, and one click to wear it", command: "milestoneTracker" }]
    },
    {
        version: "11.76.2",
        items: [{ title: "A cleaner Milestones & Points page: your next rank, today's goals and Redeem at a glance", command: "milestoneTracker" }]
    },
    {
        version: "11.76.1",
        items: [
            { title: "Redeem: a daily spin, dev challenge, Bit Sprint and weekly events", command: "milestoneTracker" },
            { title: "Make your rank card yours: avatars, titles, frames, banners and effects", command: "milestoneTracker" }
        ]
    },
    // A cosmetic patch: no items, so updating from 11.75.2 shows no What's New card.
    { version: "11.75.3", items: [] },
    {
        version: "11.75.2",
        items: [{ title: "REST API Client: reliable batch tests, and large or binary responses shown safely", command: "openGUI" }]
    },
    {
        version: "11.75.1",
        items: [
            { title: "Daily quests, streak freezes and a weekly recap", command: "milestoneTracker" },
            { title: "Themes unlock with points; preview any theme for 30 seconds first", command: "chooseTheme" },
            { title: "Your custom snippets now survive extension updates", command: "showSnippets" }
        ]
    },
    {
        version: "11.74.1",
        items: [{ title: "REST API Client: send a sample request in one click", command: "openGUI" }]
    },
    {
        version: "11.73.1",
        items: [
            { title: "Getting started guide and a 7x faster startup", command: "getStarted" },
            { title: "Milestones & Points redesigned, with a Feature Explorer milestone", command: "milestoneTracker" }
        ]
    },
    {
        version: "11.72.1",
        items: [{ title: "Nine appearance themes for every DevSnip Pro panel", command: "chooseTheme" }]
    },
    {
        version: "11.71.1",
        items: [{ title: "Database Client for Postgres, MySQL, SQL Server, SQLite, MongoDB and Redis", command: "databaseClient" }]
    }
];
const STATE_KEY = "devsnip.activation";
/** Commands that are navigation, not a tool, so they do not count as "first tool". */
const NOT_A_TOOL = new Set(["milestoneTracker", "searchTools", "chooseTheme", "getStarted", "whatsNew", "checkForUpdates", "updateActions", "advancedToolsHub", "premiumStatus", "resetFeatureUsage"]);
let context;
let discover;
const changed = new vscode.EventEmitter();
exports.onDidChangeActivation = changed.event;
function localDate(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
function read() {
    const raw = context?.globalState.get(STATE_KEY);
    const reached = {};
    if (raw?.reached && typeof raw.reached === "object") {
        for (const id of exports.ACTIVATION_MILESTONES) {
            const at = raw.reached[id];
            if (typeof at === "number" && Number.isFinite(at))
                reached[id] = at;
        }
    }
    return {
        installedAt: typeof raw?.installedAt === "number" ? raw.installedAt : Date.now(),
        reached,
        activeDays: Array.isArray(raw?.activeDays) ? raw.activeDays.filter(d => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(-90) : [],
        lastVersion: typeof raw?.lastVersion === "string" ? raw.lastVersion : undefined,
        whatsNewSeen: typeof raw?.whatsNewSeen === "string" ? raw.whatsNewSeen : undefined,
        updatedFrom: typeof raw?.updatedFrom === "string" ? raw.updatedFrom : undefined,
        guideDismissed: raw?.guideDismissed === true,
        themeChosen: raw?.themeChosen === true
    };
}
async function write(state) {
    await context?.globalState.update(STATE_KEY, state);
    changed.fire();
}
function compareVersions(a, b) {
    const pa = a.split(".").map(n => parseInt(n, 10) || 0);
    const pb = b.split(".").map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0))
            return (pa[i] ?? 0) - (pb[i] ?? 0);
    }
    return 0;
}
/**
 * Called once on activation. `isNewInstall` comes from the analytics install
 * snapshot, so existing users are never mistaken for new ones.
 */
async function initActivation(ctx, version, options) {
    context = ctx;
    discover = options.recordDiscovery;
    const state = read();
    const today = localDate();
    if (state.activeDays[state.activeDays.length - 1] !== today)
        state.activeDays = [...state.activeDays.filter(d => d !== today), today].slice(-90);
    if (state.lastVersion && state.lastVersion !== version)
        state.updatedFrom = state.lastVersion;
    if (!state.lastVersion && !options.isNewInstall) {
        // Users who had DevSnip Pro before this guide existed already know their way around,
        // but have not seen what changed since their previous version.
        state.guideDismissed = true;
        state.updatedFrom = options.previousVersion && options.previousVersion !== version ? options.previousVersion : "0.0.0";
    }
    state.lastVersion = version;
    await write(state);
    await reach("first_launch");
}
exports.initActivation = initActivation;
/** Records a first. Safe to call often: only the first call per milestone does anything. */
async function reach(milestone) {
    if (!context)
        return;
    const state = read();
    if (state.reached[milestone])
        return;
    state.reached[milestone] = Date.now();
    await write(state);
    const discovery = DISCOVERY[milestone];
    if (discovery && discover)
        await discover(discovery).catch(() => undefined);
}
exports.reach = reach;
/** Maps a command run to the firsts it represents. Commands that only open a panel count as "first tool". */
function noteCommand(commandId) {
    if (!commandId.startsWith(command_registry_1.COMMAND_PREFIX))
        return;
    const bare = commandId.slice(command_registry_1.COMMAND_PREFIX.length);
    if (NOT_A_TOOL.has(bare))
        return;
    void reach("first_tool");
}
exports.noteCommand = noteCommand;
/** Called when a toolkit tool actually produced a result (not just opened). */
function noteToolRun(section, outcome) {
    if (section === "ai" && outcome === "success")
        void reach("first_ai_tool");
}
exports.noteToolRun = noteToolRun;
async function noteThemeChosen() {
    const state = read();
    if (state.themeChosen)
        return;
    state.themeChosen = true;
    await write(state);
}
exports.noteThemeChosen = noteThemeChosen;
function guideSteps() {
    const state = read();
    return GUIDE.filter(step => (0, capabilities_1.isCommandSupported)(step.command)).map(step => ({
        ...step,
        command: command_registry_1.COMMAND_PREFIX + step.command,
        done: step.id === "theme_chosen" ? !!state.themeChosen : !!state.reached[step.id]
    }));
}
exports.guideSteps = guideSteps;
/** The Getting started card is shown until it is dismissed or every step is done. */
function guideVisible() {
    const state = read();
    return !state.guideDismissed && guideSteps().some(step => !step.done);
}
exports.guideVisible = guideVisible;
async function dismissGuide() {
    const state = read();
    state.guideDismissed = true;
    await write(state);
}
exports.dismissGuide = dismissGuide;
/** Highlights from releases newer than the version this user updated from; empty for new installs. */
function whatsNew(currentVersion) {
    const state = read();
    if (!state.updatedFrom || state.whatsNewSeen === currentVersion)
        return null;
    const items = exports.RELEASE_HIGHLIGHTS
        .filter(release => compareVersions(release.version, state.updatedFrom) > 0 && compareVersions(release.version, currentVersion) <= 0)
        .flatMap(release => release.items)
        .slice(0, 4)
        .filter(item => !item.command || (0, capabilities_1.isCommandSupported)(item.command))
        .map(item => ({ ...item, command: item.command ? command_registry_1.COMMAND_PREFIX + item.command : undefined }));
    return items.length ? { version: currentVersion, items } : null;
}
exports.whatsNew = whatsNew;
async function dismissWhatsNew(currentVersion, _opened) {
    const state = read();
    state.whatsNewSeen = currentVersion;
    await write(state);
}
exports.dismissWhatsNew = dismissWhatsNew;
/** Local engagement summary (for diagnostics and tests). */
function activationSummary() {
    const state = read();
    return { activeDays: state.activeDays.length, reached: exports.ACTIVATION_MILESTONES.filter(id => state.reached[id]), returning: state.activeDays.length > 1 };
}
exports.activationSummary = activationSummary;
function disposeActivation() {
    changed.dispose();
}
exports.disposeActivation = disposeActivation;
//# sourceMappingURL=activation.js.map