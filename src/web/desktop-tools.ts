import type { ToolSpec } from "../toolkits/types";
export const DESKTOP_TOOLS: ToolSpec[] = [];

export async function openDesktopTool(_tool: string, _context: import("vscode").ExtensionContext): Promise<boolean> {
  return false;
}
