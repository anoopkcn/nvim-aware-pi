/**
 * nvim-aware-pi extension
 *
 * Adds optional Neovim awareness to pi. When enabled with `--nvim`, the
 * extension discovers or connects to a running Neovim server, captures the
 * active buffer, cursor, selection, search register, windows, and listed
 * buffers, then injects that live editor context into pi's system prompt. It
 * also provides an `nvim_context` tool so agents can refresh editor state while
 * working on the user's request.
 */
import { spawn } from "node:child_process";
import { relative } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type NvimBuffer = {
	bufnr: number;
	name: string;
	filetype: string;
	modified: boolean;
	lineCount: number;
	listed: boolean;
	visible: boolean;
};

type NvimPosition = {
	line: number;
	column: number;
};

type NvimSelection = {
	active: boolean;
	mode: string;
	start: NvimPosition;
	end: NvimPosition;
	text: string;
	truncated: boolean;
};

type NvimWindow = {
	winid: number;
	bufnr: number;
	file: string;
	cursor: NvimPosition;
};

type NvimSnapshot = {
	server: string;
	cwd: string;
	mode: string;
	currentFile: string;
	currentBuffer: NvimBuffer;
	cursor: NvimPosition & { lineText: string };
	surroundingLines: Array<{ line: number; text: string; current: boolean }>;
	selection: NvimSelection | null;
	search: string;
	buffers: NvimBuffer[];
	windows: NvimWindow[];
};

type ServerChoice = {
	server: string;
	snapshot?: NvimSnapshot;
	candidateCount: number;
};

type SnapshotProbe = {
	server: string;
	snapshot?: NvimSnapshot;
	error?: string;
};

type SnapshotOptions = {
	surroundingLines?: number;
	maxSelectionBytes?: number;
	maxBuffers?: number;
	timeoutMs?: number;
};

type NormalizedSnapshotOptions = {
	surroundingLines: number;
	maxSelectionBytes: number;
	maxBuffers: number;
};

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_SURROUNDING_LINES = 5;
const DEFAULT_MAX_SELECTION_BYTES = 4000;
const DEFAULT_MAX_BUFFERS = 30;
const DEFAULT_SERVER_PROBE_CONCURRENCY = 4;
const DEFAULT_SNAPSHOT_CACHE_TTL_MS = 750;
const DEFAULT_PROMPT_REFRESH_TIMEOUT_MS = 800;

const snapshotExpressionCache = new Map<string, string>();
const snapshotCache = new Map<string, { snapshot: NvimSnapshot; createdAt: number }>();
const snapshotInFlight = new Map<string, Promise<NvimSnapshot>>();

export default function (pi: ExtensionAPI) {
	pi.registerFlag("nvim", {
		description: "Inject live context from a running Neovim instance",
		type: "boolean",
		default: false,
	});

	pi.registerFlag("nvim-server", {
		description: "Neovim server address to use with --nvim (from :echo v:servername)",
		type: "string",
	});

	let enabled = false;
	let choice: ServerChoice | null = null;

	const ensureConnected = async (ctx?: ExtensionContext): Promise<ServerChoice> => {
		const explicit = asNonEmptyString(pi.getFlag("nvim-server")) ?? asNonEmptyString(process.env.PI_NVIM_SERVER);
		const next = await resolveServer(explicit);
		choice = next;

		if (ctx) {
			const snapshot = next.snapshot ??
				(await getCachedNvimSnapshot(next.server, {}, {
					ttlMs: readEnvMs("PI_NVIM_SNAPSHOT_TTL_MS", DEFAULT_SNAPSHOT_CACHE_TTL_MS),
				}));
			choice.snapshot = snapshot;
			setNvimStatus(ctx, next.candidateCount);
		}

		return next;
	};

	pi.on("session_start", async (_event, ctx) => {
		enabled = pi.getFlag("nvim") === true;

		const activeTools = pi.getActiveTools();
		if (enabled && !activeTools.includes("nvim_context")) {
			pi.setActiveTools([...activeTools, "nvim_context"]);
		} else if (!enabled && activeTools.includes("nvim_context")) {
			pi.setActiveTools(activeTools.filter((tool) => tool !== "nvim_context"));
			ctx.ui.setStatus("nvim", undefined);
		}

		if (!enabled) return;

		try {
			await ensureConnected(ctx);
			ctx.ui.notify(`Connected to Neovim: ${choice?.server}`, "info");
		} catch (error) {
			ctx.ui.setStatus("nvim", ctx.ui.theme.fg("warning", "nvim: not connected"));
			ctx.ui.notify(errorToMessage(error), "warning");
		}
	});

	pi.registerCommand("nvim", {
		description: "Show the live Neovim context Pi sees",
		handler: async (_args, ctx) => {
			try {
				const selected = choice ?? (await ensureConnected(ctx));
				const snapshot = await getCachedNvimSnapshot(selected.server, {}, { force: true });
				choice = { ...selected, snapshot };
				setNvimStatus(ctx, selected.candidateCount);
				ctx.ui.setWidget("nvim-context", formatSnapshot(snapshot, { compact: false }), {
					placement: "belowEditor",
				});
			} catch (error) {
				ctx.ui.notify(errorToMessage(error), "error");
			}
		},
	});

	pi.registerTool({
		name: "nvim_context",
		label: "Nvim Context",
		description:
			"Get live context from the connected Neovim instance: current file, cursor, selection, search register, windows, and listed buffers.",
		promptSnippet: "Fetch live Neovim editor context: current file, cursor, selection, search, windows, and buffers.",
		promptGuidelines: [
			"Use nvim_context when the user refers to the current Neovim file, cursor, visual selection, open buffers, current search, or says things like 'this code' without naming a path.",
			"When Neovim context includes absolute paths, prefer those exact paths with read/edit/write tools instead of guessing from Pi's current directory.",
		],
		parameters: Type.Object({
			includeSurroundingLines: Type.Optional(
				Type.Boolean({ description: "Include a small snippet around the cursor. Defaults to true." }),
			),
			maxSelectionBytes: Type.Optional(
				Type.Number({ description: "Maximum bytes of selected text to return. Defaults to 4000." }),
			),
		}),
		async execute(_toolCallId, params) {
			const selected = choice ?? (await ensureConnected());
			const snapshot = await getCachedNvimSnapshot(
				selected.server,
				{
					surroundingLines: params.includeSurroundingLines === false ? 0 : DEFAULT_SURROUNDING_LINES,
					maxSelectionBytes: params.maxSelectionBytes ?? DEFAULT_MAX_SELECTION_BYTES,
				},
				{ force: true },
			);
			choice = { ...selected, snapshot };

			return {
				content: [{ type: "text", text: formatSnapshot(snapshot, { compact: false }).join("\n") }],
				details: snapshot as unknown as Record<string, JsonValue>,
			};
		},
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (!enabled) return;

		try {
			const selected = choice ?? (await ensureConnected(ctx));
			const { snapshot, warning } = await getPromptNvimSnapshot(selected.server);
			choice = { ...selected, snapshot };
			setNvimStatus(ctx, selected.candidateCount, warning ? "cached" : "connected");
			const cacheNote = warning ? `\n- Note: Snapshot refresh failed (${warning}); using cached Neovim context.` : "";

			return {
				systemPrompt: `${event.systemPrompt}\n\n${formatSystemPromptContext(snapshot)}${cacheNote}`,
			};
		} catch (error) {
			ctx.ui.setStatus("nvim", ctx.ui.theme.fg("warning", "nvim: disconnected"));
			return {
				systemPrompt: `${event.systemPrompt}\n\nNeovim context requested, but Pi could not read it: ${errorToMessage(error)}`,
			};
		}
	});
}

function setNvimStatus(ctx: ExtensionContext, candidateCount: number, state = "connected") {
	const suffix = candidateCount > 1 ? ` +${candidateCount - 1}` : "";
	const color = state === "connected" ? "accent" : "warning";
	ctx.ui.setStatus("nvim", ctx.ui.theme.fg(color, `nvim: ${state}${suffix}`));
}

async function resolveServer(explicit?: string): Promise<ServerChoice> {
	const candidates = explicit
		? [explicit]
		: uniqueStrings([
				process.env.NVIM,
				process.env.NVIM_LISTEN_ADDRESS,
				...(await listServersFromNvim()),
			]);

	if (candidates.length === 0) {
		throw new Error(
			"No Neovim server found. Start Neovim normally, or use `nvim --listen /tmp/nvim-main` and run `pi --nvim --nvim-server /tmp/nvim-main`.",
		);
	}

	const results = await probeNvimSnapshots(candidates, { timeoutMs: 1200 });
	const snapshots = results.flatMap((result) => result.snapshot ? [result.snapshot] : []);
	const failures = results.flatMap((result) => result.error ? [`${result.server}: ${result.error}`] : []);

	if (snapshots.length === 0) {
		throw new Error(`Found Neovim server candidates, but none responded. ${failures.join("; ")}`);
	}

	const cwd = process.cwd();
	const best = snapshots.find((snapshot) => snapshot.cwd === cwd) ??
		snapshots.find((snapshot) => isInside(cwd, snapshot.currentFile)) ??
		snapshots.find((snapshot) => isInside(snapshot.cwd, cwd)) ??
		snapshots[0];

	return { server: best.server, snapshot: best, candidateCount: snapshots.length };
}

async function probeNvimSnapshots(candidates: string[], options: SnapshotOptions): Promise<SnapshotProbe[]> {
	return mapWithConcurrency<string, SnapshotProbe>(candidates, DEFAULT_SERVER_PROBE_CONCURRENCY, async (server) => {
		try {
			const snapshot = await getNvimSnapshot(server, options);
			rememberSnapshot(snapshot, normalizeSnapshotOptions(options));
			return { server, snapshot };
		} catch (error) {
			return { server, error: errorToMessage(error) };
		}
	});
}

async function listServersFromNvim(): Promise<string[]> {
	try {
		const result = await runProcess(
			"nvim",
			[
				"--headless",
				"--clean",
				"-n",
				"+echo json_encode({'self': v:servername, 'servers': serverlist()})",
				"+qa",
			],
			{ timeoutMs: 1500 },
		);
		const parsed = parseFirstJsonObject(result.stdout + result.stderr) as { self?: string; servers?: string[] } | null;
		if (!parsed?.servers) return [];
		return parsed.servers.filter((server) => server && server !== parsed.self);
	} catch {
		return [];
	}
}

function normalizeSnapshotOptions(options: SnapshotOptions = {}): NormalizedSnapshotOptions {
	return {
		surroundingLines: Math.max(0, Math.floor(options.surroundingLines ?? DEFAULT_SURROUNDING_LINES)),
		maxSelectionBytes: Math.max(0, Math.floor(options.maxSelectionBytes ?? DEFAULT_MAX_SELECTION_BYTES)),
		maxBuffers: Math.max(1, Math.floor(options.maxBuffers ?? DEFAULT_MAX_BUFFERS)),
	};
}

function snapshotOptionsKey(options: NormalizedSnapshotOptions) {
	return `${options.surroundingLines}:${options.maxSelectionBytes}:${options.maxBuffers}`;
}

function snapshotCacheKey(server: string, options: NormalizedSnapshotOptions) {
	return `${server}\0${snapshotOptionsKey(options)}`;
}

function rememberSnapshot(snapshot: NvimSnapshot, options: NormalizedSnapshotOptions) {
	snapshotCache.set(snapshotCacheKey(snapshot.server, options), { snapshot, createdAt: Date.now() });
}

function cachedSnapshotEntry(server: string, options: NormalizedSnapshotOptions) {
	return snapshotCache.get(snapshotCacheKey(server, options));
}

async function getCachedNvimSnapshot(
	server: string,
	options: SnapshotOptions = {},
	cacheOptions: { ttlMs?: number; force?: boolean } = {},
): Promise<NvimSnapshot> {
	const normalized = normalizeSnapshotOptions(options);
	const cacheKey = snapshotCacheKey(server, normalized);
	const now = Date.now();
	const cached = snapshotCache.get(cacheKey);
	const ttlMs = cacheOptions.ttlMs ?? 0;
	if (!cacheOptions.force && ttlMs > 0 && cached && now - cached.createdAt <= ttlMs) {
		return cached.snapshot;
	}

	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const requestKey = `${cacheKey}\0${timeoutMs}`;
	const inFlight = snapshotInFlight.get(requestKey);
	if (inFlight) return inFlight;

	const promise = getNvimSnapshot(server, { ...normalized, timeoutMs })
		.then((snapshot) => {
			rememberSnapshot(snapshot, normalized);
			return snapshot;
		})
		.finally(() => {
			snapshotInFlight.delete(requestKey);
		});
	snapshotInFlight.set(requestKey, promise);
	return promise;
}

async function getPromptNvimSnapshot(server: string): Promise<{ snapshot: NvimSnapshot; warning?: string }> {
	const normalized = normalizeSnapshotOptions();
	const cached = cachedSnapshotEntry(server, normalized);
	const ttlMs = readEnvMs("PI_NVIM_SNAPSHOT_TTL_MS", DEFAULT_SNAPSHOT_CACHE_TTL_MS);

	if (cached && Date.now() - cached.createdAt <= ttlMs) {
		return { snapshot: cached.snapshot };
	}

	const timeoutMs = cached ? readEnvMs("PI_NVIM_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_REFRESH_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
	try {
		const snapshot = await getCachedNvimSnapshot(server, { ...normalized, timeoutMs }, { force: true });
		return { snapshot };
	} catch (error) {
		if (cached) return { snapshot: cached.snapshot, warning: errorToMessage(error) };
		throw error;
	}
}

async function getNvimSnapshot(
	server: string,
	options: SnapshotOptions = {},
): Promise<NvimSnapshot> {
	const normalized = normalizeSnapshotOptions(options);
	const expr = makeSnapshotExpression(normalized);
	const result = await runProcess("nvim", ["--server", server, "--remote-expr", expr], {
		timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
	});

	if (result.code !== 0) {
		throw new Error(`nvim --remote-expr failed: ${result.stderr.trim() || result.stdout.trim()}`);
	}

	const json = result.stdout.trim() || result.stderr.trim();
	if (!json) throw new Error("Neovim returned an empty snapshot");

	const snapshot = JSON.parse(json) as Omit<NvimSnapshot, "server">;
	return { ...snapshot, server };
}

function makeSnapshotExpression(options: NormalizedSnapshotOptions) {
	const cacheKey = snapshotOptionsKey(options);
	const cached = snapshotExpressionCache.get(cacheKey);
	if (cached) return cached;

	const lua = String.raw`
(function()
  local api = vim.api
  local fn = vim.fn
  local surrounding = ${options.surroundingLines}
  local max_selection_bytes = ${options.maxSelectionBytes}
  local max_buffers = ${options.maxBuffers}
  local visual_block = string.char(22)
  local select_block = string.char(19)
  local newline = string.char(10)

  local function bool(v) return v == true or v == 1 end

  local function mode_is_visual(m)
    return m == 'v' or m == 'V' or m == visual_block or m == 's' or m == 'S' or m == select_block
  end

  local function pos(line, col)
    return { line = line or 0, column = col or 0 }
  end

  local function normalize(a, b)
    local a_line, a_col = a[2] or 0, a[3] or 0
    local b_line, b_col = b[2] or 0, b[3] or 0
    if a_line > b_line or (a_line == b_line and a_col > b_col) then
      return b, a
    end
    return a, b
  end

  local function slice_line(line_text, start_col, end_col)
    if start_col < 1 then start_col = 1 end
    local len = #line_text
    if end_col < 1 or end_col > len then end_col = len end
    if start_col > len then return '' end
    if end_col < start_col then return '' end
    return string.sub(line_text, start_col, end_col)
  end

  local function truncate_text(text, max_bytes)
    if max_bytes <= 0 then return '', #text > 0 end
    if #text <= max_bytes then return text, false end
    return string.sub(text, 1, max_bytes) .. newline .. '…[selection truncated]', true
  end

  local function read_selection(current_mode)
    local active = mode_is_visual(current_mode)
    local selection_mode = active and current_mode or fn.visualmode()
    local raw_start = active and fn.getpos('v') or fn.getpos([=['<]=])
    local raw_end = active and fn.getpos('.') or fn.getpos([=['>]=])
    local start_pos, end_pos = normalize(raw_start, raw_end)
    local start_line, start_col = start_pos[2] or 0, start_pos[3] or 0
    local end_line, end_col = end_pos[2] or 0, end_pos[3] or 0

    if start_line <= 0 or end_line <= 0 then return nil end

    local ok, lines = pcall(api.nvim_buf_get_lines, 0, start_line - 1, end_line, false)
    if not ok or not lines or #lines == 0 then return nil end

    if selection_mode == 'V' then
      -- Keep complete selected lines.
    elseif selection_mode == visual_block or selection_mode == select_block then
      local left = math.min(start_col, end_col)
      local right = math.max(start_col, end_col)
      for i, line_text in ipairs(lines) do
        lines[i] = slice_line(line_text, left, right)
      end
    else
      if #lines == 1 then
        lines[1] = slice_line(lines[1], start_col, end_col)
      else
        lines[1] = slice_line(lines[1], start_col, #lines[1])
        lines[#lines] = slice_line(lines[#lines], 1, end_col)
      end
    end

    local text, truncated = truncate_text(table.concat(lines, newline), max_selection_bytes)
    return {
      active = active,
      mode = selection_mode,
      start = pos(start_line, start_col),
      ['end'] = pos(end_line, end_col),
      text = text,
      truncated = truncated,
    }
  end

  local buffer_cache = {}

  local function buffer_name(bufnr)
    local cached_info = buffer_cache[bufnr]
    if cached_info and cached_info.name then return cached_info.name end
    local ok_name, name = pcall(api.nvim_buf_get_name, bufnr)
    return ok_name and name or ''
  end

  local function buffer_info(bufnr)
    local cached_info = buffer_cache[bufnr]
    if cached_info then return cached_info end

    local loaded = api.nvim_buf_is_loaded(bufnr)
    local line_count = 0
    if loaded then
      local ok_count, count = pcall(api.nvim_buf_line_count, bufnr)
      line_count = ok_count and count or 0
    end

    local filetype = ''
    if loaded then
      local ok_ft, ft = pcall(function() return vim.bo[bufnr].filetype end)
      filetype = ok_ft and ft or ''
    end

    local ok_modified, modified = pcall(function() return vim.bo[bufnr].modified end)
    local ok_listed, listed = pcall(function() return vim.bo[bufnr].buflisted end)

    local info = {
      bufnr = bufnr,
      name = buffer_name(bufnr),
      filetype = filetype,
      modified = ok_modified and bool(modified) or false,
      lineCount = line_count,
      listed = ok_listed and bool(listed) or false,
      visible = false,
    }
    buffer_cache[bufnr] = info
    return info
  end

  local visible_buffers = {}
  local windows = {}
  for _, win in ipairs(api.nvim_list_wins()) do
    local ok_buf, bufnr = pcall(api.nvim_win_get_buf, win)
    if ok_buf then
      visible_buffers[bufnr] = true
      local ok_cursor, win_cursor = pcall(api.nvim_win_get_cursor, win)
      table.insert(windows, {
        winid = win,
        bufnr = bufnr,
        file = buffer_name(bufnr),
        cursor = pos(ok_cursor and win_cursor[1] or 0, ok_cursor and (win_cursor[2] + 1) or 0),
      })
    end
  end

  local function buffer_info_from_getbufinfo(item)
    local bufnr = item.bufnr or 0
    if bufnr <= 0 then return nil end

    local loaded = bool(item.loaded)
    local filetype = ''
    if loaded then
      local ok_ft, ft = pcall(function() return vim.bo[bufnr].filetype end)
      filetype = ok_ft and ft or ''
    end

    local line_count = item.linecount or 0
    if line_count == 0 and loaded then
      local ok_count, count = pcall(api.nvim_buf_line_count, bufnr)
      line_count = ok_count and count or 0
    end

    local info = {
      bufnr = bufnr,
      name = item.name or buffer_name(bufnr),
      filetype = filetype,
      modified = bool(item.changed),
      lineCount = line_count,
      listed = true,
      visible = bool(visible_buffers[bufnr]),
    }
    buffer_cache[bufnr] = info
    return info
  end

  local buffers = {}
  local ok_bufinfo, listed_infos = pcall(fn.getbufinfo, { buflisted = 1 })
  if ok_bufinfo and listed_infos then
    for _, item in ipairs(listed_infos) do
      local info = buffer_info_from_getbufinfo(item)
      if info then
        table.insert(buffers, info)
        if #buffers >= max_buffers then break end
      end
    end
  else
    for _, bufnr in ipairs(api.nvim_list_bufs()) do
      local ok, info = pcall(buffer_info, bufnr)
      if ok and info.listed then
        info.visible = bool(visible_buffers[bufnr])
        table.insert(buffers, info)
        if #buffers >= max_buffers then break end
      end
    end
  end

  local current_mode = api.nvim_get_mode().mode
  local current_buf = api.nvim_get_current_buf()
  local cursor = api.nvim_win_get_cursor(0)
  local line = cursor[1]
  local column = cursor[2] + 1
  local start_line = math.max(1, line - surrounding)
  local end_line = math.min(api.nvim_buf_line_count(current_buf), line + surrounding)
  local surrounding_lines = {}
  local current_line = nil
  if surrounding > 0 then
    local ok_lines, lines = pcall(api.nvim_buf_get_lines, current_buf, start_line - 1, end_line, false)
    if ok_lines then
      for index, text in ipairs(lines) do
        local line_no = start_line + index - 1
        if line_no == line then current_line = text end
        table.insert(surrounding_lines, { line = line_no, text = text, current = line_no == line })
      end
    end
  end

  if current_line == nil then
    local ok_current_line, fetched_line = pcall(api.nvim_get_current_line)
    current_line = ok_current_line and fetched_line or ''
  end

  local current = buffer_info(current_buf)
  current.visible = true

  return fn.json_encode({
    cwd = fn.getcwd(),
    mode = current_mode,
    currentFile = current.name,
    currentBuffer = current,
    cursor = { line = line, column = column, lineText = current_line },
    surroundingLines = surrounding_lines,
    selection = read_selection(current_mode),
    search = fn.getreg('/'),
    buffers = buffers,
    windows = windows,
  })
end)()
`;

	const expr = `luaeval(${vimSingleQuoted(lua)})`;
	snapshotExpressionCache.set(cacheKey, expr);
	return expr;
}

function formatSystemPromptContext(snapshot: NvimSnapshot): string {
	return [
		"# Live Neovim context",
		"The user may refer to this editor state as 'current file', 'cursor', 'selection', 'buffers', or 'search'. This is a live snapshot from Neovim at the time of the prompt.",
		...formatSnapshot(snapshot, { compact: true }),
	].join("\n");
}

function formatSnapshot(snapshot: NvimSnapshot, options: { compact: boolean }): string[] {
	const lines: string[] = [];
	const currentFile = snapshot.currentFile || "[No Name]";
	const modified = snapshot.currentBuffer.modified ? " modified" : "";
	const filetype = snapshot.currentBuffer.filetype ? ` ft=${snapshot.currentBuffer.filetype}` : "";

	lines.push(`- Neovim server: ${snapshot.server}`);
	lines.push(`- Neovim cwd: ${snapshot.cwd}`);
	lines.push(`- Mode: ${snapshot.mode}`);
	lines.push(`- Current file: ${currentFile}${filetype}${modified}`);
	lines.push(`- Cursor: line ${snapshot.cursor.line}, column ${snapshot.cursor.column}`);
	lines.push(`- Cursor line: ${snapshot.cursor.lineText}`);

	if (snapshot.selection) {
		const kind = snapshot.selection.active ? "active visual selection" : "last visual selection";
		lines.push(
			`- Selection: ${kind}, mode=${printableMode(snapshot.selection.mode)}, ${snapshot.selection.start.line}:${snapshot.selection.start.column}-${snapshot.selection.end.line}:${snapshot.selection.end.column}${snapshot.selection.truncated ? " (truncated)" : ""}`,
		);
		if (snapshot.selection.text) {
			lines.push("```text");
			lines.push(snapshot.selection.text);
			lines.push("```");
		}
	} else {
		lines.push("- Selection: none");
	}

	if (snapshot.search) lines.push(`- Search register: ${snapshot.search}`);

	if (!options.compact && snapshot.surroundingLines.length > 0) {
		lines.push("- Lines around cursor:");
		for (const row of snapshot.surroundingLines) {
			const marker = row.current ? ">" : " ";
			lines.push(`  ${marker} ${String(row.line).padStart(5, " ")} | ${row.text}`);
		}
	}

	if (!options.compact && snapshot.windows.length > 0) {
		lines.push("- Visible windows:");
		for (const win of snapshot.windows) {
			lines.push(`  - win ${win.winid}: ${win.file || "[No Name]"} @ ${win.cursor.line}:${win.cursor.column}`);
		}
	}

	if (snapshot.buffers.length > 0) {
		lines.push(`- Listed buffers (${snapshot.buffers.length}${snapshot.buffers.length >= DEFAULT_MAX_BUFFERS ? "+" : ""}):`);
		const max = options.compact ? 12 : snapshot.buffers.length;
		for (const buffer of snapshot.buffers.slice(0, max)) {
			const flags = [buffer.visible ? "visible" : undefined, buffer.modified ? "modified" : undefined, buffer.filetype]
				.filter(Boolean)
				.join(", ");
			lines.push(`  - [${buffer.bufnr}] ${buffer.name || "[No Name]"}${flags ? ` (${flags})` : ""}`);
		}
		if (options.compact && snapshot.buffers.length > max) {
			lines.push(`  - … ${snapshot.buffers.length - max} more buffer(s); use nvim_context for full list`);
		}
	}

	return lines;
}

function printableMode(mode: string) {
	if (mode === "\u0016") return "block";
	if (mode === "\u0013") return "select-block";
	if (mode === "V") return "line";
	if (mode === "v") return "char";
	return mode;
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, mapper: (item: T, index: number) => Promise<R>) {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const workerCount = Math.min(Math.max(1, concurrency), items.length);

	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (nextIndex < items.length) {
				const index = nextIndex++;
				results[index] = await mapper(items[index], index);
			}
		}),
	);

	return results;
}

function runProcess(
	command: string,
	args: string[],
	options: { timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let settled = false;

		const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const timer = timeout > 0
			? setTimeout(() => {
					if (settled) return;
					settled = true;
					child.kill("SIGTERM");
					reject(new Error(`${command} timed out after ${timeout}ms`));
				}, timeout)
			: undefined;

		child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve({
				stdout: Buffer.concat(stdout).toString("utf8"),
				stderr: Buffer.concat(stderr).toString("utf8"),
				code,
			});
		});
	});
}

function parseFirstJsonObject(text: string): unknown | null {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end === -1 || end <= start) return null;
	try {
		return JSON.parse(text.slice(start, end + 1));
	} catch {
		return null;
	}
}

function vimSingleQuoted(value: string) {
	return `'${value.replaceAll("'", "''")}'`;
}

function uniqueStrings(values: Array<string | undefined | null>) {
	return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

function asNonEmptyString(value: unknown) {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readEnvMs(name: string, fallback: number) {
	const raw = process.env[name];
	if (!raw) return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function isInside(parent: string, child: string) {
	if (!parent || !child) return false;
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function errorToMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}
