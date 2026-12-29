# whim walkthrough

A clickable slide deck that introduces whim. Each slide has a small simulated version of the interface; nothing here talks
to the real app. It's built on [Reveal.js](https://revealjs.com/).

```bash
cd walkthrough
npm install
npm start      # http://localhost:4321
```

Move with `→` and `←`. `Esc` shows all slides, `S` opens the speaker notes and `?` lists the keys.

## Slides

1. What whim is
2. Setup: shortcut, workspace, GitHub sign-in
3. Creating a space
4. Built-in agents
5. Commenting to agents
6. Workers
7. Creating skills
8. Scheduling skills
9. Finishing things
10. Shortcuts

## Changing it

`index.html` holds the slides. Each `<div class="mockup" data-mockup="name">` loads `js/mockups/name.js`, listed in
`js/deck.js`. A mockup exports `init(element)`, which draws the widget from scratch every time its slide appears. Shared
parts are in `css/mockups.css`.

Keep names and steps the same as in the app and the [user guide](../docs/user-guide.md).

## Publishing

The deck is static, but it loads Reveal from `node_modules/`, so run `npm install` before you publish the folder.
