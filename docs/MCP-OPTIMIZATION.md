# Native MCP optimization

DevBridge has five native optimization layers. They add no runtime dependency or external service.

## 1. Tiered & deferred tool schemas (`balanced` default)

The default mode is now **`balanced`**:

```json
{ "mcpToolMode": "balanced" }
```

In `balanced` mode, only the ~20–24 core daily tools (`get_project_info`, `list_files`, `read_file`, `read_files`, `search`, `find_symbol`, `str_replace`, `write_file`, `git_diff`, `run_command`, `run_task`, `get_task_output`, `verify_project`, `get_diagnostics`, `inspect_ui_layout`, workplan lifecycle, `get_skill`, plus `discover_tools` / `describe_tool` / `invoke_tool` / `get_optimization_metrics`) are exposed directly, while ~45 less-frequent tools (binary chunked upload, worktrees, file locks, legacy narrative context, etc.) stay deferred behind `discover_tools` → `describe_tool` → `invoke_tool`. This cuts per-turn schema overhead by ~65–70% without adding extra round-trips for normal coding.

You can still opt into:
- `"mcpToolMode": "full"` — exposes every MCP tool directly as before.
- `"mcpToolMode": "compact"` — defers all task/coding tools behind `discover_tools` / `describe_tool` / `invoke_tool`.

Restart DevBridge and reconnect the MCP client after changing this setting. In compact mode, `tools/list` exposes only:

- `discover_tools` — find tool names and concise descriptions.
- `describe_tool` — retrieve the full JSON Schema only for a selected tool.
- `invoke_tool` — call the selected tool with arguments.
- `get_optimization_metrics` — inspect local byte/schema estimates.

The original tool handlers remain on the server. `invoke_tool` validates arguments against the original Zod schema and then calls the original handler, so the target tool's own policy, approval, path guards, and audit behavior still apply. The server does not depend on MCP dynamic-tool-list notifications; the compact interface is a static set of ordinary MCP tools.

## 2. Server-side data chaining

`search_and_read` combines search, grouping, and bounded line-window reads (±6 lines around matched hits) in one server-side operation. Intermediate search results and file contents are not sent through the model as separate tool responses.

Defaults are bounded (up to five files, two nearby hits per file, and 10,000 returned content characters); the schema caps the total content budget at 20,000 characters. Use `search` and `read_file` separately when exact full-file context or more control is required.

## 3. Local usage and schema telemetry

`get_optimization_metrics` reports per-process tool calls, errors, and serialized JSON input/output byte counts. It also estimates exposed and deferred schema sizes from the JSON Schema and metadata DevBridge constructs.

These are local byte measurements/proxies, **not provider token counts** and not a guarantee of the exact schema bytes a particular MCP host sends to a model. Counters reset when the server process restarts. Actual token usage remains provider/client telemetry.

## 4. AST-based code context

`get_code_context` uses the TypeScript compiler already installed with DevBridge to parse TypeScript and JavaScript. It returns imports and top-level declaration/signature summaries rather than function bodies. It can filter to one exact top-level symbol.

The input is bounded to 100,000 characters by default (maximum 200,000); the summary is bounded to 12,000 characters by default (maximum 24,000). If the input was truncated, `symbolFound` is reported as unknown rather than treating an incomplete parse as proof that a symbol does not exist. Non-TS/JS files are not parsed by this tool.

## 5. Payload shaping

The data-chain and AST tools apply explicit file-count, hit-count, input, and output budgets. Existing `get_project_context`, `git_diff`, `search`, and `read_file` bounds (including explicit `if_version` read-less stubs) remain in place. Large or ambiguous tasks should use narrower paths, symbols, line ranges, or explicit `max_chars` rather than asking the server to return entire project contents.

## Compatibility and security notes

- `mcpToolMode` defaults to `balanced` (core tools direct + ~45 rare tools deferred); `full` and `compact` remain selectable in `devbridge.config.json`.
- `compact` uses ordinary statically registered MCP tools. It does not assume client support for dynamic tool-list refresh.
- The dispatcher only invokes registered server handlers. It does not accept arbitrary code, command strings, or client-supplied schemas.
- Target Zod validation and target policy/approval checks are retained. File operations continue through FileService path/denylist guards.
- No model routing, extra agent/model calls, network service, or new package is introduced.
- Schema/payload measurements must be described as estimates/bytes unless the provider supplies actual token usage.
