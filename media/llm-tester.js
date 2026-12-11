(() => {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const providers = JSON.parse($("provider-data").textContent);
  const name = id => providers.find(provider => provider.id === id)?.name ?? id;
  const post = (type, fields = {}) => vscode.postMessage({ type, ...fields });
  const empty = "Unavailable";
  const numeral = value => value === undefined || value === null ? "—" : new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 }).format(value);
  const money = value => value ? value.currency + " " + new Intl.NumberFormat(undefined, { maximumSignificantDigits: 7 }).format(value.amount) : "—";
  const when = value => value ? new Date(value).toLocaleString() : "";
  const stringify = value => value === undefined ? "" : JSON.stringify(value, null, 2);
  const provider = () => providers.find(entry => entry.id === $("provider").value);
  const requestFields = ["model", "system", "user", "turns", "temperature", "topP", "maxTokens", "reasoning", "tools", "schema", "parameters", "rawMethod", "rawPath", "rawBody"];
  const configFields = ["endpoint", "apiVersion", "region", "profile", "azureResource"];
  const tokens = ["input", "output", "cached", "reasoning"];
  const pageSize = { model: 10, history: 20 };
  let catalog;
  let modelPage = 0;
  let historyPage = 0;
  let history = [];
  let quota;
  let configureTimer;
  let selectedDetails;
  let running = false;
  let lastConfig;

  function node(tag, value, className) {
    const element = document.createElement(tag);
    if (value !== undefined) element.textContent = value;
    if (className) element.className = className;
    return element;
  }

  function table(target, headings, records, label, placeholder) {
    target.replaceChildren();
    if (!records.length) {
      target.append(node("p", placeholder, "muted"));
      return;
    }
    const container = node("div", undefined, "table-scroll");
    container.tabIndex = 0;
    container.setAttribute("aria-label", label);
    const grid = node("table");
    const head = grid.createTHead().insertRow();
    for (const heading of headings) {
      const cell = node("th", heading);
      cell.scope = "col";
      head.append(cell);
    }
    const body = grid.createTBody();
    for (const record of records) {
      const row = body.insertRow();
      for (const value of record) {
        const cell = row.insertCell();
        if (value instanceof Node) cell.append(value);
        else cell.textContent = value ?? "—";
      }
    }
    container.append(grid);
    target.append(container);
  }

  function source(info) {
    if (!info) return "";
    const parts = [info.status, info.source, when(info.refreshedAt), info.detail].filter(Boolean);
    return parts.join(" · ");
  }

  function setStatus(text, state) {
    $("status").textContent = text;
    $("status").dataset.state = state ?? "";
    $("cancel-refresh").hidden = text !== "Checking connection…";
  }

  function notice(text, error = false) {
    $("notice").hidden = !text;
    $("notice").textContent = text ?? "";
    $("notice").dataset.error = String(error);
  }

  function configure() {
    clearTimeout(configureTimer);
    const selected = provider();
    const connection = { provider: selected.id };
    for (const field of configFields) if (!$(field).closest("label").hidden && $(field).value.trim()) connection[field] = $(field).value.trim();
    const signature = JSON.stringify(connection);
    if (lastConfig === signature) return;
    lastConfig = signature;
    selectedDetails = undefined;
    catalog = undefined;
    quota = undefined;
    modelPage = 0;
    $("model").value = "";
    resetResponse();
    $("run-state").textContent = "";
    renderCatalog();
    renderAccount();
    renderQuota();
    renderModelDetails();
    setStatus("Checking connection…");
    post("connection", { connection });
  }

  function providerUI() {
    const selected = provider();
    $("endpoint-row").hidden = !["endpoint", "azure"].includes(selected.configure);
    $("endpoint").placeholder = selected.base || "https://your-resource.openai.azure.com";
    document.querySelectorAll(".azure-only").forEach(element => { element.hidden = selected.configure !== "azure"; });
    document.querySelectorAll(".aws-only").forEach(element => { element.hidden = selected.configure !== "aws"; });
    $("admin").hidden = !selected.admin;
    $("admin").textContent = selected.admin ? "Set " + selected.admin : "";
    $("connection-note").textContent = selected.configure === "aws"
      ? "Use a Bedrock API key or AWS credentials from the extension host’s environment or profile."
      : selected.configure === "azure"
        ? "For deployment discovery, enter the Azure resource ID and an Azure Resource Manager access token with deployment read access."
        : "API keys are entered in VS Code and stored in SecretStorage. Environment keys are used when available.";
    $("pricing").hidden = !selected.pricing;
    if (selected.pricing) $("pricing").href = selected.pricing;
    else $("pricing").removeAttribute("href");
  }

  function priceCell(model, field) {
    const value = model.pricing?.value?.[field];
    return value === undefined ? "—" : money({ currency: "USD", amount: value * 1_000_000 });
  }

  function renderCatalog() {
    $("catalog-source").textContent = source(catalog);
    const search = $("model-search").value.toLowerCase().trim();
    const all = catalog?.value ?? [];
    const models = all.filter(model => [model.name, model.id, ...model.capabilities].join(" ").toLowerCase().includes(search));
    const sort = $("model-sort").value;
    if (sort === "name") models.sort((a, b) => a.name.localeCompare(b.name));
    if (sort === "context") models.sort((a, b) => (b.context ?? -1) - (a.context ?? -1));
    if (sort === "input" || sort === "output") models.sort((a, b) => (a.pricing?.value?.[sort] ?? Infinity) - (b.pricing?.value?.[sort] ?? Infinity));
    renderPage("model", models.length, modelPage);
    const slice = models.slice(modelPage * pageSize.model, (modelPage + 1) * pageSize.model);
    const body = slice.map(model => {
      const title = node("div");
      const button = node("button", model.name, "model-link");
      button.type = "button";
      button.addEventListener("click", () => {
        $("model").value = model.id;
        selectModel();
        $("model").focus();
      });
      title.append(button);
      if (model.name !== model.id) title.append(node("span", model.id, "model-id"));
      return [title, model.version, numeral(model.context), numeral(model.inputLimit), numeral(model.outputLimit),
        model.capabilities.join(", ") || "—", priceCell(model, "input"), priceCell(model, "output"), priceCell(model, "cached"),
        [model.availability, model.deprecation].filter(Boolean).join(" · ") || "—"];
    });
    table($("models"), ["Model", "Version", "Context", "Max input", "Max output", "Capabilities", "Input / M", "Output / M", "Cache read / M", "Provider status"],
      body, "Model comparison", all.length ? "No models match the search." : catalog ? "No model entries are available." : "Connect a provider to discover models.");
    $("model-options").replaceChildren(...(models.length ? models : all).slice(0, 1500).map(model => {
      const option = node("option");
      option.value = model.id;
      option.label = model.name;
      return option;
    }));
  }

  function renderPage(prefix, count, page) {
    const size = pageSize[prefix];
    $(prefix + "-pagination").hidden = count <= size;
    $(prefix + "-prev").disabled = page === 0;
    $(prefix + "-next").disabled = (page + 1) * size >= count;
    $(prefix + "-count").textContent = (page * size + 1) + "–" + Math.min(count, (page + 1) * size) + " of " + count;
  }

  function currentModel() {
    const id = $("model").value.trim();
    if (selectedDetails?.model.id === id) return selectedDetails.model;
    return catalog?.value?.find(model => model.id === id);
  }

  function renderModelDetails() {
    const model = currentModel();
    if (!model) $("model-details").textContent = "";
    else {
      const pricing = model.pricing ?? {};
      const prices = Object.entries(pricing.value ?? {}).filter(([field, value]) => field !== "currency" && typeof value === "number")
        .map(([field, value]) => field + " " + money({ currency: "USD", amount: value * (["image", "audio"].includes(field) ? 1 : 1_000_000) }) +
          (["image", "audio"].includes(field) ? " per provider unit" : " / M tokens"));
      const origin = selectedDetails?.model === model ? source({ ...selectedDetails, status: "live" }) : "";
      $("model-details").textContent = [
        model.version && "Version " + model.version,
        model.context !== undefined && numeral(model.context) + " context tokens",
        model.outputLimit !== undefined && numeral(model.outputLimit) + " max output tokens",
        model.capabilities.join(", "),
        model.freeTier === undefined ? "" : model.freeTier ? "Free tier listed" : "No free tier listed",
        ...prices,
        ...tierPrices(pricing.value?.longContext, pricing.value?.longContext?.threshold ? "Long context ≥ " + numeral(pricing.value.longContext.threshold) + " input tokens" : "Long-context rates"),
        ...tierPrices(pricing.value?.offPeak, "Off-peak rates"),
        origin, source(pricing)
      ].filter(Boolean).join(" · ");
    }
    estimate();
  }

  function tierPrices(rates, label) {
    if (!rates) return [];
    const fields = ["input", "output", "cached"];
    return fields.flatMap(field => rates[field] === undefined ? [] :
      [label + " · " + field + " " + money({ currency: "USD", amount: rates[field] * 1_000_000 }) + " / M tokens"]);
  }

  function selectModel() {
    selectedDetails = undefined;
    renderModelDetails();
    if (provider().id === "ollama") post("model", { id: $("model").value });
  }

  function estimate() {
    const price = currentModel()?.pricing?.value;
    const raw = ["rawBody", "rawPath", "parameters", "tools", "schema"].some(id => $(id).value.trim());
    const cap = Number($("maxTokens").value);
    let size = $("system").value.length + $("user").value.length;
    try {
      if ($("turns").value.trim()) for (const turn of JSON.parse($("turns").value)) size += turn.content.length;
    } catch { size = 0; }
    const inputTokens = Math.ceil(size / 4);
    const rates = price?.longContext && inputTokens >= price.longContext.threshold ? price.longContext : price;
    const unknownThreshold = price?.longContext && price.longContext.threshold === undefined;
    const available = !unknownThreshold && !raw && size && cap > 0 && rates?.input !== undefined && rates.output !== undefined;
    $("cost-preview").textContent = available
      ? "Estimated " + money({ currency: "USD", amount: inputTokens * rates.input + cap * rates.output }) +
        " · ~4 characters per input token, full output cap, " + (price.basis?.toLowerCase() || "standard uncached rates") + "."
      : "Pre-request cost estimate unavailable for these inputs.";
  }

  function metric(label, value) {
    const item = node("div", undefined, "metric");
    item.append(node("strong", value), node("span", label));
    return item;
  }

  function sum(rows, field) {
    const values = rows.map(row => row[field]).filter(value => typeof value === "number");
    return values.length ? values.reduce((a, b) => a + b, 0) : undefined;
  }

  function sumMoney(rows, field) {
    const totals = new Map();
    for (const row of rows) {
      const value = row[field];
      if (value) totals.set(value.currency, (totals.get(value.currency) ?? 0) + value.amount);
    }
    return [...totals].map(([currency, amount]) => money({ currency, amount })).join(", ") || "—";
  }

  function renderAccount(reports = []) {
    $("account").replaceChildren();
    if (!reports.length) $("account").append(node("p", "Connect a provider to check available reports.", "muted"));
    for (const info of reports) {
      const item = node("div", undefined, "report");
      const report = info.value;
      if (report) {
        item.append(node("strong", report.scope));
        const lines = [
          report.tier && "Tier " + report.tier,
          report.freeTier === undefined ? "" : (report.freeTier ? "Free key tier" : "Key tier marked non-free"),
          report.paidTier === undefined ? "" : "Paid tier " + (report.paidTier ? "eligible" : "ineligible"),
          report.balances?.length && "Balance " + report.balances.map(money).join(", "),
          report.spend?.length && "Provider-reported spend " + report.spend.map(money).join(", "),
          report.creditLimit && "Credit limit " + money(report.creditLimit),
          report.remainingCredits && "Remaining credits " + money(report.remainingCredits)
        ].filter(Boolean);
        if (lines.length) item.append(node("p", lines.join(" · ")));
        if (report.usage) {
          const periods = [1, 7, 30].map(days => {
            const start = new Date();
            start.setUTCHours(0, 0, 0, 0);
            start.setUTCDate(start.getUTCDate() - days + 1);
            const recent = report.usage.filter(row => Date.parse(row.start) >= start.getTime());
            return [days, numeral(sum(recent, "requests")), ...tokens.map(field => numeral(sum(recent, field)))];
          });
          const buckets = node("div");
          table(buckets, ["UTC days", "Requests", "Input", "Output", "Cached", "Reasoning"], periods, "Reported usage", "");
          item.append(buckets);
          const byModel = new Map();
          for (const row of report.usage) {
            if (!row.model) continue;
            if (!byModel.has(row.model)) byModel.set(row.model, []);
            byModel.get(row.model).push(row);
          }
          if (byModel.size) {
            const details = node("details");
            details.append(node("summary", "Provider-reported usage by model"));
            const metrics = node("div");
            table(metrics, ["Model", "Requests", "Input", "Output", "Cached", "Reasoning"], [...byModel].map(([model, rows]) =>
              [model, numeral(sum(rows, "requests")), ...tokens.map(field => numeral(sum(rows, field)))]), "Provider usage by model", "");
            details.append(metrics);
            item.append(details);
          }
        }
      }
      item.append(node("p", source(info), "muted"));
      $("account").append(item);
    }
  }

  function renderQuota() {
    const box = $("quota");
    box.replaceChildren(node("p", source(quota) || "Rate limits appear when reported by the provider.", "muted"));
    if (!quota?.value?.length) return;
    const grid = node("div");
    table(grid, ["Allowance", "Limit", "Remaining", "Reset"], quota.value.map(row =>
      [row.resource + (row.interval ? " / " + row.interval : ""), numeral(row.limit), numeral(row.remaining), row.reset]), "Provider rate limits", empty);
    box.append(grid);
  }

  function renderUsage() {
    const days = Number($("usage-period").value);
    const recent = history.filter(row => !days || Date.parse(row.at) >= Date.now() - days * 86_400_000);
    const success = recent.filter(row => row.outcome === "success").length;
    const failed = recent.filter(row => row.outcome === "failed").length;
    const knownSpeed = recent.filter(row => row.tokensPerSecond !== undefined);
    const stats = [
      ["Requests", numeral(recent.length)], ["Successful", numeral(success)], ["Failed", numeral(failed)],
      ["Cancelled", numeral(recent.length - success - failed)],
      ...tokens.map(field => [field[0].toUpperCase() + field.slice(1) + " tokens", numeral(sum(recent.map(row => row.usage), field))]),
      ["Estimated spend", sumMoney(recent, "estimate")], ["Provider-reported spend", sumMoney(recent, "billed")],
      ["Mean latency", recent.length ? numeral(sum(recent, "latencyMs") / recent.length) + " ms" : "—"],
      ["Mean output rate", knownSpeed.length ? numeral(sum(knownSpeed, "tokensPerSecond") / knownSpeed.length) + " tok/s" : "—"]
    ];
    $("usage-stats").replaceChildren(...stats.map(([label, value]) => metric(label, value)));
    const groups = new Map();
    for (const row of recent) {
      const key = JSON.stringify([row.provider, row.model]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const combined = [...groups.values()].map(rows => [
      name(rows[0].provider), rows[0].model, numeral(rows.length), numeral(sum(rows.map(row => row.usage), "input")),
      numeral(sum(rows.map(row => row.usage), "output")), sumMoney(rows, "estimate"), sumMoney(rows, "billed")
    ]);
    table($("usage-breakdown"), ["Provider", "Model", "Requests", "Input", "Output", "Estimated", "Reported"], combined, "Local usage by provider and model", "No requests in this window.");
  }

  function historyQuery() {
    return { provider: $("history-provider").value, model: $("history-model").value.trim().toLowerCase(), outcome: $("history-outcome").value };
  }

  function renderHistory() {
    const query = historyQuery();
    const filtered = history.filter(row => (!query.provider || row.provider === query.provider) &&
      (!query.model || row.model.toLowerCase().includes(query.model)) && (!query.outcome || row.outcome === query.outcome));
    historyPage = Math.min(historyPage, Math.max(0, Math.ceil(filtered.length / pageSize.history) - 1));
    renderPage("history", filtered.length, historyPage);
    const body = filtered.slice(historyPage * pageSize.history, (historyPage + 1) * pageSize.history).map(row => [
      when(row.at), name(row.provider), row.model, row.outcome + (row.status ? " · " + row.status : ""),
      numeral(row.latencyMs) + " ms", numeral(row.usage.input), numeral(row.usage.output), money(row.estimate), money(row.billed)
    ]);
    table($("history-rows"), ["Time", "Provider", "Model", "Outcome", "Latency", "Input", "Output", "Estimated", "Reported"],
      body, "Local request history", history.length ? "No requests match these filters." : "Request history is empty.");
    for (const id of ["export-csv", "export-json"]) $(id).disabled = !filtered.length;
  }

  function resetResponse() {
    $("response-error").hidden = true;
    $("tool-result").hidden = true;
    for (const id of ["request-metrics", "answer", "tool-output", "raw-response", "response-headers", "request-preview"]) $(id).textContent = "";
  }

  function showResult(result) {
    $("run-state").textContent = result.outcome[0].toUpperCase() + result.outcome.slice(1);
    $("request-metrics").textContent = [
      result.status && "HTTP " + result.status, numeral(result.latencyMs) + " ms",
      result.tokensPerSecond !== undefined && numeral(result.tokensPerSecond) + " output tok/s",
      ...tokens.map(field => field + " " + numeral(result.usage[field])),
      "Estimated " + money(result.estimate) + (result.estimate?.basis ? " (" + result.estimate.basis.toLowerCase() + ")" : ""), "Provider-reported " + money(result.billed)
    ].filter(Boolean).join(" · ");
    $("answer").textContent = result.text || (result.outcome === "success" ? "No text in the response." : "");
    $("response-error").hidden = !result.error;
    $("response-error").textContent = result.error ?? "";
    $("raw-response").textContent = result.raw ?? "";
    $("response-headers").textContent = stringify(result.headers);
    $("tool-result").hidden = !result.tools || !result.tools.length;
    $("tool-output").textContent = stringify(result.tools);
    if (result.quota) { quota = result.quota; renderQuota(); }
  }

  function setRunning(busy) {
    running = busy;
    $("send").disabled = busy;
    $("cancel").disabled = !busy;
  }

  for (const entry of providers) {
    for (const id of ["provider", "history-provider"]) {
      const option = node("option", entry.name);
      option.value = entry.id;
      $(id).append(option);
    }
  }
  providerUI();
  lastConfig = JSON.stringify({ provider: provider().id });
  $("provider").addEventListener("change", () => {
    for (const field of configFields) $(field).value = "";
    providerUI();
    configure();
  });
  for (const field of configFields) $(field).addEventListener("input", () => {
    clearTimeout(configureTimer);
    configureTimer = setTimeout(configure, 450);
  });
  for (const action of ["key", "admin", "clear", "refresh", "headers"]) $(action).addEventListener("click", () => {
    notice("");
    configure();
    post(action);
  });
  $("cancel-refresh").addEventListener("click", () => post("cancel-refresh"));
  $("interval").addEventListener("change", () => post("interval", { seconds: Number($("interval").value) }));
  for (const field of ["model-search", "model-sort"]) $(field).addEventListener("input", () => { modelPage = 0; renderCatalog(); });
  for (const field of ["history-provider", "history-model", "history-outcome"]) $(field).addEventListener("input", () => { historyPage = 0; renderHistory(); });
  $("model-prev").addEventListener("click", () => { modelPage--; renderCatalog(); });
  $("model-next").addEventListener("click", () => { modelPage++; renderCatalog(); });
  $("history-prev").addEventListener("click", () => { historyPage--; renderHistory(); });
  $("history-next").addEventListener("click", () => { historyPage++; renderHistory(); });
  $("usage-period").addEventListener("change", renderUsage);
  $("model").addEventListener("input", renderModelDetails);
  $("model").addEventListener("change", selectModel);
  $("request-form").addEventListener("input", estimate);
  $("request-form").addEventListener("submit", event => {
    event.preventDefault();
    if (running) return;
    const input = Object.fromEntries(requestFields.map(field => [field, $(field).value]));
    input.stream = $("stream").checked;
    input.json = $("json").checked;
    configure();
    notice("");
    post("send", { input });
  });
  $("cancel").addEventListener("click", () => post("cancel"));
  for (const format of ["json", "csv"]) $("export-" + format).addEventListener("click", () => post("export", { format, query: historyQuery() }));

  window.addEventListener("message", event => {
    const data = event.data;
    switch (data?.type) {
      case "init": $("interval").value = data.refreshSeconds; // falls through
      case "history": history = data.history; renderHistory(); renderUsage(); break;
      case "connecting": setStatus("Checking connection…"); break;
      case "connection":
        setStatus(data.status, data.state);
        catalog = data.snapshot?.catalog;
        if (!quota || quota.status !== "live" || !quota.detail?.includes("playground")) quota = data.snapshot?.quotas;
        modelPage = 0;
        renderCatalog();
        renderModelDetails();
        renderAccount(data.snapshot?.account);
        renderQuota();
        break;
      case "modelDetails":
        if (data.model.id === $("model").value) { selectedDetails = data; renderModelDetails(); }
        break;
      case "inputError": resetResponse(); $("run-state").textContent = "Check request"; $("response-error").hidden = false; $("response-error").textContent = data.text; break;
      case "running": setRunning(true); resetResponse(); $("run-state").textContent = "Sending request…"; break;
      case "runEnded": setRunning(false); break;
      case "preview": $("request-preview").textContent = stringify(data.preview); break;
      case "progress": $("answer").textContent = data.text; break;
      case "result": showResult(data.result); break;
      case "notice": notice(data.text, data.error); break;
    }
  });

  renderCatalog();
  renderAccount();
  renderQuota();
  renderHistory();
  renderUsage();
  estimate();
  post("ready");
})();
