---
name: add-audience
description: >-
  Checklist for making Agent Gate work with a new tool or provider (n8n, Grok, Groq, Claude Code, Codex, Aider,
  Flowise or any other client of a model API). Use it whenever the task is "support X", "make it work with X",
  "add a provider", "add a client profile", or writing a guide for one tool.
---

# Add an audience

An audience is one client, one provider and the API shape they speak. Most are data only: a provider entry, a client profile, an index line and a guide. Code is needed only when no adapter speaks the shape.

1. **See what the tool sends.** Run `agent-gate inspect --upstream <provider> --name <client>` and use the tool once. It prints the matched shape, the label rules that fired, the header names (never values) and a draft profile.
2. **No shape matched?** Stop and follow the `add-dialect` skill first.
3. **New provider?** Add it to `audiences/providers.yaml` with `url`, `shapes`, `status` and `source` (the provider's documentation or a recording). Never type an address from memory.
4. **The tool sends its own run or session header?** Add a profile to `audiences/clients.yaml`. Every profile needs at least one header label, so it only applies to that tool's calls. Confirm header names from a recording.
5. **Record fixtures** with `record-fixture` under `fixtures/<shape>/<audience>-<case>/`. Replace prompt text and account ids in a copy whose folder ends in `-edited`, and say what changed in `meta.json`.
6. **Run `npm run fixtures:expect`,** check each value against the recorded bytes, then `npm test`. The shared fixture test picks up the new folders.
7. **Write the guide** at `audiences/<audience>.md` with five headings: What to set, How runs are labelled, What is covered, What is not covered, How it was tested.
8. **Add the line** to `audiences/index.yaml` and run `npm run audiences` to regenerate the README table.
9. **Mark it `tried` only after a real end-to-end run** through the proxy. Until then it is `untried`.

If any step needs a change to `src/proxy/server.ts`, the design has a hole: stop and raise it.
