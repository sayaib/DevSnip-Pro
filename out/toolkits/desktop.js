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
exports.openDesktopTool = exports.DESKTOP_TOOLS = void 0;
/** Node-only definitions are excluded entirely from the web build. */
const dev_1 = require("./sections/desktop/dev");
const mobile_1 = require("./sections/desktop/mobile");
const ai_1 = require("./sections/desktop/ai");
exports.DESKTOP_TOOLS = [...dev_1.DESKTOP_DEV_TOOLS, ...mobile_1.DESKTOP_MOBILE_TOOLS, ...ai_1.DESKTOP_AI_TOOLS];
async function openDesktopTool(tool, context) {
    if (tool !== "ai.llm-tester")
        return false;
    await (await Promise.resolve().then(() => __importStar(require("../llm-tester/panel")))).openLlmTester(context);
    return true;
}
exports.openDesktopTool = openDesktopTool;
//# sourceMappingURL=desktop.js.map