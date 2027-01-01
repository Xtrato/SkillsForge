# SkillForge

Local web UI (dark, minimal) for managing Agent Skills stored either as `<skill>/SKILL.md` folders or as plain `<name>.md` skill files inside category folders (both layouts are scanned, including subfolders).

![SkillForge flowchart screenshot](assets/screenshot.png)

## Install / uninstall

```bash
sudo ./install.sh          # writes config.json defaults if missing, installs and starts skillsforge.service
sudo ./uninstall.sh        # removes the service, keeps the app directory and config
sudo ./uninstall.sh --purge  # also deletes the SkillForge directory (the skills library is untouched)
```

The installer keeps existing `config.json` values, fills in missing ones, ensures
`skills_dir` exists and marks the config 600.

## Config

`config.json` next to `server.py` (copy `config.example.json` and adjust `skills_dir`):

```json
{
  "skills_dir": "~/skills",
  "host": "0.0.0.0",
  "port": 80,
  "title": "SkillForge"
}
```

Point `skills_dir` at any folder of skills. Two layouts are supported (and can be mixed):
skill folders containing `SKILL.md` (optionally with `references/`, `scripts/`, `templates/`),
and flat `<name>.md` skill files inside folders (any `.md` with YAML frontmatter and a
`name:` field is treated as a skill). Restart the service after editing:

```
systemctl restart skillsforge
```

## Features

- Sidebar tree of the `skills_dir` folder hierarchy (folders collapsible, skills as leaves), search,
  create/delete. Drag a folder's name onto another folder (or onto the base folder name to move it
  to the root) to move the whole folder with everything in it: `POST /api/folder/move
  {"from": "cat/sub", "to": "other"}` -> moves `cat/sub` to `other/sub`, refuses moving into
  itself or inside a skill folder, 409 if the name already exists at the destination.
- Flowchart view of skill links, grouped into colour-coded boxes per folder, with declared links
  (frontmatter `related_skills` / `calls` / `uses` / `depends_on`) and text mentions. Zoom, pan, drag
  nodes, drag a group box to move all skills in that folder together, re-layout. SVG is drawn via viewBox so text stays crisp at any zoom.
- Editor split view with the flowchart still visible on the right:
  - markdown + YAML syntax colouring, line/char status, Ctrl/Cmd+S to save.
  - "Where skills are called" panel: outgoing call sites and incoming callers with line numbers;
    click a line chip to jump (and highlight) the exact reference, click a name to open that skill.
  - markdown tables are aligned automatically on open and again on save (no soft-wrap), so columns
    stay even; wide tables scroll horizontally.
- Companion files in a skill folder (scripts, references) can be opened and saved from file tabs.
- Deleting a skill moves its folder to `.trash/` next to `server.py` (not hard-deleted).
- Sidebar footer: **Export** downloads every skill file as a zip (folder structure preserved),
  **Import** unpacks a zip back into the current skills folder (unsafe/hidden entries skipped,
  existing files overwritten), and **Folder** changes `skills_dir` from the UI — validated, written to
  `config.json`, and rescanned immediately (no restart needed).

## API

`GET /api/skills` · `GET /api/skill?id=<id>&file=<path>` · `PUT /api/skill?id=<id>&file=<path>`
`POST /api/skill` · `DELETE /api/skill?id=<id>` · `GET /api/config`
`POST /api/config` (`{"skills_dir": "..."}`) · `GET /api/export` (zip) · `POST /api/import` (zip body)