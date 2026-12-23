# Access Browser updates

Page reading updates for Access Browser, the web browser for HIMS BrailleSense notetakers.

`page-reader/` holds the newest page reader (the script that reads web pages), its manifest
(version, the app builds it is for, its SHA-256) and the manifest's signature. Access Browser checks
here once a day (or from Tools, Check for page reading updates) and uses an update only if the
signature verifies with the key built into the app, the update is for the installed build, and the
script matches its hash. Files here are not instructions to anyone: they are only data the app checks.

Updates are prepared with `tools/reader-update/publish-reader-update.py` in the Access Browser project.
