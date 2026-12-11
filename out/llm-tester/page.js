"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.renderPage = void 0;
const webview_ui_1 = require("../utils/webview-ui");
function renderPage(csp, script, css, providers) {
    const nonce = (0, webview_ui_1.getNonce)();
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${csp} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<title>LLM API Tester</title><style nonce="${nonce}">${webview_ui_1.TOOL_CSS}</style><link rel="stylesheet" href="${css}"></head>
<body>
<header class="tool-header">
  <h1>LLM API Tester</h1>
  <nav aria-label="Dashboard sections"><a href="#catalog">Models</a><a href="#playground">Playground</a><a href="#usage">Usage</a><a href="#history">History</a></nav>
</header>
<main class="tool-body">
  <section class="section" aria-labelledby="connection-heading">
    <div class="section-head"><h2 id="connection-heading">Connection</h2><span id="status" role="status">Loading connection…</span></div>
    <div class="connection-grid">
      <label>Provider<select id="provider"></select></label>
      <label id="endpoint-row" hidden>Base URL<input id="endpoint" class="input" type="url" spellcheck="false" autocomplete="off"></label>
      <label class="azure-only" hidden>Azure API version<input id="apiVersion" class="input" placeholder="2024-10-21" autocomplete="off"></label>
      <label class="azure-only wide" hidden>Azure resource ID for deployment discovery<input id="azureResource" class="input" placeholder="/subscriptions/…/resourceGroups/…/providers/Microsoft.CognitiveServices/accounts/…" autocomplete="off"></label>
      <label class="aws-only" hidden>AWS region<input id="region" class="input" placeholder="AWS_REGION or us-east-1" autocomplete="off"></label>
      <label class="aws-only" hidden>AWS profile<input id="profile" class="input" placeholder="Environment or default profile" autocomplete="off"></label>
    </div>
    <div class="actions">
      <button class="btn" id="key">Set API key</button><button class="btn btn-secondary" id="admin" hidden></button>
      <button class="btn btn-secondary" id="clear">Remove stored credential</button>
      <button class="btn btn-secondary" id="refresh">Refresh</button><button class="btn btn-secondary" id="cancel-refresh" hidden>Cancel refresh</button>
      <label class="inline">Auto-refresh<select id="interval"><option value="0">Off</option><option value="60">1 minute</option>
      <option value="300">5 minutes</option><option value="900">15 minutes</option></select></label>
    </div>
    <p id="connection-note" class="muted"></p><p id="notice" role="status" hidden></p>
  </section>

  <section class="section" id="catalog" aria-labelledby="catalog-heading">
    <div class="section-head"><h2 id="catalog-heading">Model catalog</h2><a id="pricing" hidden>Official pricing</a></div>
    <p id="catalog-source" class="muted"></p>
    <div class="actions catalog-tools">
      <label>Search models<input id="model-search" type="search" class="input" placeholder="Name, ID or capability"></label>
      <label>Sort<select id="model-sort"><option value="provider">Provider order</option><option value="name">Name</option>
        <option value="context">Largest context</option><option value="input">Lowest input price</option><option value="output">Lowest output price</option></select></label>
    </div>
    <div id="models"></div>
    <div class="actions" id="model-pagination" hidden><button class="btn btn-secondary" id="model-prev">Previous</button><span id="model-count"></span><button class="btn btn-secondary" id="model-next">Next</button></div>
  </section>

  <section class="section" id="playground" aria-labelledby="playground-heading">
    <div class="section-head"><h2 id="playground-heading">Playground</h2><span id="run-state" role="status"></span></div>
    <div class="workbench">
      <form id="request-form">
        <label>Model or deployment ID<input id="model" list="model-options" class="input" autocomplete="off" spellcheck="false"><datalist id="model-options"></datalist></label>
        <p class="muted" id="model-details"></p>
        <label>System prompt<textarea id="system" rows="2">You are a concise assistant.</textarea></label>
        <label>User prompt<textarea id="user" rows="4">Reply with the single word: pong</textarea></label>
        <div class="parameter-grid">
          <label>Temperature<input id="temperature" type="number" min="0" max="2" step="any" placeholder="Default"></label>
          <label>Top-p<input id="topP" type="number" min="0" max="1" step="any" placeholder="Default"></label>
          <label>Max output tokens<input id="maxTokens" type="number" min="1" value="256"></label>
          <label>Reasoning effort<select id="reasoning"><option value="">Default</option><option value="minimal">Minimal</option><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
        </div>
        <div class="actions">
          <label class="inline"><input type="checkbox" id="stream"> Stream response</label>
          <label class="inline"><input type="checkbox" id="json"> JSON mode</label>
        </div>
        <details><summary>Conversation, tools and request parameters</summary>
          <label>Previous turns (JSON)<textarea id="turns" rows="4" placeholder='[{"role":"user","content":"Hello"},{"role":"assistant","content":"Hi"}]'></textarea></label>
          <label>Tool definitions (JSON Schema)<textarea id="tools" rows="4" placeholder='[{"name":"lookup","description":"Look up an item","parameters":{"type":"object"}}]'></textarea></label>
          <label>Output JSON Schema<textarea id="schema" rows="4" placeholder='{"type":"object","properties":{}}'></textarea></label>
          <label>Additional request parameters (JSON)<textarea id="parameters" rows="4" placeholder='{"seed":42}'></textarea></label>
          <p class="muted">Parameters merge into the provider body. Previous assistant turns can include toolCalls with an id, name and arguments object. Tool calls appear in the response.</p>
          <button class="btn btn-secondary" type="button" id="headers">Set custom headers</button>
        </details>
        <details><summary>Raw request</summary>
          <div class="parameter-grid">
            <label>Method<select id="rawMethod"><option>POST</option><option>GET</option></select></label>
            <label class="wide">Relative API path<input id="rawPath" class="input" placeholder="/embeddings" spellcheck="false"></label>
          </div>
          <label>Override body (JSON)<textarea id="rawBody" rows="5" placeholder="{}"></textarea></label>
          <p class="muted">A path targets the selected provider’s base URL. Fill in only the body to keep the generated chat route.</p>
        </details>
        <p class="muted" id="cost-preview" aria-live="polite"></p>
        <div class="actions"><button class="btn" id="send" type="submit">Send request</button><button type="button" class="btn btn-secondary" id="cancel" disabled>Cancel</button></div>
      </form>
      <div class="output">
        <div id="request-metrics" class="muted"></div><p id="response-error" role="status" hidden></p>
        <h3>Response</h3><pre id="answer" tabindex="0">Send a request to see the response.</pre>
        <details id="tool-result" hidden><summary>Tool calls</summary><pre id="tool-output"></pre></details>
        <details><summary>Raw response</summary><pre id="raw-response"></pre></details>
        <details><summary>Rate-limit and response headers</summary><pre id="response-headers"></pre></details>
        <details><summary>Request details</summary><pre id="request-preview"></pre></details>
      </div>
    </div>
  </section>

  <section class="section" id="usage" aria-labelledby="usage-heading">
    <h2 id="usage-heading">Usage and limits</h2>
    <div class="workbench usage">
      <div><h3>Provider reports</h3><div id="account"></div><h3>Rate limits</h3><div id="quota"></div></div>
      <div><div class="section-head"><h3>Tracked locally</h3>
        <label class="inline">Window<select id="usage-period"><option value="1">Last 24 hours</option><option value="7">Last 7 days</option>
          <option value="30" selected>Last 30 days</option><option value="0">All retained</option></select></label></div>
        <div id="usage-stats" class="metrics"></div><div id="usage-breakdown"></div>
        <p class="muted">Totals use up to the latest 2,000 requests from this extension. Costs are summed only for requests that report or support them.</p>
      </div>
    </div>
  </section>

  <section class="section" id="history" aria-labelledby="history-heading">
    <div class="section-head"><h2 id="history-heading">Request history</h2>
      <div class="actions"><button class="btn btn-secondary" id="export-json">Export JSON</button><button class="btn btn-secondary" id="export-csv">Export CSV</button></div></div>
    <div class="actions"><label>Provider<select id="history-provider"><option value="">All providers</option></select></label>
      <label>Model<input id="history-model" class="input" type="search"></label>
      <label>Outcome<select id="history-outcome"><option value="">All outcomes</option><option value="success">Success</option>
        <option value="failed">Failed</option><option value="cancelled">Cancelled</option></select></label>
    </div>
    <div id="history-rows"></div><div id="history-pagination" class="actions" hidden>
      <button class="btn btn-secondary" id="history-prev">Previous</button><span id="history-count"></span><button class="btn btn-secondary" id="history-next">Next</button>
    </div>
  </section>
</main>
<script nonce="${nonce}" id="provider-data" type="application/json">${(0, webview_ui_1.embedJson)(providers)}</script>
<script nonce="${nonce}" src="${script}"></script>
</body></html>`;
}
exports.renderPage = renderPage;
//# sourceMappingURL=page.js.map