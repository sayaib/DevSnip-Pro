"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.accounts = void 0;
const catalog_1 = require("./catalog");
const net_1 = require("./net");
const values_1 = require("./values");
function amount(value) {
    if (typeof value === "number")
        return Number.isFinite(value) ? value : undefined;
    return typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value) ? amount(Number(value)) : undefined;
}
function money(value, currency = "USD") {
    const valueInCurrency = amount(value);
    return valueInCurrency === undefined ? undefined : { amount: valueInCurrency, currency };
}
function simple(url, scope, read, admin = false) {
    return {
        url, scope, admin,
        async read(net, spec, signal) { return read((0, values_1.object)((await net.metadata(spec, signal)).data)); }
    };
}
const routerKey = simple("https://openrouter.ai/api/v1/key", "API key", envelope => {
    const data = (0, values_1.object)(envelope.data);
    return {
        scope: "API key", freeTier: (0, values_1.boolean)(data.is_free_tier), creditLimit: money(data.limit), remainingCredits: money(data.limit_remaining),
        spend: typeof data.usage === "number" ? [{ amount: data.usage, currency: "USD" }] : undefined
    };
});
const routerCredits = simple("https://openrouter.ai/api/v1/credits", "Account", envelope => {
    const data = (0, values_1.object)(envelope.data);
    const total = (0, values_1.number)(data.total_credits);
    const used = (0, values_1.number)(data.total_usage);
    return { scope: "Account", spend: used === undefined ? undefined : [money(used)],
        balances: total === undefined || used === undefined ? undefined : [{ amount: total - used, currency: "USD" }] };
}, true);
const deepSeek = simple("https://api.deepseek.com/user/balance", "Account", data => ({
    scope: "Account",
    balances: (0, values_1.rows)(data.balance_infos).flatMap(row => {
        const currency = (0, values_1.string)(row.currency);
        const entry = currency && money(row.total_balance, currency);
        return entry ? [entry] : [];
    })
}));
function orgReport(provider, costs) {
    const openai = provider === "openai";
    const url = openai
        ? "https://api.openai.com/v1/organization/" + (costs ? "costs" : "usage/completions")
        : "https://api.anthropic.com/v1/organizations/" + (costs ? "cost_report" : "usage_report/messages");
    const scope = "Organization · last 30 days · " + (costs ? "billed costs" : openai ? "completions" : "messages");
    return {
        url, scope, admin: true,
        async read(net, spec, signal) {
            const start = new Date();
            start.setUTCDate(start.getUTCDate() - 29);
            start.setUTCHours(0, 0, 0, 0);
            const target = new URL(spec.url);
            target.searchParams.set("bucket_width", "1d");
            if (openai) {
                target.searchParams.set("start_time", String(start.getTime() / 1000));
                target.searchParams.set("limit", costs ? "30" : "31");
                if (!costs)
                    target.searchParams.set("group_by", "model");
            }
            else {
                target.searchParams.set("starting_at", start.toISOString());
                if (!costs)
                    target.searchParams.set("group_by[]", "model");
            }
            const usage = [];
            const spend = new Map();
            for (let page = 0; page < 100; page++) {
                const { data: payload } = await net.metadata({ ...spec, url: target.toString() }, signal);
                const data = (0, values_1.object)(payload);
                for (const bucket of (0, values_1.rows)(data.data)) {
                    const timestamp = (0, values_1.number)(bucket.start_time);
                    const date = openai && timestamp !== undefined ? new Date(timestamp * 1000).toISOString() : (0, values_1.string)(bucket.starting_at);
                    for (const row of (0, values_1.rows)(bucket.results)) {
                        if (costs) {
                            const charge = openai ? (0, values_1.object)(row.amount) : row;
                            const currency = (0, values_1.string)(charge.currency)?.toUpperCase();
                            const value = amount(openai ? charge.value : charge.amount);
                            if (currency && value !== undefined)
                                spend.set(currency, (spend.get(currency) ?? 0) + (openai ? value : value / 100));
                        }
                        else {
                            const cached = (0, values_1.number)(openai ? row.input_cached_tokens : row.cache_read_input_tokens);
                            const uncached = (0, values_1.number)(row.uncached_input_tokens);
                            const write = (0, values_1.number)((0, values_1.object)(row.cache_creation).ephemeral_5m_input_tokens);
                            const writeLong = (0, values_1.number)((0, values_1.object)(row.cache_creation).ephemeral_1h_input_tokens);
                            const cacheWrite = write === undefined && writeLong === undefined ? undefined : (write ?? 0) + (writeLong ?? 0);
                            usage.push({ start: date, model: (0, values_1.string)(row.model), cached, cacheWrite,
                                input: openai ? (0, values_1.number)(row.input_tokens) : uncached === undefined ? undefined : uncached + (cached ?? 0) + (cacheWrite ?? 0),
                                output: (0, values_1.number)(row.output_tokens), requests: (0, values_1.number)(row.num_model_requests) });
                        }
                    }
                }
                if (data.has_more !== true)
                    return { scope, usage: costs ? undefined : usage,
                        spend: costs ? [...spend].map(([currency, amount]) => ({ currency, amount })) : undefined };
                const next = (0, values_1.string)(data.next_page);
                if (!next || next === target.searchParams.get("page"))
                    break;
                target.searchParams.set("page", next);
            }
            throw new Error("The provider did not finish paging the usage report.");
        }
    };
}
const endpoints = {
    openrouter: [routerKey, routerCredits],
    deepseek: [deepSeek],
    openai: [orgReport("openai", false), orgReport("openai", true)],
    anthropic: [orgReport("anthropic", false), orgReport("anthropic", true)]
};
async function accounts(provider, fallback, creds, net, signal) {
    if (!endpoints[provider])
        return [{ source: fallback, status: "unavailable", detail: "Account usage, billing and tier data are unavailable through this connection." }];
    return Promise.all(endpoints[provider].map(async (endpoint) => {
        const key = endpoint.admin ? creds.admin : creds.key;
        if (!key)
            return { source: endpoint.url, status: "permission restricted", detail: endpoint.scope + " requires a separate administrative credential." };
        const headers = provider === "anthropic"
            ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { Authorization: `Bearer ${key}` };
        try {
            return (0, catalog_1.live)(endpoint.url, await endpoint.read(net, { url: endpoint.url, headers }, signal));
        }
        catch (error) {
            signal.throwIfAborted();
            const restricted = error instanceof net_1.ProviderError && [401, 403].includes(error.status ?? 0);
            return { source: endpoint.url, status: restricted ? "permission restricted" : "unavailable",
                detail: error instanceof net_1.ProviderError ? error.message : "The account report could not be retrieved." };
        }
    }));
}
exports.accounts = accounts;
//# sourceMappingURL=accounts.js.map