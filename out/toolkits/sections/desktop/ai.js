"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DESKTOP_AI_TOOLS = void 0;
/** Navigation entry for the dedicated LLM API Tester webview. */
exports.DESKTOP_AI_TOOLS = [{
        id: "ai.llm-tester",
        command: "llmApiTester",
        title: "LLM API Tester",
        summary: "Discover models, test API requests and monitor provider and local usage.",
        keywords: ["test api", "chat completion", "latency", "api key", "model catalog", "usage"],
        icon: "api",
        network: true,
        fields: [],
        run() { throw new Error("Open the LLM API Tester dashboard to send a request."); }
    }];
//# sourceMappingURL=ai.js.map