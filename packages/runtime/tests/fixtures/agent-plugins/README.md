# Pinned upstream format fixtures

These are parser fixtures, not executable skills or extensions for this project.

The files under `codex/` are excerpts from an installed copy of
[EveryInc/compound-engineering-plugin](https://github.com/EveryInc/compound-engineering-plugin)
3.28.2 (MIT):

- `.codex-plugin/plugin.json` retains the identity, skills path and selected interface fields.
  Original SHA-256: `b3e3ae278156affd504e3a74157214d93610db60636517b0bf8fc812fae88358`.
- `skills/ce-brainstorm/SKILL.md` retains the frontmatter and replaces the body with inert test text.
  Original SHA-256: `1820aa67cd39b4f220b6b1e638bd98841e6ba8e8a3c3f35448155a28b2822948`.

This verifies parsing of the pinned format, not all Codex plugin behavior.

Claude path merging follows the [plugin reference](https://code.claude.com/docs/en/plugins-reference.md)
read on 2026-09-25. Original response SHA-256:
`1238bc6136ac0e8bb86fef61a6d488b4f9936d150a8dcd03fd7742bc338802af`.
The corresponding test in `agent-plugin-resources.test.ts` creates isolated directories
without accessing the network or executing scripts.
