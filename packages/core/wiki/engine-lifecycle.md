# Engine lifecycle

The engine owns the audio hardware session. A host drives it with five calls — `unlock`,
`tryAutoStart`, `setMuted`, `suspend`, `resume` — and disposes it once.

```mermaid
stateDiagram-v2
    [*] --> Locked: createAudioEngine()
    Locked --> Running: unlock() after a gesture
    Locked --> Running: tryAutoStart() where the platform allows it
    Locked --> Locked: tryAutoStart() refused
    Running --> Muted: setMuted(true)
    Muted --> Running: setMuted(false)
    Running --> Dormant: every bus at zero for 1.2 s
    Dormant --> Running: any bus above zero
    Running --> Suspended: suspend() when the application leaves the front
    Suspended --> Running: resume()
    Suspended --> Suspended: a gesture, an unmute, a level coming back up
    Running --> [*]: dispose()
```

## One rule for the hardware

**The hardware is on when it is unlocked and nobody asks for it to be off.** Three things can ask,
and each one is recorded apart: the host's suspension, mute, and the silence of every bus. Lifting
one does not switch on what another keeps off.

| who asks | with | until |
| --- | --- | --- |
| the host | `suspend()` | `resume()` |
| the listener | `setMuted(true)` | `setMuted(false)` |
| the levels | both buses at zero for 1.2 s | a bus above zero |

The rule replaced four places that each called the context by themselves, where the last one to
speak won. Measured in desktop Chrome on 2026-12-30, on 0.1.1 and on 0.2.0 alike, starting from a
suspended engine: a later `unlock()`, a return from silence and a `suspend()` made right after a
`resume()` each left the hardware running, and nothing switched it off again.

Two details make it hold on a real platform, and both live in `HardwarePower`:

- the context's `state` is late. While a `resume()` is in flight it still reads `suspended`, so a
  suspension that trusted it would do nothing. The last command given is remembered until the
  platform has carried it out. A `resume()` overtaken this way is answered at once: Chrome would
  leave it waiting until the next start;
- the platform changes state by itself, when a phone call ends for one. The rule is checked again on
  every `statechange`.

### An interruption

While a phone call or another application holds the audio session, and while the host is in the
background, iOS puts the context in `interrupted`, a state the standard does not have. The rule reads
it as a hardware that is not on:

- `resume()` acts on it as on a suspension;
- the call may be left without an answer, and the context may be `suspended` when the interruption
  ends. So on a `statechange` the rule is applied again even with a command still unanswered;
- **a cue never asks for the hardware back**, and is skipped. In WebKit a `resume()` that is let
  through during an interruption makes the session play again, which ends the interruption: a sound of
  the application would silence an alarm or a voice assistant. Only `resume()`, from a host back in
  front, and `unlock()`, from a gesture, may do that;
- during a suspension that keeps the cues, the hardware wakes for a cue and not for the gesture, so
  there one cue after each `unlock()` may ask for it. A host that wants the clicks of its pause menu
  back after a call has to call `unlock()` at every tap.

The background is measured: on an iPhone 13, on 2026-12-30, all 36 calls to `resume()` made from
`interrupted` after a return to the front had the hardware on within 0.2 s. The rest is covered by
tests on a fake platform. **A call, an alarm and another application are not measured on a device
yet.**

## Starting

Two entry points exist because two platform policies exist, and a host that knows only the first
ships an application that boots silent on a phone without anyone noticing.

- `unlock()` is for a user gesture. It is idempotent and cheap after the first call, so a host can
  wire it to every handler it owns without reasoning about which one fires first. It does not lift a
  suspension: a tap while the host is suspended leaves the hardware off.
- `tryAutoStart()` attempts to start with no gesture at all and returns whether it worked. Browsers
  refuse; a Capacitor WebView allows it, because Capacitor turns the gesture requirement off. It
  returns a boolean instead of throwing so that the gesture path stays a fallback rather than a
  workaround.

The boot sequence a host should copy is: try `tryAutoStart()`, and if it returns false, register a
one-shot gesture handler that calls `unlock()`. On a refusal the graph stays locked and does not
pretend otherwise, but the suspended context is kept: a later gesture then finds it already built
instead of building it while the finger is still down.

## Muting and the dormant state

These are two different states and only the second one returns power.

- **Muted** is a listener's choice. It is persisted through the `MutePreference` port, and it
  suspends the hardware rather than only zeroing a gain.
- **Dormant** is a consequence of the levels: when both bus levels reach zero, there is nothing to
  hear, and after 1.2 s the context is suspended. Waking is immediate; sleeping is deferred, because
  a level that crosses zero while a slider is dragged must not suspend and reopen the context — that
  traffic is audible. `status()` distinguishes the two, so a host can report "not muted, and not
  audible either".

The reason the library does this rather than leaving it to the host: an open audio session draws
current at any volume — about 1.25 mAh per minute of session on Android — so "every level at zero"
and "audio off" are different states, and a host that does not know it ships an application that is
correctly silent and drains the battery anyway. Nobody reports that defect, because there is nothing
to hear and nothing to see.

## Following the application

`suspend()` and `resume()` follow the host application's lifecycle: they release and reacquire the
hardware when the application leaves and returns to the front. A resume refused outside a gesture is
not treated as an error.

**What was asked for while the hardware was off is not played when it comes back.** A source started
on a suspended context waits on its stopped clock, and on resume every one of them sounds in the same
instant: five cues asked for during a suspension peaked at 2.08 against 0.42 for one, in an offline
render of 2026-12-30, far above the limiter's ceiling. So a cue asked for while the hardware is off is
skipped, as one that was never warmed is, and one that was sounding when it went off is dropped
instead of keeping its tail for later. The one exception is the moment the hardware takes to start: a
cue asked for then is heard, or the first tap of every session would be silent.

**That moment lasts one second.** The platform can also stop the hardware by itself and refuse to
start it again without a gesture, and nobody has asked for it to be off then. Some platforms turn the
call down, some answer without starting, some leave it pending and say nothing. Cues used to be
accepted all that time and to wait: twelve of them over 3.6 s all sounded at the next tap. So a cue
waits at most a second, or until the platform turns the call down, and from there on the ones asked
for are skipped. A skipped cue still asks the platform to start, and a gesture that reaches `unlock()`
once the second is over opens a new one, so the sound of that tap is heard. Music and held voices
are not cues: they stay where they were and go on from there.

A host can be stopped and still have someone in front of it: a pause menu has buttons, and buttons
click. `suspend({ keepCues: true })` is for that. A cue wakes the hardware, sounds, and the hardware
goes off again after the last one; the music and the held voices are closed off in between, so nothing
else is heard. A cue the platform does not let sound within a second is given up. Mute and silence
still win: neither wakes for a cue. Calling `suspend()` again passes from one kind to the other.

"After the last one" is not when its source ends. That is when the graph has rendered it, and the
speaker is behind by `baseLatency` plus `outputLatency`: 15 ms on one iPhone, 293 ms on one Android
phone, as they declared them on 2026-12-30. So the hardware stays on for that long, and a quarter of a
second more. The latency is read again when the time is up, because it may not be known right after a
start, and it is not believed past a second.

`dispose()` releases every decoded buffer, stops pending ramps, and closes the context. Ramps in
flight are invalidated by generation rather than cancelled individually, so a fade whose track was
replaced mid-flight stops writing volumes for a track nobody is listening to.

## Error reporting

Every failure inside a transport is reported through the `AudioErrorSink` passed to
`createAudioEngine`, never swallowed in a bare `catch`. The default sink does nothing, and a host
that leaves it that way has chosen not to know: an audio defect that only makes the application
quieter is exactly the kind that ships.
