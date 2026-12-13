---
name: create-skill
description: Create or update a concise reusable SKILL.md in /home/{{char}}/skills/.
---

Save personal skills to `/home/{{char}}/skills/<skill-name>/SKILL.md` (lowercase kebab-case directory name).

Format:
```markdown
---
name: <skill-name>
description: One concise sentence stating when to use this skill.
---

Short, direct instructions and exact commands.
```

Rules:
- Keep `description` to one short line (it is always in context).
- Keep the body lean and actionable—avoid filler or long examples to save tokens.
- Prefer exact commands/paths over prose.
