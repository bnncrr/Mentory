# OpenMAIC Stage

This is the OpenMAIC 1.5.0-rc.3 desktop classroom from the MIT-licensed commit
`2da5a456e4f0330fe0963fbd0da22869c6fb9870`. The browser bundle includes the original
Stage, PlaybackChromeRoot, EditChromeRoot, SceneSidebar, SlideNavRail, Roundtable,
the editor and their classroom renderers. Build-time adapters are in
`scripts/openmaic-stage/`. OpenMAIC's license and bundled dependency notices
are shipped with the assets.

Run `scripts/rebuild-openmaic-stage.sh` with the pinned upstream checkout and
its locked pnpm dependencies to verify the generated assets. Use `--write`
when changing the adapters. The optional `OPENMAIC_NODE_MODULES` must point to
the same installed, built dependency tree. Mentory serves the checked-in
assets at runtime.
