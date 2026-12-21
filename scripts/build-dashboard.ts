import fs from "node:fs"

type Target = {expr: string, legendFormat?: string, instant?: boolean, format?: string, refId?: string}

const ds = {type: "prometheus", uid: "${datasource}"}
const sel = "gen_ai_agent_name=~\"$agent\""
const selModel = "gen_ai_agent_name=~\"$agent\",gen_ai_request_model=~\"$model\""

let nextId = 1
let y = 0

const panels: Record<string, unknown>[] = []

const row = (title: string)=>{
    panels.push({type: "row", title, id: nextId++, collapsed: false, gridPos: {h: 1, w: 24, x: 0, y}, panels: []})
    y += 1
}

const targets = (list: Target[])=>list.map((item, index)=>({datasource: ds, refId: item.refId ?? String.fromCharCode(65 + index), expr: item.expr, legendFormat: item.legendFormat ?? "", ...(item.instant ? {instant: true, range: false} : {range: true}), ...(item.format ? {format: item.format} : {})}))

const place = (w: number, h: number, x: number)=>({h, w, x, y})

const add = (panel: Record<string, unknown>, w: number, h: number, x: number, last = false)=>{
    panels.push({id: nextId++, datasource: ds, ...panel, gridPos: place(w, h, x)})
    if(last){
        y += h
    }
}

const step = (by: string, metric: string, matchers: string)=>`sum by (${by}) (max_over_time(${metric}{${matchers}}[$__interval]) - min_over_time(${metric}{${matchers}}[$__interval]))`

const delta = (metric: string, matchers: string)=>`sum(max_over_time(${metric}{${matchers}}[$__range]) - min_over_time(${metric}{${matchers}}[$__range]))`

const stat = (title: string, expr: string, description: string, color: string)=>({
    type: "stat",
    title,
    description,
    targets: targets([{expr: `(${expr}) or vector(0)`}]),
    options: {reduceOptions: {calcs: ["lastNotNull"], fields: "", values: false}, colorMode: "background", graphMode: "area", textMode: "value"},
    fieldConfig: {defaults: {unit: "short", decimals: 0, color: {mode: "fixed", fixedColor: color}}, overrides: []}
})

const series = (title: string, list: Target[], unit: string, description: string, extra: Record<string, unknown> = {})=>({
    type: "timeseries",
    title,
    description,
    targets: targets(list),
    fieldConfig: {defaults: {unit, custom: {drawStyle: "line", lineWidth: 1, fillOpacity: 10, showPoints: "never", stacking: {mode: "none"}}, ...extra}, overrides: []},
    options: {legend: {displayMode: "list", placement: "bottom", showLegend: true}, tooltip: {mode: "multi", sort: "desc"}}
})

const limitsLink = [{title: "Change limits", url: "${proxy_url}/agent-gate/ui", targetBlank: true}]

row("Overview")
add(stat("Calls allowed", delta("agent_gate_calls_total", `decision="allowed",${selModel}`), "Calls Agent Gate judged and let through with no warning, in the selected time range. A proxy restart inside the range undercounts", "green"), 4, 4, 0)
add(stat("Calls warned", delta("agent_gate_calls_total", `decision="warned",${selModel}`), "Calls let through with a warning", "orange"), 4, 4, 4)
add(stat("Calls refused", delta("agent_gate_calls_total", `decision="refused",${selModel}`), "Calls Agent Gate refused because their run, session or agent was stopped", "red"), 4, 4, 8)
add(stat("Calls unjudged", delta("agent_gate_calls_total", `decision="unjudged"`), "Calls forwarded without a decision: unreadable bodies, or Agent Gate's own error (fail open)", "purple"), 4, 4, 12)
add(stat("Live runs", `sum(agent_gate_runs_active{${sel}})`, "Runs Agent Gate is tracking now", "blue"), 4, 4, 16)
add(stat("Stopped keys", "sum(agent_gate_runs_denied)", "Runs, sessions and agents refused right now. Clear them on the limits page", "red"), 4, 4, 20, true)
add({
    type: "bargauge",
    title: "Closest to a limit",
    description: "Highest use of each limit among live runs (scope run) and agent windows (scope agent). 100% is the limit",
    links: limitsLink,
    targets: targets([{expr: `topk(12, max by (gen_ai_agent_name, scope, limit) (agent_gate_limit_usage_ratio{${sel}}))`, legendFormat: "{{gen_ai_agent_name}} · {{scope}} {{limit}}", instant: true}]),
    options: {orientation: "horizontal", displayMode: "gradient", showUnfilled: true, reduceOptions: {calcs: ["lastNotNull"], fields: "", values: false}, minVizHeight: 10, maxVizHeight: 24},
    fieldConfig: {defaults: {unit: "percentunit", min: 0, max: 1, thresholds: {mode: "absolute", steps: [{color: "green", value: null}, {color: "orange", value: 0.8}, {color: "red", value: 1}]}}, overrides: []}
}, 12, 8, 0)
add({
    type: "table",
    title: "Limits in force",
    description: "Limits from the policy, by scope and agent (default is the global value). Change them on the limits page or with agent-gate limits set",
    links: limitsLink,
    targets: targets([{expr: "max by (gen_ai_agent_name, scope, limit) (agent_gate_limit_value)", instant: true, format: "table"}]),
    transformations: [{id: "organize", options: {excludeByName: {Time: true}, indexByName: {gen_ai_agent_name: 0, limit: 1, Value: 2, scope: 3}, renameByName: {gen_ai_agent_name: "agent", Value: "value"}}}],
    fieldConfig: {defaults: {}, overrides: []},
    options: {showHeader: true, sortBy: [{displayName: "agent", desc: false}]}
}, 12, 8, 12, true)

row("Tokens")
add(series("Tokens per minute by agent", [{expr: `sum by (gen_ai_agent_name, gen_ai_token_type) (rate(gen_ai_client_token_usage_sum{${selModel}}[$__rate_interval])) * 60`, legendFormat: "{{gen_ai_agent_name}} {{gen_ai_token_type}}"}], "short", "Input (cache reads not included), cached input and output tokens, as reported by the provider", {custom: {drawStyle: "line", lineWidth: 1, fillOpacity: 25, showPoints: "never", stacking: {mode: "normal"}}}), 12, 8, 0)
add({
    type: "heatmap",
    title: "Input tokens per call",
    description: "How large each call's input is. A band moving up means contexts are growing",
    targets: targets([{expr: `sum by (le) (increase(gen_ai_client_token_usage_bucket{gen_ai_token_type="input",${selModel}}[$__rate_interval]))`, legendFormat: "{{le}}", format: "heatmap"}]),
    options: {calculate: false, yAxis: {unit: "short"}, color: {mode: "scheme", scheme: "Oranges"}, cellGap: 1},
    fieldConfig: {defaults: {}, overrides: []}
}, 12, 8, 12, true)
add(series("Token use against the run limit", [
    {expr: `max by (gen_ai_agent_name) (agent_gate_limit_usage_ratio{scope="run",limit="total_tokens",${sel}})`, legendFormat: "{{gen_ai_agent_name}} busiest run"},
    {expr: `max by (gen_ai_agent_name) (agent_gate_limit_usage_ratio{scope="agent",limit="total_tokens",${sel}})`, legendFormat: "{{gen_ai_agent_name}} agent window"}
], "percentunit", "Share of the total_tokens limit used by each agent's busiest live run, and by its agent window when an agent token limit is set. The red line is the limit", {min: 0, thresholds: {mode: "absolute", steps: [{color: "green", value: null}, {color: "red", value: 1}]}, custom: {drawStyle: "line", lineWidth: 1, fillOpacity: 10, showPoints: "never", stacking: {mode: "none"}, thresholdsStyle: {mode: "line"}}}), 24, 7, 0, true)

row("Time")
add(series("Longest live run against the time limit", [{expr: `max by (gen_ai_agent_name) (agent_gate_limit_usage_ratio{scope="run",limit="wall_clock_s",${sel}})`, legendFormat: "{{gen_ai_agent_name}}"}], "percentunit", "Wall-clock time of each agent's longest live run as a share of wall_clock_s. The red line is the limit", {min: 0, thresholds: {mode: "absolute", steps: [{color: "green", value: null}, {color: "red", value: 1}]}, custom: {drawStyle: "line", lineWidth: 1, fillOpacity: 10, showPoints: "never", stacking: {mode: "none"}, thresholdsStyle: {mode: "line"}}}), 8, 8, 0)
add(series("Model call duration", [
    {expr: `histogram_quantile(0.5, sum by (le) (rate(gen_ai_client_operation_duration_seconds_bucket{${selModel}}[$__rate_interval])))`, legendFormat: "median"},
    {expr: `histogram_quantile(0.95, sum by (le) (rate(gen_ai_client_operation_duration_seconds_bucket{${selModel}}[$__rate_interval])))`, legendFormat: "95th percentile"}
], "s", "How long model calls take through the proxy, from request to last byte"), 8, 8, 8)
add(series("Proxy overhead", [
    {expr: "histogram_quantile(0.5, sum by (le) (rate(agent_gate_decision_duration_seconds_bucket[$__rate_interval])))", legendFormat: "median"},
    {expr: "histogram_quantile(0.99, sum by (le) (rate(agent_gate_decision_duration_seconds_bucket[$__rate_interval])))", legendFormat: "99th percentile"}
], "s", "Time Agent Gate spends judging a call before forwarding it"), 8, 8, 16, true)

row("Loops and stops")
add(series("Loops detected", [{expr: step("signal, action", "agent_gate_loops_detected_total", `level="triggered",${sel}`), legendFormat: "{{signal}} → {{action}}"}], "short", "Exact loops past their threshold, by signal and what Agent Gate did", {min: 0, custom: {drawStyle: "bars", lineWidth: 1, fillOpacity: 80, showPoints: "never", stacking: {mode: "normal"}}}), 12, 8, 0)
add({
    type: "stat",
    title: "Last stop (UTC)",
    description: "When Agent Gate last stopped a run, session or agent, by detector",
    targets: targets([{expr: "max by (detector) (agent_gate_last_stop_timestamp_seconds) * 1000", legendFormat: "{{detector}}", instant: true}]),
    options: {reduceOptions: {calcs: ["lastNotNull"], fields: "", values: false}, colorMode: "none", graphMode: "none", textMode: "value_and_name"},
    fieldConfig: {defaults: {unit: "dateTimeAsIso"}, overrides: []}
}, 4, 8, 12)
add({
    type: "table",
    title: "Warnings and stops by signal",
    description: "Verdicts past their threshold in the selected range, by detector, signal, action and agent. Each run's details are in the proxy's --record log and on the limits page",
    links: limitsLink,
    targets: targets([{expr: `sum by (detector, signal, action, gen_ai_agent_name) (max_over_time(agent_gate_verdicts_total{level="triggered",${sel}}[$__range]) - min_over_time(agent_gate_verdicts_total{level="triggered",${sel}}[$__range])) > 0`, instant: true, format: "table"}]),
    transformations: [{id: "organize", options: {excludeByName: {Time: true}, indexByName: {gen_ai_agent_name: 0, signal: 1, action: 2, Value: 3, detector: 4}, renameByName: {gen_ai_agent_name: "agent", Value: "count"}}}],
    fieldConfig: {defaults: {decimals: 0}, overrides: []},
    options: {showHeader: true, sortBy: [{displayName: "count", desc: true}]}
}, 8, 8, 16, true)

add({
    type: "logs",
    title: "Loop and stop log (Loki)",
    description: "Every warning, stop, clear and limit change Agent Gate sent over OTLP, newest first, with the run, the detector and the first time the pattern was seen. Needs the proxy started with --otlp-endpoint and the stack's Loki. Open a line to jump to the model call's trace in Tempo",
    datasource: {type: "loki", uid: "${loki}"},
    targets: [{datasource: {type: "loki", uid: "${loki}"}, refId: "A", expr: "{service_name=\"agent-gate\"} | event_name=~\"agent_gate.*\"", queryType: "range"}],
    options: {showTime: true, wrapLogMessage: true, sortOrder: "Descending", enableLogDetails: true, dedupStrategy: "none", prettifyLogMessage: false, showLabels: false, showCommonLabels: false}
}, 24, 9, 0, true)

row("Spend")
add(series("Spend per hour by model", [{expr: `sum by (gen_ai_request_model) (rate(agent_gate_spend_usd_total{${selModel}}[$__rate_interval])) * 3600`, legendFormat: "{{gen_ai_request_model}}"}], "currencyUSD", "Priced from the price table; a model missing from it is priced at the highest rate unless the upstream is self-hosted", {noValue: "No priced calls yet. Self-hosted models count as $0"}), 12, 8, 0)
add({
    type: "bargauge",
    title: "Spend by agent in range",
    description: "Total spend per agent in the selected time range",
    targets: targets([{expr: `sort_desc(sum by (gen_ai_agent_name) (increase(agent_gate_spend_usd_total{${selModel}}[$__range])))`, legendFormat: "{{gen_ai_agent_name}}", instant: true}]),
    options: {orientation: "horizontal", displayMode: "basic", showUnfilled: true, reduceOptions: {calcs: ["lastNotNull"], fields: "", values: false}},
    fieldConfig: {defaults: {unit: "currencyUSD", min: 0, noValue: "No priced calls yet"}, overrides: []}
}, 12, 8, 12, true)

row("Health of Agent Gate")
add(series("Faults and gaps", [
    {expr: step("stage", "agent_gate_fail_open_total", ""), legendFormat: "fail open: {{stage}}"},
    {expr: step("job", "agent_gate_upstream_errors_total", ""), legendFormat: "upstream errors"},
    {expr: step("reason", "agent_gate_unpriced_calls_total", ""), legendFormat: "uncounted for spend: {{reason}}"},
    {expr: step("job", "agent_gate_calls_cut_off_total", ""), legendFormat: "calls cut off"},
    {expr: step("job", "agent_gate_metric_series_dropped_total", ""), legendFormat: "metric series folded"}
], "short", "Calls Agent Gate forwarded unjudged after its own error, upstream failures, calls spend caps could not count, and calls cut off by the time limit", {min: 0, custom: {drawStyle: "bars", lineWidth: 1, fillOpacity: 70, showPoints: "never", stacking: {mode: "normal"}}}), 16, 7, 0)
add({
    type: "stat",
    title: "Proxy up since (UTC)",
    description: "When this proxy started. No value means Prometheus cannot reach it",
    targets: targets([{expr: "max(agent_gate_start_time_seconds) * 1000", instant: true}]),
    options: {reduceOptions: {calcs: ["lastNotNull"], fields: "", values: false}, colorMode: "none", graphMode: "none", textMode: "value"},
    fieldConfig: {defaults: {unit: "dateTimeAsIso"}, overrides: []}
}, 8, 7, 16, true)

const dashboard = {
    uid: "agent-gate",
    title: "Agent Gate",
    description: "Tokens, time, limits, loops and spend from Agent Gate's /agent-gate/metrics. Times are UTC",
    tags: ["agent-gate", "llm", "ai-agents"],
    timezone: "utc",
    editable: true,
    graphTooltip: 1,
    refresh: "10s",
    schemaVersion: 39,
    version: 1,
    time: {from: "now-1h", to: "now"},
    links: [{title: "Limits page", type: "link", url: "${proxy_url}/agent-gate/ui", targetBlank: true, icon: "cog"}],
    annotations: {list: [
        {builtIn: 1, datasource: {type: "grafana", uid: "-- Grafana --"}, enable: true, hide: true, iconColor: "rgba(0, 211, 255, 1)", name: "Annotations & Alerts", type: "dashboard"},
        {datasource: ds, enable: true, iconColor: "red", name: "Stops", expr: "sum by (detector, signal) (increase(agent_gate_verdicts_total{action=\"stop\"}[1m])) > 0", titleFormat: "Agent Gate stop", textFormat: "{{detector}} {{signal}}", step: "60s"}
    ]},
    templating: {list: [
        {name: "datasource", label: "Prometheus", type: "datasource", query: "prometheus", current: {}, hide: 0},
        {name: "loki", label: "Loki", type: "datasource", query: "loki", current: {}, hide: 0},
        {name: "agent", label: "Agent", type: "query", datasource: ds, query: {query: "label_values(agent_gate_calls_total, gen_ai_agent_name)", refId: "agent"}, definition: "label_values(agent_gate_calls_total, gen_ai_agent_name)", includeAll: true, multi: true, allValue: ".*", current: {text: "All", value: "$__all"}, refresh: 2, sort: 1},
        {name: "model", label: "Model", type: "query", datasource: ds, query: {query: "label_values(agent_gate_calls_total, gen_ai_request_model)", refId: "model"}, definition: "label_values(agent_gate_calls_total, gen_ai_request_model)", includeAll: true, multi: true, allValue: ".*", current: {text: "All", value: "$__all"}, refresh: 2, sort: 1},
        {name: "proxy_url", label: "Proxy address", type: "textbox", query: "http://127.0.0.1:8787", current: {text: "http://127.0.0.1:8787", value: "http://127.0.0.1:8787"}}
    ]},
    panels
}

const start = ()=>{
    try{
        fs.mkdirSync("observability/dashboards", {recursive: true})
        fs.writeFileSync("observability/dashboards/agent-gate.json", `${JSON.stringify(dashboard, null, 2)}\n`)
        console.log("dashboard=>", JSON.stringify({panels: panels.length}))
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        process.exit(1)
    }
}
start();
