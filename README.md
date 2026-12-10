# Fan Pulse

Every fan knows the feeling when a game turns. Fan Pulse measures it.

Point your laptop camera at yourself, pick a game, and watch. Fan Pulse reads your pulse and breathing from the camera in real time with the [Presage SmartSpectra SDK](https://github.com/Presage-Security/SmartSpectra). When the game ends, it lines your heart rate up with ESPN's play-by-play and tells you which plays got you: the three that tied it, the pick-six, the goal in stoppage time, the strikeout with the bases loaded.

Built for the Presage SmartSpectra SDK Challenge.

## Sports

| Sport | Leagues |
|---|---|
| Basketball | Men's college (D1), women's college (D1), NBA, WNBA |
| Football | College (FBS), NFL |
| Hockey | NHL |
| Baseball | MLB |
| Soccer | Premier League, MLS, Champions League |

The pulse reading works for anything you watch. The league list is what Fan Pulse can match plays for, since that needs ESPN play-by-play with real-world timestamps. Adding a league ESPN covers is one line in `src/analysis.js`.

## What it does

**Game night (live)**
- Big live pulse readout with a beat indicator, breathing rate, and how far you are above or below your own normal for this game
- Rolling 15-minute pulse chart
- Pick the sport, then the game: today's full slate, plus Arkansas's schedule in the college leagues
- **Rooting for:** pick your side, so the score, the play feed, and the win odds read from your point of view
- Live score and play feed for the game you picked
- Camera picker: any camera the OS sees, including a phone running a webcam app over Wi-Fi
- **Start** button (or `T`), labeled for the sport (Tip-off, Kickoff, Puck drop, First pitch): tap it when you see the game start on your screen. Your TV or stream runs behind real time, and this one tap is how Fan Pulse learns by how much.
- **That one got me** button (or `Space`): mark a moment yourself

**Replay (after the game)**
- Your whole game as one pulse line, with periods, every scoring play (big ones like threes, touchdowns, homers and goals drawn taller), your marks, and your top spikes numbered
- **The plays that got you:** your five biggest jumps over your own baseline, each matched to the play that most likely caused it, with game clock, score, and the swing in win odds
- A nudge slider to fine-tune the TV delay if your start tap was off
- **Save share card:** a 1200x675 PNG of the night, sized for X or a newsletter

## How the matching works

1. Readings come off the SDK as timestamped pulse and breathing values. They get bucketed every 2 seconds and lightly smoothed. SmartSpectra's pulse model is rated for 40 to 110 bpm, so readings under 40 are dropped, and readings over 110 are capped and shown as "110+" instead of a number the model can't stand behind.
2. Your "normal" at any moment is the median of the previous 3 minutes, skipping the most recent 20 seconds so a spike can't raise its own bar.
3. A spike is a local peak at least 4 bpm over that normal. Peaks closer than 90 seconds count as one moment.
4. Every ESPN play carries a real-world timestamp. Fan Pulse shifts those by your TV delay (from the start tap) to get "when you saw it." Each sport's feed is read into the same play list first:
   - Basketball, hockey, baseball: ESPN's play list as is. Baseball sends every pitch, so pitches are skipped and the at-bat result counts.
   - Football: plays come out of ESPN's drives. Points come from how the score moved, because football plays don't carry a point value.
   - Soccer: ESPN timestamps only the key events (goals, cards, subs). Shots, saves, and near misses come from the commentary, which carries only the match clock, so each line is timed from its half's kickoff timestamp. Match clock seconds track real time inside a half, so this lands within a few seconds.
5. For each spike, plays from the previous 50 seconds compete. Scores, big win-probability swings, and sport-specific moments (turnovers and sacks, strikeouts and doubles, saves and red cards) score higher. Scores count for more in low-scoring sports. Plays about 10 seconds before the peak get the most weight, since your pulse lags what you see by a few seconds. Filler is ignored: substitutions, timeouts, faceoffs, pitch-by-pitch counts.

All of this lives in `src/analysis.js`, which has no dependencies and is covered by `npm test`.

## Setup

Requirements:
- Node.js 20 or newer
- A webcam
- Linux x64 or arm64 with glibc 2.35+ (Ubuntu 22.04+, Debian 12+, Fedora 36+), Windows x64, or macOS on Apple Silicon. Those are the platforms the SmartSpectra Node SDK supports. Developed and tested on Fedora 45.
- A SmartSpectra API key from [physiology.presagetech.com](https://physiology.presagetech.com/)

```bash
git clone https://github.com/mikeblythe/fan-pulse.git
cd fan-pulse
npm install            # pulls the SDK's native runtimes (a few hundred MB)
cp .env.example .env   # then paste your key after SMARTSPECTRA_API_KEY=
npm start
```

`npm test` runs the analysis tests. No camera or key needed.

## Watching from the couch (phone as camera)

The camera has to see one face, fairly close and evenly lit. A wide security camera across the room won't work. A phone on a small stand on the coffee table, 3 to 6 feet away and facing you, works well:

1. Install a phone-as-webcam app that shows up as a regular video device on your computer (DroidCam and Iriun are common ones), and connect it over Wi-Fi.
2. In Fan Pulse, pick the phone in the **Camera** dropdown before you hit Start. The choice is remembered.
3. Keep a lamp on. If the TV is the main light on your face, its flicker hurts the reading.

The SDK measures exactly one face per camera. If a second person leans into frame, it pauses until there's one face again.

## Using it on game night

1. Sit where your face is evenly lit and the camera can see you straight on. Lamps behind you hurt the signal.
2. Pick the sport, the game, and who you're rooting for, then hit **Start watching** a few minutes before the start so Fan Pulse can learn your normal.
3. Tap the start button (**Tip-off!**, **Kickoff!**, **Puck drop!**, **First pitch!**) the moment you see the game begin.
4. Watch the game. Hit **Space** whenever something gets you.
5. Hit **Stop** when it's over. The Replay tab opens with your breakdown.

## Consent and data handling

- **Consent:** Fan Pulse shows a plain-language consent screen before the camera can start. The camera runs only while you are on "Start watching." The app asks the OS for video only and never requests the microphone. It's meant to be pointed at yourself, or at someone who has agreed to it. It does nothing covert.
- **Adults only (18+):** Presage's Terms of Service don't allow the SmartSpectra SDK to be used with anyone under 18, so Fan Pulse is for adults only. The consent screen says so, and kids should stay out of frame while it's reading.
- **Video:** frames are processed on-device by the SmartSpectra SDK. Fan Pulse never saves or uploads video.
- **What is stored:** for each game, one JSON file in your app data folder (`~/.config/fan-pulse/sessions/` on Linux) holding timestamps, pulse, pulse confidence, breathing rate, your start tap, your marks, the sport, and the game id. The path is shown in the Replay tab.
- **Retention and deletion:** files stay until you delete them. **Delete this game** in the Replay tab removes the file. Deleting the folder removes everything.
- **Sharing:** nothing is shared automatically. The share card is saved only where you choose.
- **Network:** the SmartSpectra SDK contacts Presage's servers to authenticate your API key. **SDK telemetry is turned off** (`enableTelemetry: false`). With telemetry on, the SDK would send aggregate session summaries and device diagnostics, but never video or vitals values. Fan Pulse also requests public scoreboard and play-by-play JSON from ESPN (`site.api.espn.com`). No vitals are ever sent to ESPN or anyone else.
- **AI services:** none. Fan Pulse doesn't use the SDK's LLM Insights feature or any other AI service.
- **Not medical:** these are camera-based estimates for entertainment. Fan Pulse makes no health claims and shouldn't be used for any medical decision.

## Project layout

```
main.js            Electron main: window, camera permission (video only), SmartSpectra IPC, ESPN, session files
src/preload.js     Bridge: SmartSpectra's preload plus the small fanPulse API
src/renderer.js    UI: live readout, game sync, replay breakdown
src/analysis.js    Baselines, spike detection, play matching (pure functions)
src/card.js        Share card renderer
test/              node:test suite for the analysis
```

## Known limits

- Heart rate is estimated from video, so motion, low light, and turning away all cost signal. The signal indicator shows when the SDK is locked on.
- The pulse model is rated for 40 to 110 bpm. A really tense finish can go past that, and Fan Pulse shows those moments as 110+.
- One person per camera, per the SDK.
- ESPN timestamps are close but not exact. The start tap plus the nudge slider usually line things up within a few seconds.
- Soccer commentary times are estimated from the match clock (see How the matching works). Goals and cards use ESPN's real timestamps.
- Win odds come from ESPN where it publishes them (basketball, football, MLB). NHL and soccer games are matched on the plays alone.
- Play matching covers the leagues in the Sports table. Any other game can still be recorded as a free watch, pulse only.
