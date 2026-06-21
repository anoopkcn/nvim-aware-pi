# nvim-aware-pi

A tiny wrapper + Pi extension for the workflow where Neovim is your editor and Pi is open in a separate terminal/split.

It does **not** add prompts or UI inside Neovim. The wrapper only chooses a running Neovim instance, starts Pi in that instance's cwd, and lets the extension expose the live editor snapshot to the agent.

## What Pi learns

When started through the wrapper, Pi gets Neovim context before each agent turn. The extension keeps a very short snapshot cache to avoid redundant `nvim --remote-expr` calls during rapid turns, and falls back to the last known snapshot if Neovim is briefly slow or unavailable:

- Neovim cwd
- current file
- cursor line/column and cursor line text
- active visual selection, or the last visual selection when available
- `/` search register
- listed buffers
- visible windows

It also exposes a `nvim_context` tool so the model can force-refresh the snapshot if you refer to “current file”, “selection”, “cursor”, or “buffers”. The `/nvim` command also forces a fresh read and shows the full snapshot.

## Use locally

```bash
./bin/pi-nvim
```

The wrapper auto-loads `extensions/nvim-aware-pi.ts` from this repo, so this works without installing the extension globally.

Pass normal Pi args after it:

```bash
./bin/pi-nvim --model sonnet:high
./bin/pi-nvim -p "Explain the code under my cursor"
```

## Install globally

```bash
mkdir -p ~/.local/bin
ln -sf "$PWD/bin/pi-nvim" ~/.local/bin/pi-nvim
```

Make sure `~/.local/bin` is on your `PATH`, then run:

```bash
pi-nvim
```

If you copy the wrapper somewhere else instead of symlinking it, also install the extension globally:

```bash
mkdir -p ~/.pi/agent/extensions
cp extensions/nvim-aware-pi.ts ~/.pi/agent/extensions/nvim-aware-pi.ts
```

## Keep typing `pi --nvim`

A wrapper cannot change Pi's cwd after Pi has already started. To keep the exact command shape, add a shell function that intercepts `--nvim` before launching real Pi:

```bash
pi() {
  for arg in "$@"; do
    case "$arg" in
      --nvim|--nvim=*) pi-nvim "$@"; return ;;
    esac
  done
  command pi "$@"
}
```

Now this works without patching Pi core:

```bash
pi --nvim
```

## Multiple Neovim instances

If one Neovim instance is found, the wrapper uses it automatically.

If multiple are found in an interactive terminal, it asks which one to connect to. Entries are labelled by directory name, full cwd, and current file:

```text
Multiple Neovim instances found.

* 1) pi_and_nvim  /Users/akc/develop/pi_and_nvim  extensions/nvim-aware-pi.ts:42
  2) dotfiles     /Users/akc/develop/dotfiles     nvim/init.lua:30

Connect to Neovim instance [1-2] (default 1):
```

The selected Neovim cwd becomes Pi's cwd before Pi starts, and the selected server is passed as `--nvim-server` so the extension reads the same instance.

To bypass discovery/picking and take the fastest path, get the address in Neovim:

```vim
:echo v:servername
```

Then start Pi with:

```bash
pi-nvim --nvim-server /path/from/v:servername
```

You can also start Neovim with a stable address:

```bash
nvim --listen /tmp/nvim-main
pi-nvim --nvim-server /tmp/nvim-main
```

## Performance behavior

- `--nvim-server` probes only the explicit server instead of discovering every instance.
- Normal startup first checks fast candidates from `NVIM`, `NVIM_LISTEN_ADDRESS`, and Neovim's `serverlist()`.
- Filesystem socket scanning is only used as a fallback when no fast candidate responds.
- Candidate probes run with bounded concurrency, so multiple Neovim instances do not add one timeout each.
- Prompt-time snapshots use a short cache (`PI_NVIM_SNAPSHOT_TTL_MS`, default `750`) and a shorter cached-refresh timeout (`PI_NVIM_PROMPT_TIMEOUT_MS`, default `800`).
- Use `/nvim` or the `nvim_context` tool whenever you need to force a fresh snapshot.

## Notes

- Requires `nvim` on `PATH`.
- No Pi core patch is required. The wrapper changes cwd before launching Pi.
- Set `PI_NVIM_REAL_PI=/path/to/pi` if the wrapper cannot find the real Pi binary.
- Set `PI_NVIM_AUTO_EXTENSION=0` to stop the wrapper from auto-loading the local extension.
- This is intentionally simpler than Neovim-driven prompt plugins: Neovim stays just the editor; Pi remains the chat/agent UI.
