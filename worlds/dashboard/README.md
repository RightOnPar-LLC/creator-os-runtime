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

## Open-source shelf

The Open-source shelf tab provides search and category filters, local GitHub project
cards, save-to-projects, and links to each repository README and issues. The initial
curated links are Godot's demo projects, Three.js and Excalidraw (repository pages
checked 2026-12-01). Collaboration ideas are suggestions, not maintainer requests.

Add a project with a title, GitHub repository, description, category and collaboration
idea. Its license is unverified; a public GitHub URL alone does not prove permission
to reuse the code. Use the upstream license and contribution guide.

Share card opens a plain-text invitation with clipboard fallback and a downloadable
`mesh-project-card` version1 JSON file. A friend can use Import card in their own
copy of the page. Imports validate size, schema, field lengths and exact HTTPS
github.com repository URLs; imported metadata is rendered as text. Importing makes
no network request and executes no project code. No message, fork, issue or public
listing is created automatically. Shelf entries are stored separately from drafts.

This is a personal exchange of portable cards, not a hosted multi-user directory.
Shared persistence, identity and on-page collaboration are still integration work.
