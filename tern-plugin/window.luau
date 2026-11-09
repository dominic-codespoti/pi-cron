--!strict
-- pi-cron window half: palette commands for list / logs / history / run.
-- All state reads go through ./cronctl.py (read-only JSON over jobs.yaml +
-- state.db + runs/). run-now shells the daemon's own CLI
-- (node dist/src/daemon.js --run <id>) with an explicit confirm.

local plugin_dir = tern.plugin.dir

local function ctl(args: { string }, cb: (result: ProcessResult) -> ())
	-- cwd = plugin dir so ./cronctl.py resolves inside the package.
	local argv: { string } = { plugin_dir .. "/cronctl.py" }
	for _, a in args do
		table.insert(argv, a)
	end
	tern.process.run(argv, { cwd = plugin_dir, timeout_ms = 30000 }, function(result: ProcessResult)
		cb(result)
	end)
end

local function fail(cx: WindowCx, what: string, result: ProcessResult): ()
	local detail = (result.stderr ~= "" and result.stderr or result.stdout):sub(1, 300)
	cx:toast("error", what .. " failed (exit " .. tostring(result.status) .. ")", detail ~= "" and detail or nil)
end

local function status_line(j: any): string
	local icon = if j.enabled then "●" else "⛔"
	local st = j.last_status or "never run"
	local line = icon .. " " .. j.id .. " @ " .. (j.schedule ~= "" and j.schedule or "(no schedule)")
	line ..= " · " .. st .. " (" .. tostring(j.fails) .. "/3)"
	if j.drift then
		line ..= " ⚠drift"
	end
	return line
end

local function show_list(cx: WindowCx)
	ctl({ "list" }, function(result: ProcessResult)
		if result.status ~= 0 then
			fail(cx, "cron list", result)
			return
		end
		local ok, data = pcall(tern.json.decode, result.stdout)
		if not ok or type(data) ~= "table" or not (data :: any).ok then
			cx:toast("error", "cron list: unparsable output")
			return
		end
		local jobs: { any } = (data :: any).jobs
		local items: { PickItem } = {}
		for _, j in jobs do
			table.insert(items, {
				label = status_line(j),
				detail = j.description,
				job = j.id,
				desc = j.description,
			})
		end
		cx:pick({ items = items, placeholder = "pi-cron jobs", icon = "clock", action = "open" })
			:next(function(choice: PickItem?, _err: string?, cx2: WindowCx?)
				if choice == nil or cx2 == nil then
					return
				end
				show_job_menu(cx2, (choice :: any).job, (choice :: any).desc)
			end)
	end)
end

function show_job_menu(cx: WindowCx, job: string, desc: string?)
	cx:pick({
		items = {
			{ label = "View latest logs", detail = job, op = "logs", job = job },
			{ label = "View run history", detail = job, op = "history", job = job },
			{ label = "Run now (manual trigger)", detail = job, op = "run", job = job },
		},
		placeholder = job .. (desc and " — " .. desc or ""),
		icon = "clock",
		action = "open",
	}):next(function(choice: PickItem?, _err: string?, cx2: WindowCx?)
		if choice == nil or cx2 == nil then
			return
		end
		local op = (choice :: any).op
		if op == "logs" then
			show_logs(cx2, job)
		elseif op == "history" then
			show_history(cx2, job)
		elseif op == "run" then
			confirm_run(cx2, job)
		end
	end)
end

function show_logs(cx: WindowCx, job: string)
	ctl({ "logs", job }, function(result: ProcessResult)
		if result.status ~= 0 then
			fail(cx, "cron logs " .. job, result)
			return
		end
		local ok, data = pcall(tern.json.decode, result.stdout)
		if not ok then
			cx:toast("error", "cron logs: unparsable output")
			return
		end
		local d: any = data
		if not d.ok then
			cx:toast("error", "cron logs " .. job, tostring(d.error or ""))
			return
		end
		local logs: { any } = d.logs
		if #logs == 0 then
			cx:toast("info", "cron logs " .. job, "no log files in " .. d.dir)
			return
		end
		if #logs == 1 then
			show_log_file(cx, job, d.dir, logs[1])
			return
		end
		local items: { PickItem } = {}
		for _, l in logs do
			table.insert(items, { label = l.file, detail = d.dir, file = l, dir = d.dir, job = job })
		end
		cx:pick({ items = items, placeholder = job .. " — log files", icon = "file", action = "open" })
			:next(function(choice: PickItem?, _err: string?, cx2: WindowCx?)
				if choice == nil or cx2 == nil then
					return
				end
				show_log_file(cx2, (choice :: any).job, (choice :: any).dir, (choice :: any).file)
			end)
	end)
end

function show_log_file(cx: WindowCx, job: string, dir: string, log: any)
	-- Open the raw file via its run dir; Tern opens beside the current pane.
	local path = tern.getenv("HOME") .. "/.local/share/pi-cron/runs/" .. dir .. "/" .. (log.file :: string)
	cx:open(path)
	cx:toast("info", "cron logs " .. job, (log.file :: string) .. (log.truncated and " (tail shown, file truncated)" or ""))
	end

	function show_history(cx: WindowCx, job: string)
		ctl({ "history", job, "--limit", "10" }, function(result: ProcessResult)
			if result.status ~= 0 then
				fail(cx, "cron history " .. job, result)
				return
			end
			local ok, data = pcall(tern.json.decode, result.stdout)
		if not ok then
			cx:toast("error", "cron history: unparsable output")
			return
		end
		local d: any = data
		if not d.ok then
			cx:toast("error", "cron history " .. job, tostring(d.error or ""))
			return
		end
		local runs: { any } = d.runs
		if #runs == 0 then
			cx:toast("info", "cron history " .. job, "no runs recorded")
			return
		end
		local items: { PickItem } = {}
		for _, r in runs do
			table.insert(items, {
				label = "#" .. tostring(r.id) .. " " .. tostring(r.started_at) .. " [" .. tostring(r.trigger) .. "] " .. tostring(r.status),
				detail = tostring(r.dir),
			})
		end
		cx:pick({ items = items, placeholder = job .. " — recent runs", icon = "history", action = "view" })
			:next(function(_choice: PickItem?, _err: string?, _cx: WindowCx?) end)
	end)
end

function confirm_run(cx: WindowCx, job: string)
	cx:prompt({ value = "", placeholder = "Type RUN to trigger " .. job .. " now", icon = "play", action = "run" })
		:next(function(text: string?, _err: string?, cx2: WindowCx?)
			if text ~= "RUN" or cx2 == nil then
				return
			end
			run_now(cx2, job)
		end)
end

function run_now(cx: WindowCx, job: string)
	-- Same fire() path as the scheduler (trigger=manual) via the daemon CLI.
	-- Long jobs: the daemon process owns the run; we cap the wait at 10 min.
	cx:toast("info", "cron run " .. job, "manual trigger started")
	tern.process.run(
		{ "/home/dom/.nvm/versions/node/v24.16.0/bin/node", "/home/dom/Projects/pi-cron/dist/src/daemon.js", "--run", job },
		{ timeout_ms = 600000 },
		function(result: ProcessResult, cx2: WindowCx?)
			if cx2 == nil then
				return
			end
			if result.status == 0 then
				cx2:toast("success", "cron run " .. job, "success")
			elseif result.timed_out then
				cx2:toast("info", "cron run " .. job, "still running after 10m — check history")
			else
				fail(cx2, "cron run " .. job, result)
			end
		end
	)
end

tern.command({ id = "list", title = "pi-cron: list jobs", icon = "clock", run = show_list })
tern.command({ id = "logs", title = "pi-cron: job logs", icon = "file", run = function(cx: WindowCx)
	show_list(cx) -- pick job first, then logs from its menu
end })
tern.command({ id = "run", title = "pi-cron: run job now", icon = "play", run = function(cx: WindowCx)
	show_list(cx) -- pick job first, then run from its menu
end })
