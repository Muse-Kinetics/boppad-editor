<!-- buddy:visibility=public -->
# Handoff

## 2026-12-03: nothing is in flight

1.3.1 is released, verified on hardware on both platforms, and the web editor is deployed. There is no pending cross-machine handoff. The 2026-11-25 handoff that sent 1.3.0 to the Windows machine is complete; what each side did is in current-task.md.

What is still open, none of it blocking:

- **Check for Updates has never been run from an installed build**, on either platform. The config file is no longer in doubt: both 1.3.1 builds carry `app-update.yml`. The untested link is the whole path from an installed app, and it cannot be fully proven until there is a release newer than 1.3.1 to find.
- **1.2.0 Mac installs can never auto-update**, since they have no updater config at all. Those users need a manual download. 1.2.0 Windows installs are fine again as of 1.3.1; see corrections.md for why they were not.
- **The reload backstop** behind the MIDI session recovery has never fired since the frame went in. Decide whether to keep it or delete it.
- **Electron 28 is EOL**, and two Chromium faults we work around are still in it. See the upgrade note in current-task.md.
- **The live web tree is owned by the deploy account's own group, not `www-data`.** The deploy's best-effort `chgrp` cannot change it and warns that it could not. Cosmetic, since files are 0644 and serve correctly, but normalizing it needs someone with elevated rights on the web host.
