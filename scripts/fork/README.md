# Fork updates

GitHub checks stable server and desktop releases hourly at minute 23. The sync
workflow merges into main and validates changes before pushing. Its release check
also runs on unchanged syncs. A failed release gets up to three retries of failed
jobs, then the sync reports an issue.

The independent Apple Silicon fallback runs hourly while logged in on the
configured Mac. It checks both stable tags, the fork release, and the live
updater manifest. It tries GitHub Actions first. If dispatch fails or the next
check still finds missing output and no active run, it builds in a temporary
clone, validates the application, and publishes macOS arm64 assets. It never
force-pushes main. The next hourly check retries failures. Three consecutive
errors trigger a local notification. Merge conflicts require manual resolution.

The launch agent is io.github.g0ldminer.aiostreams-sync. The installed scripts,
dedicated source cache, .NET SDK, vpk and cargo-about are in
`~/Library/Application Support/AIOStreams Fork`. The scripts are installed
copies so that an upstream merge cannot silently replace the scheduler.
After reviewing changes, copy mac-sync.py and build-mac.sh there together.
Keep GitHub CLI signed in and the SSH key available for unattended pushes.
The job writes to `~/Library/Logs/io.github.g0ldminer.aiostreams-sync.log`.
To run a check immediately use
`launchctl kickstart gui/$(id -u)/io.github.g0ldminer.aiostreams-sync`.
