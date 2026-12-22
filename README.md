# Claude Hub

All your Claude Code sessions in one local page: http://localhost:8888

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot-light.png" alt="Claude Hub: sessions listed on the left, and an open chat where Claude is asking permission to run the tests">
</picture>

Python standard library only; nothing to install. It uses your existing `claude` login.

    systemctl --user start claude-hub      # start (also: stop, restart, status)
    systemctl --user enable claude-hub     # start automatically when you log in
    journalctl --user -u claude-hub        # log

Without systemd: `python3 server.py`. Set `CLAUDE_HUB_PORT` to use another port.

## Themes

Open **Appearance** at the bottom of the sidebar. Choose one of six themes in light or dark, or set your own
colours for buttons and links, background, sidebar, text and your messages. Your choice is saved in the browser.

<img src="docs/appearance.png" alt="The Appearance panel with custom colours applied to the page">

## How it works

- The list and history come from `~/.claude/projects`, which Claude Code writes itself. The hub never edits those files.
- Sending a message runs `claude -p` for that session in its own folder, so a chat started here can be
  resumed in a terminal and the other way round.
- One session is never driven from two places. While it is open in a terminal you can watch it live here,
  or send to a separate copy.
- An idle chat's process closes after 30 minutes. Sending a message reopens it.
- It listens on 127.0.0.1 only and refuses requests from other websites. Anyone who can use this
  computer's localhost can use it, so don't forward the port.

## Files

- `server.py`: session index, transcript parser, Claude processes, HTTP
- `static/`: the page. `theme.js` has the themes. `static/vendor/` holds marked 18.4.4, DOMPurify 3.5.2 and highlight.js 11.13.0
- `claude-hub.service`: the systemd user service
- `docs/`: screenshots, taken with made-up sessions
