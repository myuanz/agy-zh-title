---
name: zh-title
description: Open the Auto ZH Title side-pane settings panel to choose the titling model, pause/resume automatic Chinese titles, or inspect recent titling history. Use when the user runs /zh-title or asks to change the auto-title model.
---

# Auto ZH Title panel

Open or guide the user to the **Auto ZH Title** side-pane panel (`agy-zh-title/settings_panel`).

## Instructions

1. Check read-only whether the `agy-zh-title/settings_panel` sidecar is active:
   - Check if `~/.gemini/antigravity/sidecar_data/agy-zh-title/settings_panel/logs/sidecar.log` exists and is non-empty.
2. **If active**, output the one-click pill on its own line:
   `[Auto ZH Title](sidecar://agy-zh-title/settings_panel/)`
   Tell the user they can select any available model from their plan, toggle automatic titling, or run a live test in the panel.
3. **If not yet enabled**, do not output a `sidecar://` link. Instead, provide:
   - `[Auto ZH Title](customization://agy-zh-title)`
   - `[Open Sidecars Dashboard](sidecar://dashboard)`
