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
exports.deactivate = exports.activate = void 0;
const vscode = __importStar(require("vscode"));
const path = __importStar(require("path"));
const snippet_utils_1 = require("./utils/snippet-utils");
const hubCommands_1 = require("./commands/hubCommands");
const runner_1 = require("./toolkits/runner");
const command_1 = require("./database/command");
const command_2 = require("./spreadsheet/command");
const command_3 = require("./diff/command");
const command_4 = require("./ecosystem/command");
const service_1 = require("./theme/service");
const milestoneTracker_1 = require("./commands/milestoneTracker");
const command_registry_1 = require("./utils/command-registry");
const analytics_1 = require("./analytics");
const activation_1 = require("./onboarding/activation");
const commands_1 = require("./onboarding/commands");
const toolSearch_1 = require("./commands/toolSearch");
const webview_ui_1 = require("./utils/webview-ui");
const feature_access_1 = require("./premium/feature-access");
const collections_1 = require("./services/collections");
const premium_commands_1 = require("./premium/premium-commands");
const tools_sidebar_1 = require("./sidebar/tools-sidebar");
const updates_1 = require("./updates");
const SNIPPET_COMMANDS = ["createCustomSnippet", "showSnippets", "frameworkSnippets"].map(id => `sayaib.hue-console.${id}`);
const HYGIENE_COMMANDS = ["listAndRemoveConsoleLogs", "removeUnusedImports", "readmeManager"].map(id => `sayaib.hue-console.${id}`);
const DEBUG_LOG_COMMANDS = ["insertDebugLog", "removeDebugLogsInFile"].map(id => `sayaib.hue-console.${id}`);
const SECURITY_COMMANDS = ["securityHub", "endpointSecurityScan", "securityAudit", "cloudSecurityAudit", "dependencyAudit"].map(id => `sayaib.hue-console.${id}`);
const OSV_COMMANDS = ["osvScanner", "osvScanWorkspace", "osvScanFile"].map(id => `sayaib.hue-console.${id}`);
const SCA_COMMANDS = ["scaScanner", "scaScanWorkspace"].map(id => `sayaib.hue-console.${id}`);
function activate(context) {
    (0, webview_ui_1.setToolPanelLogo)(context.extensionUri);
    // Before anything writes state, so an existing user is never treated as a new install.
    const installSnapshot = (0, analytics_1.snapshotInstall)(context);
    const snippetsFolderPath = path.join(context.extensionPath, "custom");
    // The milestone store needs its context before any command can record usage.
    (0, milestoneTracker_1.setMilestoneContext)(context);
    // User snippets live inside the installed extension, which an update replaces;
    // every save is mirrored to global storage and restored from there.
    const snippetBackup = context.globalStorageUri ? path.join(context.globalStorageUri.fsPath, "snippets") : undefined;
    (0, snippet_utils_1.setSnippetBackupFolder)(snippetBackup);
    if (snippetBackup)
        void restoreSnippetsAfterUpdate(snippetsFolderPath, snippetBackup, context.extensionPath);
    // Every theme but System Default unlocks with points; the picker asks the milestone store.
    (0, service_1.setThemeAccess)({
        lock: themeId => (0, milestoneTracker_1.themeLockFor)((0, milestoneTracker_1.getUserStats)(context), themeId),
        unlock: async (themeId) => {
            const lock = (0, milestoneTracker_1.themeLockFor)((0, milestoneTracker_1.getUserStats)(context), themeId);
            return !lock || (await (0, milestoneTracker_1.buyReward)(context, lock.rewardId)) === "ok";
        },
        grant: themeId => (0, milestoneTracker_1.grantKeptTheme)(context, themeId)
    });
    // The appearance theme is read before any webview renders, so none flashes the wrong theme.
    (0, service_1.initThemes)(context);
    // Local first-use and onboarding state. The install snapshot decides whether this is a new user.
    const version = String(context.extension?.packageJSON?.version ?? "0.0.0");
    const install = (0, analytics_1.classifyInstall)(installSnapshot, version);
    void (0, activation_1.initActivation)(context, version, {
        isNewInstall: install.firstRun,
        previousVersion: install.previousVersion,
        recordDiscovery: id => (0, milestoneTracker_1.recordDiscovery)(context, id)
    }).catch(error => console.error("DevSnip Pro: onboarding state could not be loaded.", error));
    // Tool usage points are awarded by registerTrackedCommand, which every
    // DevSnip Pro command is registered through. The recorder is installed before
    // any command is registered, so no invocation is missed and none is counted twice.
    // The Tools sidebar is created below; its recently/most used lists come from here too.
    let toolsSidebar;
    (0, command_registry_1.setUsageRecorder)(command => {
        void (0, milestoneTracker_1.autoRecordToolUsage)(command);
        toolsSidebar?.recordUsage(command);
        (0, activation_1.noteCommand)(command);
    });
    (0, command_registry_1.setCommandObserver)(analytics_1.trackCommand);
    // Premium REST API Client features are unlocked by spending DevSnip Pro
    // points, so the access service is given a ledger over the milestone
    // tracker's balance. There is no licence and no subscription.
    const access = new feature_access_1.FeatureAccessService(context, {
        balance: () => (0, milestoneTracker_1.getPointsBalance)(context),
        spend: (amount, reason) => (0, milestoneTracker_1.redeemPoints)(context, amount, reason),
        refund: (amount, reason) => (0, milestoneTracker_1.refundPoints)(context, amount, reason)
    });
    const collections = new collections_1.CollectionStore(context, access);
    toolsSidebar = new tools_sidebar_1.ToolsSidebarProvider(context);
    (0, milestoneTracker_1.setTreeRefreshCallback)(() => toolsSidebar?.refresh());
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(tools_sidebar_1.TOOLS_VIEW_ID, toolsSidebar));
    // One failing group must not stop the rest of the extension from loading:
    // a thrown error here would leave every other command unregistered.
    const registrations = [
        // Features with a single entry command load on first use, keeping them out of activation.
        ["snippets", () => (0, command_registry_1.registerLazyCommands)(context.subscriptions, SNIPPET_COMMANDS, async () => {
                (await Promise.resolve().then(() => __importStar(require("./commands/createSnippetCommand")))).registerCreateSnippetCommand(context);
                (await Promise.resolve().then(() => __importStar(require("./commands/showSnippetsCommand")))).registerShowSnippetsCommand(context, snippetsFolderPath);
                (await Promise.resolve().then(() => __importStar(require("./commands/frameworkSnippets")))).registerFrameworkSnippetsCommand(context);
            })],
        ["workspace hygiene", () => (0, command_registry_1.registerLazyCommands)(context.subscriptions, HYGIENE_COMMANDS, async () => {
                (await Promise.resolve().then(() => __importStar(require("./commands/listAndRemoveConsoleLogsCommand")))).registerListAndRemoveConsoleLogsCommand(context);
                (await Promise.resolve().then(() => __importStar(require("./commands/removeUnusedImportsCommand")))).registerRemoveUnusedImportsCommand(context);
                (await Promise.resolve().then(() => __importStar(require("./commands/readmeManager")))).registerReadmeManagerCommand(context);
            })],
        ["debug logs", () => (0, command_registry_1.registerLazyCommands)(context.subscriptions, DEBUG_LOG_COMMANDS, async () => {
                (await Promise.resolve().then(() => __importStar(require("./debug/commands")))).registerDebugLogCommands(context);
            })],
        ["REST API client", () => (0, command_registry_1.registerLazyCommands)(context.subscriptions, ["sayaib.hue-console.openGUI"], async () => {
                (await Promise.resolve().then(() => __importStar(require("./commands/api-test")))).apiTest(context, { access, collections });
            })],
        ["premium commands", () => (0, premium_commands_1.registerPremiumCommands)(context, access)],
        ["dependencies & installation", () => (0, command_registry_1.registerLazyCommands)(context.subscriptions, ["sayaib.hue-console.dependencyManager"], async () => {
                (await Promise.resolve().then(() => __importStar(require("./commands/dependencyManager")))).registerDependencyManagerCommand(context);
            })],
        ["tool hubs", () => (0, hubCommands_1.registerHubCommands)(context)],
        ["shared workspace", () => context.subscriptions.push((0, command_registry_1.registerTrackedCommand)(command_registry_1.COMMAND_PREFIX + "sharedWorkspace", async () => (await Promise.resolve().then(() => __importStar(require("./shared/panel")))).openShared(context)))],
        ["toolkit tools", () => (0, runner_1.registerToolkitCommands)(context)],
        ["security tools", () => (0, command_registry_1.registerLazyCommands)(context.subscriptions, SECURITY_COMMANDS, async () => {
                (await Promise.resolve().then(() => __importStar(require("./commands/securityTools")))).registerSecurityToolsCommands(context);
            })],
        ["OSV vulnerability scanner", () => (0, command_registry_1.registerLazyCommands)(context.subscriptions, OSV_COMMANDS, async () => {
                (await Promise.resolve().then(() => __importStar(require("./osv/command")))).registerOsvScannerCommands(context);
            })],
        ["SCA scanner", () => (0, command_registry_1.registerLazyCommands)(context.subscriptions, SCA_COMMANDS, async () => {
                (await Promise.resolve().then(() => __importStar(require("./sca/command")))).registerScaScannerCommands(context);
            })],
        ["database client", () => (0, command_1.registerDatabaseClientCommand)(context)],
        ["CSV & Excel viewer", () => (0, command_2.registerSpreadsheetViewer)(context)],
        ["Code Diff Checker", () => (0, command_3.registerCodeDiffCommand)(context)],
        ["DevSnip Pro ecosystem", () => (0, command_4.registerEcosystemCommand)(context)],
        ["appearance themes", () => (0, service_1.registerThemeCommand)(context)],
        ["onboarding", () => (0, commands_1.registerOnboardingCommands)(context)],
        ["milestone tracker", () => (0, milestoneTracker_1.registerMilestoneTrackerCommand)(context)],
        ["tool search", () => (0, toolSearch_1.registerUniversalToolSearch)(context)],
        ["update notifications", () => (0, updates_1.registerUpdateNotifications)(context)],
    ];
    for (const [name, register] of registrations) {
        try {
            register();
        }
        catch (error) {
            console.error(`DevSnip Pro: failed to register ${name}.`, error);
            vscode.window.showErrorMessage(`DevSnip Pro could not load its ${name} commands: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    // Last, so nothing waits on it.
    (0, analytics_1.initAnalytics)(context, installSnapshot);
}
exports.activate = activate;
/** Puts back snippets an update removed, and tells the user when it did. Never throws. */
async function restoreSnippetsAfterUpdate(liveFolder, backup, extensionPath) {
    try {
        const restored = await (0, snippet_utils_1.syncSnippetBackups)(liveFolder, backup, extensionPath);
        if (!restored)
            return;
        const choice = await vscode.window.showInformationMessage(`DevSnip Pro restored ${restored} custom snippet${restored === 1 ? "" : "s"} after the update. Reload the window if they do not appear in suggestions yet.`, "Reload Window");
        if (choice === "Reload Window")
            await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }
    catch (error) {
        console.error("DevSnip Pro: could not restore snippets.", error);
    }
}
async function deactivate() {
    // Panels opened through the shared registry are not in context.subscriptions.
    (0, webview_ui_1.disposeAllToolPanels)();
    // Saves undelivered events and makes one bounded (1s) attempt to send them.
    await (0, analytics_1.shutdownAnalytics)();
}
exports.deactivate = deactivate;
//# sourceMappingURL=extention.js.map