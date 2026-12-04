# Fork Maintenance & Upstream Sync Guide

This fork (`amasun/antigravity-usage-monitor`) isolates custom extensions into dedicated `fork-*` modules and automates syncing with `yuhuan-dev/antigravity-usage-monitor`.

## 1. Fork Architecture

### Fork-Owned Modules (zero conflict with upstream)
- **Styles**:
  - `sidecars/panel/src/styles/fork-extensions.css` (view-level styles; excluded from slim capsule)
  - `sidecars/panel/src/styles/fork-overlay.css` (`.wm-compact-btn` capsule overlay styles)
- **Backend**:
  - `sidecars/panel/backend/coverage-forecast.mjs` (14-day + 5h intraday coverage forecast)
  - `sidecars/panel/backend/fork-account-snapshots.mjs` (multi-account quota snapshot cache + forecast wiring)
  - `sidecars/panel/backend/fork-compact.mjs` (`/compact` CDP composer injection)
- **Frontend**:
  - `sidecars/panel/src/components/widgets/CoverageForecastCalendar.js`
  - `sidecars/panel/src/components/widgets/ForkOtherAccountsGrid.js`
- **Tests**:
  - `sidecars/panel/test/compact-action.test.mjs`
  - `sidecars/panel/test/coverage-forecast.test.mjs`
  - `sidecars/panel/test/fork-quota-ui.test.mjs`
  - `sidecars/panel/test/fork-regressions.test.mjs`
- **Sync Automation**:
  - `scripts/sync-upstream.mjs`
  - `.github/workflows/sync-upstream.yml`

### Minimal Upstream Hook Points
- `sidecars/panel/scripts/build-bundle.mjs` (`cssOrder` / `jsOrder` entries)
- `sidecars/panel/src/components/layout/overlayHostAnchors.js` (`CAPSULE_EXCLUDED_CSS_SECTIONS` entry for `fork-extensions.css`)
- `sidecars/panel/test/backend-harness.mjs` (`BACKEND_MODULE_FILES` entries)
- `sidecars/panel/backend/window-bridge.mjs` (re-export + thin delegation to `fork-compact.mjs`)
- `sidecars/panel/backend/telemetry-builder.mjs` (thin delegation to `fork-account-snapshots.mjs`)
- `sidecars/panel/src/components/widgets/QuotaPoolsWidget.js` (delegation to `ForkOtherAccountsGrid.js`)
- `sidecars/panel/backend/usage-aggregator.mjs`, `plugin-updater.mjs`, `pricing-catalog.mjs`, `api-actions.mjs`
- `sidecars/panel/src/store/*`, `src/views/ConsumptionView.js`, `src/views/settings/SettingsGeneralTab.js`, `src/i18n/*`

---

## 2. Local One-Command Sync

Check pending upstream commits without merging:
```bash
node scripts/sync-upstream.mjs --dry-run
```

Merge upstream, rebuild bundles, run all verification gates, commit, push `origin main`, and fast-forward `~/.gemini/config/plugins/usage-monitor`:
```bash
node scripts/sync-upstream.mjs --push --sync-plugin
```

If a conflict or test failure occurs, re-run with `--keep-conflicts` to leave the merge state open for manual resolution:
```bash
node scripts/sync-upstream.mjs --keep-conflicts
# Resolve conflicts, then:
npm --prefix sidecars/panel run build
npm --prefix sidecars/panel run check:frontend
npm --prefix sidecars/panel run check:bundle
LANG=zh_CN.UTF-8 node --test --test-concurrency=1 sidecars/panel/test/*.test.mjs
git -c user.name="amasun" -c user.email="amasun@163.com" commit --no-edit
git push origin main
```

---

## 3. Daily GitHub Action

`.github/workflows/sync-upstream.yml` runs daily at `02:00 UTC` (and via `workflow_dispatch`):
1. Runs `node scripts/sync-upstream.mjs --push --report-file /tmp/sync-report.json`.
2. Auto-resolves bundle conflicts (`app.js`, `styles.css`, `index.html`) by rebuilding from modular sources.
3. Runs `check:frontend`, `check:bundle`, `host-i18n`, and the full panel test suite before committing and pushing.
4. If non-bundle conflicts or test failures occur, aborts safely and opens/updates a GitHub Issue labeled `upstream-sync-conflict` with the exact files/logs. Once a subsequent sync succeeds, that issue is automatically closed.
