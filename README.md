# Debrief

Paste a YouTube or Google Drive link to a playtest or gameplay video. Debrief returns review notes formatted for Discord, with a Copy button. You paste them into whatever channel or thread you like.

It runs on your own computer with your own Claude Code login:

1. Whisper transcribes your spoken commentary.
2. ffmpeg pulls frames from the video.
3. Claude watches the frames against what you said.

The note has these sections:

- **Summary**
- **Feedback**: prioritised 🔴 🟡 ⚪, with the change to make and why. Timestamps are links that jump to that moment on YouTube.
- **Intentions**: what the design is trying to achieve, as stated or shown in the video.
- **Notes**

If you add your team, each feedback item is assigned to the right person and @'s them. With Jira set up, 🔴 items become tickets in the backlog, and anything else is one click away. It also picks out key frames you can click to copy and paste into Discord as images.

```
## 🎬 Camp 3 combat pass
-# 12:04 · 6 feedback (2 🔴) · Watch

**Summary**
Camp 3 reads well, but archers vanish in fog and the stagger tell is too subtle.

### Feedback
- 🔴 0:18 **Archers invisible against fog** · *Art*
  - Raise the rim light on ranged enemies.
  - Why: You can't see them before they fire. (I2)
…
```

## Set up (once, about 10 minutes)

**1. Install the tools.** Windows (PowerShell):

```bash
winget install OpenJS.NodeJS.LTS Gyan.FFmpeg yt-dlp.yt-dlp
```

macOS:

```bash
brew install node ffmpeg yt-dlp whisper-cpp
```

Linux: install Node 20+ and `ffmpeg` with your package manager, then `python3 -m pip install -U yt-dlp`, and build whisper.cpp ([see below](#linux-building-whispercpp)).

**2. Install Claude Code** if you don't have it, then run `claude` once to log in:

```bash
npm i -g @anthropic-ai/claude-code
```

**3. Install Debrief:**

```bash
npm i -g github:nsmith-gd/reviewy
```

**4. Get Whisper and its model.** This downloads about 870 MB into `~/.debrief/whisper`. On Windows it also downloads whisper.cpp itself, using the GPU build if you have an NVIDIA card. If you already use Ballast, its Whisper install is picked up and you can skip this step.

```bash
debrief whisper install
```

On a laptop without a good GPU, a smaller model is much faster:

```bash
debrief whisper install --model small
```

Open a new terminal after installing, so it picks up the new commands.

## Use it

```bash
debrief
```

Your browser opens Debrief.

1. Paste a link.
2. Optionally, say what the review should focus on.
3. Press **Review**.

When it finishes, press **Copy** and paste into Discord. Keep the terminal window open while you use Debrief; closing it closes Debrief.

- A long review comes out as several messages, each under Discord's 2,000-character limit. Paste them in order. With Nitro, switch **Settings → Discord message size** to 4,000 to get fewer messages.
- Under **Settings → Names and terms**, add character names, places and mechanics, so Whisper and Claude spell them right.
- **Recent reviews** keeps your last reviews for 14 days.
- If anything isn't installed, the page says what's missing and the command to fix it.

### Assigning feedback to people

Open **Team** on the page and add each person:

- their Discord username;
- what they work on, in your own words, for example "combat, parry, enemy AI, weapon feel, balance". List anything that helps tell people apart.

During each review, Claude assigns every feedback item to whoever's description fits it best. When nothing clearly fits, the item stays unassigned. The note then @'s each person on their items, with a line at the top showing who has how many:

```
👥 @brett ×3 · @sam_art ×2 · 1 unassigned
…
- 🔴 0:18 **Archers invisible against fog** · *Art* → @sam_art
```

To change a pick, use the dropdowns under **Who's on what** above the note. The note updates straight away; copy it after you're happy.

Discord turns a pasted `@username` into a real ping when it can find that person in the server. For a ping that always works, also add their **user ID**. In Discord, turn on Settings → Advanced → Developer Mode, then right-click their name and choose Copy User ID.

### Jira tickets

1. Make an API token at [id.atlassian.com → Security → API tokens](https://id.atlassian.com/manage-profile/security/api-tokens).
2. Open **Settings → Jira** and fill in your Atlassian email and the token. The site and project are already set to `squido.atlassian.net` and `ZQ`; you can also paste a project link there.
3. Press **Test Jira**.

From then on:

- 🔴 items become tickets as soon as a review finishes. You can switch this off in Settings.
- Every other item has a **Create Jira** button under **Who's on what**.
- Tickets are created as you. Each is a Task in the project's backlog, never in a sprint, and gets the label `debrief`.
- The ticket title is the feedback headline. The description is the change, why it matters, and a link to that moment in the video. The item's key frame is attached.
- The ticket goes to the item's assignee. For that, give each team member their **Jira name or email** under Team.
- Reassigning an item in Debrief moves its ticket too.
- The ticket key appears in the Discord note as a link, next to the item.

Your token is saved only in `~/.debrief/config.json` on your computer, and is only ever sent to your `atlassian.net` site.

You can also review straight from the terminal; it prints the note:

```bash
debrief https://youtu.be/VIDEO_ID --context "first pass on camp 3"
```

### Which links work

- YouTube: public or unlisted videos.
- Google Drive: the file must be shared as **Anyone with the link**.

Timestamps only link back to the moment on YouTube. Drive notes show plain times.

For private YouTube videos, let yt-dlp use your browser's login (the cookies stay on your computer):

```bash
debrief config youtubeCookiesFromBrowser chrome
```

### If the notes miss what you said

Usually the recording has no commentary in it. Quest captures only include your voice if the microphone was on when recording started. To check, run:

```bash
debrief transcribe https://youtu.be/VIDEO_ID
```

It prints the audio levels, runs Whisper with and without voice detection, and says what's most likely wrong.

### Updating

```bash
npm i -g github:nsmith-gd/reviewy
```

**If you installed the older Discord-bot version**, remove its background worker *before* updating:

```bash
debrief service uninstall
```

If you've already updated, delete its start-at-login file by hand:

- **Windows:** `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Debrief worker.vbs`
- **macOS:** `~/Library/LaunchAgents/com.debrief.worker.plist`
- **Linux:** `~/.config/systemd/user/debrief-worker.service`

## Settings

Most of these are on the page under **Settings**. To change the rest, run `debrief config <key> <value>`, or `debrief config` to see them all. They live in `~/.debrief/config.json`.

| Key | Default | Meaning |
|---|---|---|
| `model` | `sonnet` | Claude model: `sonnet`, `opus` (slower, deeper) or `haiku` (fastest) |
| `messageLimit` | `2000` | Discord message size: `2000`, or `4000` with Nitro |
| `glossary` | `[]` | Names and terms to spell right |
| `jiraSite`, `jiraProject` | `squido.atlassian.net`, `ZQ` | Where tickets go |
| `jiraEmail`, `jiraToken` | `""` | Your Atlassian email and API token |
| `jiraAutoHigh` | `true` | Make tickets for 🔴 items as soon as a review finishes |
| `team` | `[]` | Who works on what, for assigning feedback: `[{"discord":"brett","id":"optional user ID","jira":"Brett Smith","about":"combat, enemy AI"}]`. Easiest to edit on the page. |
| `projectName` | `""` | Project name, given to Whisper and Claude as context |
| `frameBudget` | `60` | Frames Claude looks at per review (per chapter for long videos) |
| `longVideoMinutes` | `30` | Longer videos are reviewed in chapters, then merged |
| `whisperVad` | `true` | Voice detection before Whisper. Turn it off if it drops your speech under loud game audio. |
| `language` | `en` | Language you speak in the video |
| `cacheRetentionDays` | `14` | How long recent reviews are kept. Videos are deleted as soon as a review finishes. |
| `port` | `4747` | Port for the page (on this computer only) |
| `youtubeCookiesFromBrowser` | `""` | For private YouTube videos, e.g. `chrome` |
| `claudeProfiles` | your login | Several Claude Code logins, e.g. `[{"name":"work","configDir":"C:/Users/me/.claude-work"}]`. Debrief uses the one with the most room left. |
| `whisperDir` / `whisperCli` / `whisperModel`, `claudeBin`, `ytDlp` | found automatically | Full paths, if needed |

### Linux: building whisper.cpp

```bash
git clone --depth 1 https://github.com/ggml-org/whisper.cpp ~/.debrief/whisper/src
```

```bash
cd ~/.debrief/whisper/src && cmake -B build -DGGML_CUDA=ON && cmake --build build -j --config Release
```

Leave out `-DGGML_CUDA=ON` without an NVIDIA GPU. Debrief finds `whisper-cli` anywhere under `~/.debrief/whisper`. Then run `debrief whisper install` for the models.

## Privacy

- Videos, frames and transcripts stay on your computer. They're shared only with your own Claude account.
- The page is served on `127.0.0.1` only. It refuses requests from other machines and from other websites.
- Claude gets only the `Read` tool, limited to that review's frames folder, and no MCP servers. Text in a video that looks like instructions has nothing to act on.
- Downloads come only from YouTube and Google Drive, over https, and never from private or local addresses.
- Your Jira API token stays in `~/.debrief/config.json`. The page never shows it again, and it's only sent to an `atlassian.net` site.

## How it works

1. Download the video (yt-dlp for YouTube; Drive by file id).
2. Extract the audio from every track and transcribe it with whisper.cpp. Voice detection is used when installed, and the glossary primes the spelling.
3. Drop stock Whisper noise lines. Flag transcripts that loop, or that have almost no speech.
4. Pull frames, a third spread evenly and two thirds anchored on speech.
5. Run `claude -p` with a JSON schema and read-only access to the frames.
6. Snap each item's time to its frame.
7. Format the review as Discord messages.

Code map:

- `bin/debrief.mjs`: the command line
- `src/app.mjs` and `src/ui.html`: the page
- `src/pipeline/`: fetch, media, whisper, claude, prompt, schema, chapters, review
- `src/render/paste.mjs`: Discord formatting
- `src/render/markdown.mjs`: the saved `.md` copy

## Development

```bash
npm test
```

The tests need ffmpeg on PATH. Stand-ins for yt-dlp, whisper-cli and claude are in `testdata/`.
