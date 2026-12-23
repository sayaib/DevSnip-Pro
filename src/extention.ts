import * as vscode from "vscode";
import * as path from "path";
import { setSnippetBackupFolder, syncSnippetBackups } from "./utils/snippet-utils";
import { registerHubCommands } from "./commands/hubCommands";
import { registerToolkitCommands } from "./toolkits/runner";
import { registerDatabaseClientCommand } from "./database/command";
import { registerSpreadsheetViewer } from "./spreadsheet/command";
import { registerCodeDiffCommand } from "./diff/command";
import { registerEcosystemCommand } from "./ecosystem/command";
import { initThemes, registerThemeCommand, setThemeAccess } from "./theme/service";
import { registerMilestoneTrackerCommand, setTreeRefreshCallback, setMilestoneContext, autoRecordToolUsage, redeemPoints, refundPoints, getPointsBalance, recordDiscovery, Discovery, getUserStats, themeLockFor, buyReward, grantKeptTheme } from "./commands/milestoneTracker";
import { COMMAND_PREFIX, registerTrackedCommand, registerLazyCommands, setCommandObserver, setUsageRecorder } from "./utils/command-registry";
import { classifyInstall, initAnalytics, shutdownAnalytics, snapshotInstall, trackCommand } from "./analytics";
import { initActivation, noteCommand } from "./onboarding/activation";
import { registerOnboardingCommands } from "./onboarding/commands";
import { registerUniversalToolSearch } from "./commands/toolSearch";
import { disposeAllToolPanels, setToolPanelLogo } from "./utils/webview-ui";
import { FeatureAccessService } from "./premium/feature-access";
import { CollectionStore } from "./services/collections";
import { registerPremiumCommands } from "./premium/premium-commands";
import { ToolsSidebarProvider, TOOLS_VIEW_ID } from "./sidebar/tools-sidebar";
import { registerUpdateNotifications } from "./updates";

const SNIPPET_COMMANDS = ["createCustomSnippet", "showSnippets", "frameworkSnippets"].map(id => `sayaib.hue-console.${id}`);
const HYGIENE_COMMANDS = ["listAndRemoveConsoleLogs", "removeUnusedImports", "readmeManager"].map(id => `sayaib.hue-console.${id}`);
const DEBUG_LOG_COMMANDS = ["insertDebugLog", "removeDebugLogsInFile"].map(id => `sayaib.hue-console.${id}`);
const SECURITY_COMMANDS = ["securityHub", "endpointSecurityScan", "securityAudit", "cloudSecurityAudit", "dependencyAudit"].map(id => `sayaib.hue-console.${id}`);
const OSV_COMMANDS = ["osvScanner", "osvScanWorkspace", "osvScanFile"].map(id => `sayaib.hue-console.${id}`);
const SCA_COMMANDS = ["scaScanner", "scaScanWorkspace"].map(id => `sayaib.hue-console.${id}`);

export function activate(context: vscode.ExtensionContext) {
  setToolPanelLogo(context.extensionUri);
  // Before anything writes state, so an existing user is never treated as a new install.
  const installSnapshot = snapshotInstall(context);
  const snippetsFolderPath = path.join(context.extensionPath, "custom");

  // The milestone store needs its context before any command can record usage.
  setMilestoneContext(context);
  // User snippets live inside the installed extension, which an update replaces;
  // every save is mirrored to global storage and restored from there.
  const snippetBackup = context.globalStorageUri ? path.join(context.globalStorageUri.fsPath, "snippets") : undefined;
  setSnippetBackupFolder(snippetBackup);
  if (snippetBackup) void restoreSnippetsAfterUpdate(snippetsFolderPath, snippetBackup, context.extensionPath);
  // Every theme but System Default unlocks with points; the picker asks the milestone store.
  setThemeAccess({
    lock: themeId => themeLockFor(getUserStats(context), themeId),
    unlock: async themeId => {
      const lock = themeLockFor(getUserStats(context), themeId);
      return !lock || (await buyReward(context, lock.rewardId)) === "ok";
    },
    grant: themeId => grantKeptTheme(context, themeId)
  });
  // The appearance theme is read before any webview renders, so none flashes the wrong theme.
  initThemes(context);
  // Local first-use and onboarding state. The install snapshot decides whether this is a new user.
  const version = String(context.extension?.packageJSON?.version ?? "0.0.0");
  const install = classifyInstall(installSnapshot, version);
  void initActivation(context, version, {
    isNewInstall: install.firstRun,
    previousVersion: install.previousVersion,
    recordDiscovery: id => recordDiscovery(context, id as Discovery)
  }).catch(error => console.error("DevSnip Pro: onboarding state could not be loaded.", error));

  // Tool usage points are awarded by registerTrackedCommand, which every
  // DevSnip Pro command is registered through. The recorder is installed before
  // any command is registered, so no invocation is missed and none is counted twice.
  // The Tools sidebar is created below; its recently/most used lists come from here too.
  let toolsSidebar: ToolsSidebarProvider | undefined;
  setUsageRecorder(command => {
    void autoRecordToolUsage(command);
    toolsSidebar?.recordUsage(command);
    noteCommand(command);
  });
  setCommandObserver(trackCommand);

  // Premium REST API Client features are unlocked by spending DevSnip Pro
  // points, so the access service is given a ledger over the milestone
  // tracker's balance. There is no licence and no subscription.
  const access = new FeatureAccessService(context, {
    balance: () => getPointsBalance(context),
    spend: (amount, reason) => redeemPoints(context, amount, reason),
    refund: (amount, reason) => refundPoints(context, amount, reason)
  });

  const collections = new CollectionStore(context, access);

  toolsSidebar = new ToolsSidebarProvider(context);
  setTreeRefreshCallback(() => toolsSidebar?.refresh());
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(TOOLS_VIEW_ID, toolsSidebar));

  // One failing group must not stop the rest of the extension from loading:
  // a thrown error here would leave every other command unregistered.
  const registrations: Array<[string, () => void]> = [
    // Features with a single entry command load on first use, keeping them out of activation.
    ["snippets", () => registerLazyCommands(context.subscriptions, SNIPPET_COMMANDS, async () => {
      (await import("./commands/createSnippetCommand")).registerCreateSnippetCommand(context);
      (await import("./commands/showSnippetsCommand")).registerShowSnippetsCommand(context, snippetsFolderPath);
      (await import("./commands/frameworkSnippets")).registerFrameworkSnippetsCommand(context);
    })],
    ["workspace hygiene", () => registerLazyCommands(context.subscriptions, HYGIENE_COMMANDS, async () => {
      (await import("./commands/listAndRemoveConsoleLogsCommand")).registerListAndRemoveConsoleLogsCommand(context);
      (await import("./commands/removeUnusedImportsCommand")).registerRemoveUnusedImportsCommand(context);
      (await import("./commands/readmeManager")).registerReadmeManagerCommand(context);
    })],
    ["debug logs", () => registerLazyCommands(context.subscriptions, DEBUG_LOG_COMMANDS, async () => {
      (await import("./debug/commands")).registerDebugLogCommands(context);
    })],
    ["REST API client", () => registerLazyCommands(context.subscriptions, ["sayaib.hue-console.openGUI"], async () => {
      (await import("./commands/api-test")).apiTest(context, { access, collections });
    })],
    ["premium commands", () => registerPremiumCommands(context, access)],
    ["dependencies & installation", () => registerLazyCommands(context.subscriptions, ["sayaib.hue-console.dependencyManager"], async () => {
      (await import("./commands/dependencyManager")).registerDependencyManagerCommand(context);
    })],
    ["tool hubs", () => registerHubCommands(context)],
    ["shared workspace", () => context.subscriptions.push(registerTrackedCommand(COMMAND_PREFIX + "sharedWorkspace", async () => (await import("./shared/panel")).openShared(context)))],
    ["toolkit tools", () => registerToolkitCommands(context)],
    ["security tools", () => registerLazyCommands(context.subscriptions, SECURITY_COMMANDS, async () => {
      (await import("./commands/securityTools")).registerSecurityToolsCommands(context);
    })],
    ["OSV vulnerability scanner", () => registerLazyCommands(context.subscriptions, OSV_COMMANDS, async () => {
      (await import("./osv/command")).registerOsvScannerCommands(context);
    })],
    ["SCA scanner", () => registerLazyCommands(context.subscriptions, SCA_COMMANDS, async () => {
      (await import("./sca/command")).registerScaScannerCommands(context);
    })],
    ["database client", () => registerDatabaseClientCommand(context)],
    ["CSV & Excel viewer", () => registerSpreadsheetViewer(context)],
    ["Code Diff Checker", () => registerCodeDiffCommand(context)],
    ["DevSnip Pro ecosystem", () => registerEcosystemCommand(context)],
    ["appearance themes", () => registerThemeCommand(context)],
    ["onboarding", () => registerOnboardingCommands(context)],
    ["milestone tracker", () => registerMilestoneTrackerCommand(context)],
    ["tool search", () => registerUniversalToolSearch(context)],
    ["update notifications", () => registerUpdateNotifications(context)],
  ];

  for (const [name, register] of registrations) {
    try {
      register();
    } catch (error) {
      console.error(`DevSnip Pro: failed to register ${name}.`, error);
      vscode.window.showErrorMessage(
        `DevSnip Pro could not load its ${name} commands: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  // Last, so nothing waits on it.
  initAnalytics(context, installSnapshot);
}

/** Puts back snippets an update removed, and tells the user when it did. Never throws. */
async function restoreSnippetsAfterUpdate(liveFolder: string, backup: string, extensionPath: string): Promise<void> {
  try {
    const restored = await syncSnippetBackups(liveFolder, backup, extensionPath);
    if (!restored) return;
    const choice = await vscode.window.showInformationMessage(
      `DevSnip Pro restored ${restored} custom snippet${restored === 1 ? "" : "s"} after the update. Reload the window if they do not appear in suggestions yet.`,
      "Reload Window"
    );
    if (choice === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow");
  } catch (error) {
    console.error("DevSnip Pro: could not restore snippets.", error);
  }
}

export async function deactivate(): Promise<void> {
  // Panels opened through the shared registry are not in context.subscriptions.
  disposeAllToolPanels();
  // Saves undelivered events and makes one bounded (1s) attempt to send them.
  await shutdownAnalytics();
}
