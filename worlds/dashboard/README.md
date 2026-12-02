# Creator dashboard

A single-file, responsive creator page inspired by the simple project list in
DW's itch.io example. Open `index.html` directly in a modern browser. No build,
external fonts, packages, accounts or network calls are needed to render it.

This is a **local preview**, not an authenticated or deployed dashboard.
The initial Mesh City draft and itch.io destination come from the supplied example;
the thumbnail is an illustration. Project creation/editing persists in this browser's
localStorage, with JSON export for backup. No project is published. Views, downloads
and followers remain unavailable rather than showing invented measurements.

Keyboard tabs, native form validation, text-only rendering of user content, HTTPS
link validation and storage failure handling are included. Existing Worlds status,
keys, manifests and Runtime routes are unchanged. Serving this page as a member
workspace requires the existing scoped project persistence/authentication path;
browser drafts are not a substitute for that integration.
