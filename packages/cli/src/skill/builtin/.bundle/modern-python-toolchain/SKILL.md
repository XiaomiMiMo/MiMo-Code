---
name: modern-python-toolchain
description: "Modern Python project setup with uv, ruff, and ty. Use when initializing a new Python project, configuring the Python environment, setting up linting/formatting/type checking, or when a project needs uv (the fast Python package manager). Trigger on: 'set up Python', 'new Python project', 'configure uv', 'install uv', 'ruff', 'ty', 'Python linting', 'Python formatting', 'Python type checking', or when a task requires Python and no pyproject.toml exists yet."
---

# Modern Python Toolchain

A guide for setting up Python projects with Astral's unified Rust-based toolchain: **uv** (package/project manager), **ruff** (linter/formatter), and **ty** (type checker) — no Node.js or legacy tooling required.

## Installing uv

uv is a fast Python package and project manager replacing pip, pip-tools, pipx, pyenv, virtualenv, and poetry.

```bash
# macOS / Linux
curl -LsSf https://astral.sh/uv/install.sh | sh

# Windows (PowerShell)
powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
```

After installation, restart your shell or run `source $HOME/.local/bin/env` (the installer prints the exact command). Docs: https://docs.astral.sh/uv/

---

## uv basics

### Python version

Pin a single Python minor version. The recommended default is **3.12** (broadest ecosystem support — PyTorch, CUDA images, scientific/ML libraries). **Python 3.15** is the latest stable (and `uv` 0.13+'s default when downloading Python without a pin); prefer it for new projects unless dependencies haven't added 3.15 support yet.

```toml
# pyproject.toml
requires-python = "==3.12.*"
```

Install Python via uv (no system Python needed):

```bash
uv python install 3.12
```

### Creating a new project

Since uv 0.12, `uv init` creates a **packaged** `src/` layout with `uv_build` and `[project.scripts]` by default:

```bash
uv init -p 3.12 myapp           # Packaged app: src/myapp/, [project.scripts], uv_build
uv init --lib mylib             # Library: src/mylib/, py.typed, uv_build
uv init --no-package myscripts  # Flat script collection: main.py, no [build-system]
uv init --bare                  # Minimal pyproject.toml only (no extra scaffold files)
```

- `uv init` auto-generates `[build-system]` (`requires = ["uv_build>=0.13.0,<0.14.0"]`, `build-backend = "uv_build"`, tracking your installed `uv` minor series) and `[project.scripts]` (`myapp = "myapp:main"`).
- Do not pass `--project` to `uv init` (rejected since uv 0.12); pass a target path or `--directory`.

### Common commands

```bash
uv add requests               # Add runtime dependency
uv add --dev ruff ty          # Add linter/formatter and type checker
uv remove requests            # Remove dependency
uv sync                       # Install from lockfile (use --frozen or --locked in CI)
uv run myapp                  # Run packaged entry point (or any command in project env)
uv run script.py              # Run a script (discovers project from script's directory)
uv run python -c "..."        # Run Python one-liner
uvx TOOL ARGS                 # Run a PyPI CLI tool without installing it
```

### Rules

- **Never use `pip`** in uv projects — always `uv add` for packages.
- **Never run `python script.py` directly** — always `uv run script.py` (or `uv run myapp` for packaged entry points). For one-liners use `uv run python -c "..."`.
- **Don't manually manage environments** (`python -m venv`, `source .venv/bin/activate`) — uv creates and syncs `.venv` automatically.
- `uvx` runs PyPI tools in ephemeral isolated environments without adding them to the project.

---

## ruff

Ruff is a fast Rust linter and formatter replacing Flake8 (and plugins), isort, Black, pyupgrade, and autoflake. Docs: https://docs.astral.sh/ruff/

- Always use ruff for Python linting and formatting. Prefer `uv run ruff` when in dev dependencies; otherwise fall back to `uvx ruff`.
- **Zero-config by default (Ruff 0.16+):** the default rule set (~407 rules in 0.17) already includes import sorting (`I001`), almost all `pyupgrade` (`UP`) and `F` rules, and curated subsets of `flake8-bugbear` (`B`), `SIM`, `PL`, and `RUF`, and infers `target-version` from `project.requires-python`. Do not add boilerplate `[tool.ruff.lint] extend-select = ["UP", "I"]` — only add `[tool.ruff]` / `[tool.ruff.lint]` when overriding defaults.
- **Guardrails:** when customizing rules, do not enable the full `E` category or formatter-conflicting rules (`E1xx`, `E501`, `W191`, `Q`, `COM`); `ruff format` owns layout. Since Ruff 0.16, `ruff format` also formats fenced Python blocks in `*.md` files by default — add `exclude = ["*.md"]` under `[tool.ruff.format]` (or `extend-exclude = ["*.md"]` under `[tool.ruff]`) to skip Markdown.
- **Suppressions:** prefer `# ruff: ignore[CODE] reason` (inline or preceding line), `# ruff: disable[CODE]` / `# ruff: enable[CODE]` (blocks), and `# ruff: file-ignore[CODE] reason` (top of file) over legacy `# noqa`.

---

## ty

ty is Astral's stable (1.x), Rust-native Python type checker — zero Node.js dependency, built-in support for Pydantic, Django, attrs, and pytest, and automatic `.venv` and `requires-python` discovery. Docs: https://docs.astral.sh/ty/

- Include `ty` alongside `ruff` in new projects (`uv add --dev ruff ty`). Prefer `uv run ty check`; otherwise fall back to `uvx ty check` (it still discovers `.venv`). Because `ty` is fast, checking the whole project (`uv run ty check`) is the best default; pass paths (`uv run ty check path/to/changed_file.py`) to scope it.
- **Configuration:** zero-config by default. Override rule severities (`error`, `warn`, `ignore`) under `[tool.ty.rules]` (or in `ty.toml`, which takes precedence over `[tool.ty]`). Warnings exit `1` by default — pass `--exit-zero-on-warning` or set `[tool.ty.terminal] error-on-warning = false` if warnings should not fail checks.
- **Suppressions & stubs:** suppress inline with `# ty: ignore[rule-name]` (avoid bare `# ty: ignore`), or on its own line at the top of a file (before any Python code or module docstring) for file-wide suppression; `# type: ignore` also works. `ty` bundles stdlib typeshed stubs and infers types from installed source, but does not bundle third-party stubs — install `uv add --dev types-<pkg>` (e.g. `types-PyYAML`) when an untyped library needs stubs.

---

## Post-edit workflow

After modifying Python code, run lint, format, and type check (run `ruff check --fix` before `ruff format` so autofixed code and imports get formatted cleanly):

```bash
uv run ruff check --fix path/to/changed_file.py
uv run ruff format path/to/changed_file.py
uv run ty check
```

Fall back to `uvx ruff ...` / `uvx ty check` when not listed in dev dependencies. Use `ruff check` (shows inline fix diffs) or `ruff format --check` / `--diff` to preview without modifying files.

---

## Coding style

### Type annotations

Use modern Python 3.12+ syntax:

```python
# Good — builtin generics, union syntax
def fetch(url: str, timeout: float = 30.0) -> list[dict[str, str | None]]: ...


# Bad — legacy typing imports
from typing import Dict, List, Optional


def fetch(url: str, timeout: float = 30.0) -> List[Dict[str, Optional[str]]]: ...
```

Always annotate function parameters and return types. Local variables can rely on inference unless the type is ambiguous:

```python
from typing import Any

items: list[tuple[str, int]] = []  # annotate — empty literal
config: dict[str, Any] = {}  # annotate — empty literal
result = some_api()  # inference is fine
```

### pydantic v2

Use the modern class-based API (supported natively by `ty`):
- `model_config = ConfigDict(...)` at class body level, not `class Config`.
- `RootModel` with `root: SomeType` for single-root schemas.

### typer (CLI)

Recommended for CLI entry points over `argparse`:

```python
from typing import Annotated

import typer

cli = typer.Typer(add_completion=False)


@cli.command()
def main(name: Annotated[str, typer.Argument(help="Your name")]) -> None:
    typer.echo(f"Hello {name}")


if __name__ == "__main__":
    cli()
```
