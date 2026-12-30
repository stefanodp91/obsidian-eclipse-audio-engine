# Changelog

All notable changes to this repository are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-30

### Added

- `suspend({ keepCues: true })`, for a host that is stopped but still in front of someone, such as a
  pause menu. A cue wakes the hardware, sounds alone, and the hardware goes off again after it; the
  music and the held voices stay silent. `suspend()` without the option is a full suspension. The
  hardware waits for the output latency the platform declares before it goes off, or a phone with a
  slow output would cut the end of the cue.

### Changed

- A suspension lasts until `resume()`. `unlock()`, `setMuted(false)` and a level coming back up no
  longer switch on a hardware the host has suspended. A host that suspended and relied on a gesture
  to come back has to call `resume()`.
- A cue asked for while the hardware is off is skipped instead of being kept for the resume, and one
  that was sounding when it went off is dropped. A cue asked for while the hardware is starting is
  still heard, for up to a second: past that the platform has refused, and the cue is given up.

### Fixed

- The hardware could stay on with nobody asking for it: after a `suspend()` made while a `resume()`
  was in flight, and after a gesture, an unmute or a return from silence during a suspension. One rule
  now decides, and it is checked again when the platform changes state by itself. See
  `packages/core/wiki/engine-lifecycle.md`.
- An interruption on iOS (the `interrupted` state) is now part of the rule: `resume()` acts on it, a
  resume left unanswered during it is asked for again when it ends. A cue never ends an interruption;
  a gesture does, and after `unlock()` the click of a pause menu is heard again.
- A track overtaken by a newer request stayed decoded for good, 18-35 MB at a time: while it was still
  decoding, or while it was fading, or when a stop cut into the crossfade. It is now freed by the last
  change that needed it. See `packages/core/wiki/music-playback.md`.
- Asking for the playing track again while another was still decoding left the other one to take over.
  The last request now wins.
- A music track released while it was decoding was kept in memory when the decode ended.
- Cues asked for while the platform refused to start the hardware, with no suspension by the host, were
  all heard together at the next gesture.
- A track asked for again right after a `stop()` nobody waited for could stay silent until the next
  change: the stop, still under way, took its decoded buffer away, or stopped it after a change on the
  beat.
- A track asked for while muted had no voice after the unmute.
- A change without a fade, overtaken while the previous track was still stopping, started its own track
  anyway.

### Verified

- On 2026-12-30, in one host application, by a probe that reads the state of the context and the
  samples of the graph. Nobody judged it by ear.
  - Pixel 4 and Galaxy A25, development build: 19 checks out of 19 on each. In a pause menu the
    hardware goes off, a click is heard alone and at its full peak, and the hardware goes off again
    after it. Coming back from the background to a paused host does not switch it on.
  - iPhone 13, production build: 40 trips to the background, 20 s each. The context is `interrupted`
    there, stays silent on the return to a paused host, and all 36 resumes from it had the hardware
    on within 0.2 s. The clicks of the pause menu were checked on this phone too, with a build of the
    same day that did not have the wait for the output latency yet.
  - Memory: 16 MB of decoded music left after three quick changes of track, against 79 MB with
    0.1.1, in desktop Chrome. At an ordinary pace no difference was seen on a phone.
- By unit tests on a fake platform whose state changes land late.

### Known limitations

- Not tried on a phone: a call, an alarm or a voice assistant, music from another application, a
  Bluetooth output. What happens around a call is reasoned and tested on the fake platform.
- The current saved by a hardware that stays off was not measured: the phones were charging.
- A cue whose source has just ended when the host suspends can lose its end, even with `keepCues`: the
  wait for the output latency covers only the cues that end during the suspension. On an Android phone
  that is up to 0.3 s of sound, for example when the back button opens the pause menu.
- If iOS does not announce the end of an interruption, the audio stays off until the next `resume()`
  or `unlock()`.

## [0.2.0] - 2026-11-09

### Added

- A change of track on the beat. `music.play(id, path, { alignS, crossfadeMs })` waits for the next
  instant at which the playing track's position — time since its start, modulo its duration, on the
  `AudioContext` clock — crosses a multiple of `alignS` seconds (the loop seam counts as one), starts
  the new track there from the same position modulo its own duration, and runs the crossfade from
  that instant. Two tracks of the same length and tempo stay on the beat across the change. The
  position stands still while the context is suspended. The transport performs the change through
  a new optional `MusicTransport.playAligned(id, { after, alignS, fadeMs, loop, volume })`, which
  `WebAudioMusicTransport` implements by scheduling the start, both fades and the stop on the audio
  clock in one turn. A transport without it gets the ordinary crossfade; a grid that is not a finite
  positive number is ignored; with nothing playing the track starts at once from zero. While a
  change waits for its line, `music.stop()` and `music.duck()` reach the track still sounding, and
  an ordinary change fades it out. See `packages/core/wiki/music-playback.md`.

### Changed

- Each Web Audio music voice carries a second gain, at unity unless a change on the beat is fading
  it, so the change never fights a level or a duck. A `play` without `alignS` sounds as before; a
  host's own transport keeps compiling, since the new port member is optional.

### Verified

- By ear on 2026-11-09 on a Mac, in a Chromium browser, with the four 45 s chapter tracks of a host
  application (128 BPM, a 7.5 s chord cycle), through this release's packed tarball. The change landed
  on the line: measured on the audio clock, the outgoing track was at 30.000 s and the incoming one
  started there from 30.000 s. The fade length matters. A 150 ms fade on the line was heard as one
  continuous piece, and a 2 s one as a change. The reason, and the advice to keep the fade short, are
  in `packages/core/wiki/music-playback.md`.

### Known limitations

- Not yet heard on a phone. The scheduling runs on the audio clock on every platform, and unit tests
  cover it (line, offset, fades, stop, suspension, fallback). A phone's speaker is not part of what
  they test.

## [0.1.1] - 2026-09-22

### Fixed

- A stopped music track gives its decoded buffer back on iOS 26. WebKit never frees an
  `AudioBufferSourceNode` that is stopped and disconnected in the same turn, together with the buffer
  it points at: a host changing track at every screen leaked one decoded track per change, and on an
  iPhone 13 the web content process was killed after 60-71 changes of a 17.6 MB track. The music
  transport's `stop()` and the cue transport's `releaseHold()` now set the source's buffer to `null`
  before disconnecting it; the measurement is in `packages/core/wiki/music-playback.md`. The change is
  not audible by design: the buffer is dropped from a source that is already stopped. Verified on an
  iPhone 13 with iOS 26 on 2026-09-22 in a host application: thirty consecutive full sessions with the
  same stop behavior in place, against a kill at the eighteenth without it.

### Changed

- State in the release guide that a release must carry a runtime change. Documentation, comments and
  repository policy wait on `main` and ship with the next patch that changes behavior, so `main`
  ahead of the last tag is the normal state rather than a gap to close. This entry is itself
  documentation, and stays here by its own rule.

## [0.1.0] - 2026-09-08

### Added

- Initial release of `obsidian-eclipse-audio-engine`: the audio graph (music and cue buses behind a
  safety limiter at -4 dBFS), unlocking by gesture and by autostart where the platform allows it, a
  Web Audio music transport with a sample-exact loop, a Web Audio cue transport with one-shots and
  held voices, and an application layer that builds crossfade, ducking, bus levels and the dormant
  state once, so they behave identically on every host.
- `createAudioEngine({ fetchAsset, musicTransport, mutePreference, latencyHint, onError })`, with
  `latencyHint` defaulting to `'playback'`.
- `samples/audio-bench`: a brand-agnostic reference sample whose three sounds are generated from
  numeric definitions, and which reports what the platform is doing while the engine runs.
- Repository documentation: architecture, engine lifecycle, music playback and audio assets, plus
  two architecture decision records and a release procedure.

### Known limitations

- iOS behavior is exercised through a host application rather than by the sample, which has no
  Xcode project of its own.
- The cost of decoding music into a buffer is measured on one device and one host application: +4.2
  points of one core and +4.3% current in a paired ABBA comparison (n=2), and 18-35 MB of RAM per
  decoded track.

[Unreleased]: https://github.com/stefanodp91/obsidian-eclipse-audio-engine/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/stefanodp91/obsidian-eclipse-audio-engine/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/stefanodp91/obsidian-eclipse-audio-engine/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/stefanodp91/obsidian-eclipse-audio-engine/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/stefanodp91/obsidian-eclipse-audio-engine/releases/tag/v0.1.0
