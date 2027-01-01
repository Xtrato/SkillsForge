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

## How to use

### 1. Select your skills folder

SkillForge needs to know which folder holds your skills. You can set it in two ways:

- **From the web UI:** click **Folder** in the sidebar footer, enter the full path to your skills
  folder (for example `/home/you/skills`), and click **Use this folder**. The path is validated,
  saved to `config.json`, and the library is rescanned immediately — no restart needed.
- **From the config file:** edit `skills_dir` in `config.json` next to `server.py`, then restart
  the service with `systemctl restart skillsforge` (or restart `python3 server.py` if you are not
  using systemd). See [Config](#config) above.

The folder can contain skill folders with `SKILL.md`, flat `<name>.md` skill files with YAML
frontmatter, or a mix of both, optionally grouped into category subfolders.

### 2. Import and export skills

Use the sidebar footer buttons to move skills in and out of the current folder:

- **Export** downloads every file under the current `skills_dir` as a `.zip` archive, preserving
  the folder structure. Use it as a backup or to move a library to another machine.
- **Import** lets you pick a `.zip` archive and unpacks it into the current `skills_dir`, again
  preserving folders. Existing files at the same paths are overwritten, while unsafe paths and
  hidden/system entries are skipped. Select the target skills folder first with **Folder**, then
  import.

### 3. Browse and create skills

The sidebar shows folders and skills as a tree; use the search box to filter by name, slug,
description, category, or tag. Click a folder to collapse/expand it, or drag a folder onto another
folder to move it (and everything inside it).

Click **+ New skill** to create a skill. Enter a name, optional description, category, and tags;
SkillForge writes either `<category>/<name>/SKILL.md` or `<category>/<name>.md` to match the
existing layout of that category.

### 4. Explore and edit

- **Flowchart** shows skills as nodes grouped by folder. Links come from frontmatter fields such as
  `related_skills`, `calls`, `uses`, and `depends_on`, plus optional text mentions (toggle
  **Text mentions**). Scroll to zoom, drag the background to pan, drag a node to move it, drag a
  group box to move that whole folder, and use **Re-layout** or **Fit** as needed. Click a node to
  open it.
- **Editor** opens the selected skill. Edit the Markdown/YAML directly with syntax highlighting and
  a line/character status bar; press **Ctrl/Cmd+S** or click **Save** to write changes. Markdown
  tables are aligned automatically on open and on save. Companion files in a skill folder (such as
  scripts or references) appear as file tabs and can be edited the same way.
- **Where skills are called** lists outgoing links and incoming callers with line numbers. Click a
  line chip to jump to the exact reference in the editor, or click a skill name to open it.
- **Delete** moves the skill (or its folder) to `.trash/` next to `server.py` instead of deleting it
  permanently.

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