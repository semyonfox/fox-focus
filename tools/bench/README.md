# Fox Focus Benchmark Harness

Dev-only benchmark suite under `tools/bench/` with zero production runtime, Docker image, or frontend bundle impact. Saved results under `tools/bench/results/` are gitignored.

## Usage

Run the full suite and print a summary table:

```bash
node tools/bench/run.ts
```

Save a tagged JSON report into `tools/bench/results/`:

```bash
node tools/bench/run.ts --tag baseline --save
node tools/bench/run.ts --tag candidate --out tools/bench/results/candidate.json
```

Compare two JSON runs (default regression threshold `5%`):

```bash
tools/bench/compare.sh tools/bench/results/baseline.json tools/bench/results/candidate.json
tools/bench/compare.sh --threshold 10 --fail-on-regression tools/bench/results/baseline.json tools/bench/results/candidate.json
```

### Runner Flags

- `--tag <name>` / `--variant <name>`: attach a variant label to the report metadata
- `--save [path]` / `--out <path>`: write JSON to `<path>` (or auto-named under `tools/bench/results/` when `--save` has no path)
- `--json`: print JSON to stdout instead of the table
- `--skip-build`: skip running `vite build` (reads existing `dist/` if present)
- `--skip-startup`: skip cold Node process startup probe

### JSON Contract

```json
{
  "commit": "3473cdb",
  "branch": "main",
  "dirty": false,
  "variant": "baseline",
  "timestamp": "2026-12-13T22:30:00.000Z",
  "node": "v24.22.1",
  "host": {
    "cores": 12,
    "load1_start": 0.42,
    "load1_end": 0.51,
    "kernel": "Linux 6.x x64",
    "runtime": "node v24.22.1"
  },
  "scenarios": {
    "mcp.today": {
      "min_ms": 0.38,
      "p50_ms": 0.44,
      "p95_ms": 0.58,
      "max_ms": 0.65,
      "mean_ms": 0.45,
      "n": 20,
      "cpu_mean_ms": 0.42,
      "bytes": 108847
    }
  }
}
```

### `compare.sh` Contract

- `--threshold <pct>` (default `5`): percentage delta required to flag `REGR` / `IMPR`
- `--fail-on-regression`: exit `1` when one or more regressions exceed the threshold
- Higher-is-better awareness for flags/rates (`stamp_kept`, `hit_304`, `*_per_sec`, `*_rate`)
- Host-load guard: warns when either run had `load1 > cores` (or no `host` block) and auto-switches timed scenario gating to `min_ms` plus load-independent metrics (`cpu_mean_ms`, `*_bytes`, `*_mb`)

## Coverage

- **DB / SQLite**: `db.sqliteSize`, `db.listRowsAll`, `db.listProviderRecords`, `db.readContext`, `db.hermesPollNoop`, `db.syncProviderUnchanged`, `db.syncCalendarUpdate50WithHistory`
- **MCP**: `mcp.toolsList`, `mcp.today`, `mcp.listTasks`, `mcp.listBoards`, `mcp.searchTasks`, `mcp.listThreads`
- **API & client parse**: `api.rowsCold`, `api.rowsWarm304`, `api.rowsAfterHermesNoop`, `api.integrationsCold`, `api.integrationsWarm304`, `api.workspaceWarm`, `api.hermesWarm`, `api.contextWarm`, `api.taskDestinationsWarm`, `client.parseRows`
- **Process memory**: `process.memory` (`rss_mb`, `peak_rss_mb`, `heap_used_mb`, `heap_total_mb`)
- **Startup**: `startup.coldServerInit`
- **Frontend bundle / transfer**: `frontend.build`, `frontend.bundleTotal`, `frontend.bundleJs`, `frontend.bundleCss` (raw, gzip, brotli)
