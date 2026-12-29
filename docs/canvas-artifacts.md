# Reports

A report is a page an agent makes for you to read: findings with headings, tables and links, laid out to be scanned. It
opens in its own window and stays with the space it belongs to, so you can come back to it days later. A space's canvas
is where you write; a report is something you're handed.

There are two ways to get one:

- **Ask in a comment.** Select text in a canvas, comment, and mention `@artifact`. It does the work and puts a link to the
  report in your canvas.
- **Run a skill that makes one.** See [Skills that make reports](#skills-that-make-reports).

Schedules don't need reports. A scheduled skill writes its result straight to the canvas of a new space; see
[Schedules](./user-guide.md#schedules).

## Ask in a comment

Select the passage you're unsure about, comment something like "@artifact what does the churn data say about this?", and
keep writing. When the report is ready it opens, and two links to it appear: in the comment thread, and under a
`## Reports` heading at the end of the document:

```markdown
## Reports

- [Q3 churn drivers](whim://artifact/space-1/comment-7) — 3 drivers
```

You can move that link anywhere in your text, or reword it. It keeps opening the latest report.

Each comment thread has one report. Ask again in the same thread to refresh it, or start a new thread for a separate one.

Any agent can do this: turn on **Publish a report when mentioned in a comment** under Settings → Agents.

## Open a report

- **In the canvas**, from the link in the document or in the comment.
- **In the Spaces tab**, from the chip on the space's card.
- **In the menu bar or tray menu**, under Reports, for spaces you haven't completed.
- **From a notification.** You get one when a report has something new and you aren't already looking at whim.

If a run should have made a report and didn't, the worker says "Completed without a report".

## Skills that make reports

Add these fields to the top of a skill's `SKILL.md`:

```yaml
---
name: Look for open questions
description: Finds questions still waiting on you and reports them.
canvas: true
space_mode: reuse
---
```

| Field | Values | Meaning |
|---|---|---|
| `canvas` | `true`, or the id of a [template](#give-a-skill-its-own-layout) | Running the skill makes a report. |
| `space_mode` | `reuse`, `new` | Refresh the same space each time, or start a new one. Skills with `canvas` reuse by default. |

When a space is reused, the agent reads the previous report first, updates it, and points out what changed. If you had
completed the space, it's reopened.

There's a complete example in [`examples/skills/look-for-open-questions/`](../examples/skills/look-for-open-questions).
Copy the folder into `.agents/skills/` in your workspace to try it.

**Older schedules.** In earlier versions of whim, a schedule could publish a report instead of writing to a canvas. Those
schedules still work the way they did. To switch one over, edit the schedule and choose **Put results on the canvas of a
new space instead**.

### Give a skill its own layout

Normally the agent writes the page itself. A skill can bring a template instead, so that the agent only supplies the
findings and every report looks the same:

```
.agents/skills/<skill>/canvas/
  canvas.json      describes the template
  template.html    the page, with {{tokens}}
```

```json
{
  "id": "open-questions",
  "displayName": "Open questions",
  "description": "Questions still waiting on you.",
  "template": "template.html",
  "data": {
    "headline": "One line that sums up the findings.",
    "groups": [{ "name": "Group heading.", "items": [{ "question": "What is being asked." }] }]
  }
}
```

Then name it in `SKILL.md` with `canvas: open-questions`.

`data` describes the values your template expects. The agent never sees the template file, so without this it has to
guess the names and the report comes out empty. Write what each value means, not an example of it, and stay under 8 KB.

The template language has two constructs:

- `{{token}}` puts in a value. `{{summary.count}}` works too. A value that's missing shows as nothing.
- `{{#list}}…{{/list}}` repeats for each item in a list. For anything else, it shows its content only when there is a
  value. Inside a list, `{{.}}` is the item itself, and values from outside are still available.

Every value is escaped, so text quoted from a message or an issue title can't change the page.

## Where reports are stored

```
<space folder>/reports/<report id>/
  manifest.json   title, status and the run it came from
  index.html      the report
  data.json       the findings, when a template was used
```

These are ordinary files, versioned with the rest of your workspace. A report can use style sheets, pictures and fonts
from its own folder. The limits are 5 MB for the page, 1 MB for its data and 512 KB for a template.

## Security

An agent writes these pages from material that may come from anywhere, so whim treats them as untrusted:

- **Nothing runs.** Scripts are blocked, and so is everything from the internet: images, fonts, style sheets and
  requests. Tags that could contact a site or change the page without a click are switched off when the report is shown.
- **It's kept apart.** Reports have their own address scheme (`whim-artifact://`) and browser session, in a sandboxed
  window without access to whim. Only the desktop app can open them.
- **Links** open in your browser, only when you click them, and only `http` and `https`. Reports can't start downloads.
- **Files** are checked before they're read or written. Nothing outside the space's folder can be published, not even
  through a link to another file.

Agents making a report may use the report tools without asking you, because that's what they were started for. Everything
else still needs your approval, or follows the [rules for schedules](./user-guide.md#schedules) when nobody is there. That
exception ends with the run.

## In the code

Reports use the canvas feature of the Copilot SDK: whim offers a canvas that agents open and publish to. That is a
different thing from the canvas you write in, so the code calls a report an *artifact*.

| File in `src/main/canvas/` | What it does |
|---|---|
| `canvas-policy.ts` | Decides which runs may make a report |
| `canvas-contract.ts` | The instructions that make an agent publish one |
| `canvas-launch.ts`, `canvas-session.ts` | Set up a run, and connect to the SDK |
| `sdk-canvas-provider.ts` | The built-in `whim-report` canvas |
| `skill-canvas-template.ts`, `skill-canvas-provider.ts` | Templates that come with a skill |
| `artifact-store.ts` | Files, limits and path checks |
| `artifact-protocol.ts`, `artifact-window.ts` | Show a report safely |
| `artifact-linkback.ts` | Puts the link in the document |
| `canvas-outcome.ts`, `canvas-notifier.ts` | What a run published, and whether to tell you |

Two decisions are worth knowing before you change this:

- The agent passes file paths, never the page itself. The SDK stores and replays everything passed to it, so whole
  documents would be saved and sent again on every reconnect.
- Report ids are checked, not cleaned up. Turning `Q&A` and `Q A` into the same id would let one report overwrite the
  other.
