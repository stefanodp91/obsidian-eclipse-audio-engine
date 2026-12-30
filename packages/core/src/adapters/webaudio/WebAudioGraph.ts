// The Web Audio graph: the plumbing everything else hangs off.
//
//   master → limiter → destination
//   musicBus → master
//   cueBus   → master
//   heldBus  → cueBus
//
// It owns the AudioContext, including the two ways it can be started: a user
// gesture, and — where the platform allows it — no gesture at all. When it is on
// and when it is off is one rule, in `HardwarePower`.

import { HardwarePower } from './HardwarePower';

/** Ceiling of the safety limiter, in dB below full scale.
 *
 *  **Below it nothing is touched**: this is a net, not a compressor that
 *  colors the mix. It exists because Web Audio does not clamp — it passes
 *  floats through and the platform clips at the final conversion, which sounds
 *  like a rasp and is invisible to every measurement made on the files. A mix
 *  of one music track and two normalized cues reaches full scale easily: cues
 *  mastered at -3 dBFS are 0.708 linear apiece. */
const LIMITER_CEILING_DB = -4;

/** Time constant of the ramps that close and open the music and the held voices
 *  around a suspension that keeps the cues. */
const GATE_S = 0.02;

export class WebAudioGraph {
    /** How much buffer to ask the platform for.
     *
     *  **`'interactive'` is the browser's default and the most fragile one**:
     *  the smallest buffer the hardware accepts, chosen to get a sound out as
     *  early as possible. On a phone that is also drawing a 3D scene, that
     *  margin is the first thing to go, and the symptom is tiny scratches that
     *  no measurement made on the file can explain.
     *
     *  `'balanced'` looked like the right compromise — an application has two
     *  jobs on the same graph, music that is in no hurry and a cue that has to
     *  land on the frame — and it **was not enough**: on a Pixel 9 Pro, tiny
     *  scratches remained. So the starting point is `'playback'`, the widest
     *  margin, and cue responsiveness becomes something to verify rather than
     *  to assume. A host that lives on promptness can go back knowing what it
     *  is trading away. */
    constructor(private readonly latencyHint: AudioContextLatencyCategory = 'playback') {}

    ctx: AudioContext | null = null;
    master: GainNode | null = null;
    limiter: DynamicsCompressorNode | null = null;
    musicBus: GainNode | null = null;
    cueBus: GainNode | null = null;
    /** The held voices, on their way to the cue bus. Apart, so that they can be
     *  silent while a cue sounds. */
    heldBus: GainNode | null = null;

    /** Called when the hardware goes off: whoever has a one-shot under way drops
     *  it, or its tail would sound at the next resume. */
    onSilenced: () => void = () => {};

    private readonly power = new HardwarePower(() => this.onSilenced());
    /** True while the music and the held voices are closed off. */
    private gated = false;

    get isUnlocked(): boolean {
        return this.power.unlocked;
    }

    get isMuted(): boolean {
        return this.power.muted;
    }

    /** True when the hardware is asleep because every bus is at zero. Off
     *  because **there is nothing to hear**, which is a different thing from
     *  being muted: mute is a choice made by whoever is listening, this is a
     *  consequence of the levels. Keeping them apart is what lets `status()`
     *  say "not muted, but not audible either". */
    get isDormant(): boolean {
        return this.power.dormant;
    }

    /** Whether a one-shot asked for now would be heard now. When it would not,
     *  it must not be started: a source started on a suspended context waits
     *  there, and at the resume all of them sound at once. */
    get acceptsCues(): boolean {
        return this.power.acceptsCues;
    }

    /** True during a suspension that keeps the cues. */
    get isHeldForCues(): boolean {
        return this.power.hold === 'cues';
    }

    /** Puts the hardware to sleep, or wakes it, without touching mute.
     *
     *  **Why a gain of zero is not enough.** An open audio session costs power
     *  even in silence — on Android roughly 1.25 mAh/min of HAL session — so
     *  "every level at zero" and "audio off" are two different states, and only
     *  the second one gives the battery back. A host that forgets it never
     *  finds out: the application is correctly silent and draws power all the
     *  same. This is exactly the kind of thing a library has to do on its
     *  own. */
    setDormant(dormant: boolean): void {
        if (this.power.dormant === dormant) return;
        void this.power.update({ dormant });
    }

    /** Builds the context on the assumption a gesture has happened. */
    ensure(): AudioContext | null {
        if (!this.power.unlocked) return null;
        return this.ctx ?? this.build();
    }

    /** Marks the graph unlocked and builds it. Idempotent. It does not lift a
     *  suspension: a tap while the host is suspended leaves the hardware off. */
    unlock(): AudioContext | null {
        const ctx = this.ctx ?? this.build();
        void this.power.update({ unlocked: true });
        return ctx;
    }

    /** Tries to start with no gesture at all, and tells the truth about it.
     *
     *  A context built where autoplay is allowed comes back `running`; where it
     *  is forbidden it comes back `suspended`, and some engines will still let
     *  a bare `resume()` through. Both are tried, in that order. On failure the
     *  graph stays locked — it does not pretend — and the suspended context is
     *  kept, because a later gesture then finds it already built instead of
     *  building it while the finger is still down. */
    async tryAutoStart(): Promise<boolean> {
        if (this.power.unlocked) return true;
        if (this.power.muted) return false;
        const ctx = this.ctx ?? this.build();
        if (!ctx) return false;
        if (ctx.state !== 'running') {
            try {
                await ctx.resume();
            } catch {
                return false;
            }
        }
        if ((ctx.state as AudioContextState) !== 'running') return false;
        void this.power.update({ unlocked: true });
        return true;
    }

    setMuted(muted: boolean): void {
        if (this.master && this.ctx) {
            const t = this.ctx.currentTime;
            this.master.gain.cancelScheduledValues(t);
            this.master.gain.setTargetAtTime(muted ? 0 : 1, t, 0.02);
        }
        // Muting suspends the hardware rather than only zeroing a gain: a live
        // session costs power at any volume, and "silent but still draining"
        // is the shape of battery bug nobody reports.
        void this.power.update({ muted });
    }

    /** Off until `resume()`, whatever else changes. With `keepCues` it wakes for
     *  a one-shot and goes off again when it has ended; the music and the held
     *  voices stay silent in between. */
    async suspend(options?: { keepCues?: boolean }): Promise<void> {
        const keepCues = options?.keepCues === true;
        if (keepCues) this.gate(true);
        await this.power.update({ hold: keepCues ? 'cues' : 'all' });
    }

    async resume(): Promise<void> {
        this.gate(false);
        await this.power.update({ hold: 'none' });
        // A start without a gesture may still be waiting for the platform to
        // allow it, and it is that call that will unlock the graph. Asking again
        // is what lets it through once the page has been touched.
        if (!this.isUnlocked && !this.isMuted) await this.ctx?.resume().catch(() => {});
    }

    /** A one-shot is about to start: the hardware may have to wake for it. */
    cueStarted(): void {
        // On a clock that stands still the closing ramp has not run. It has to
        // be closed already when the hardware comes on, not on its way there.
        if (this.gated && this.ctx?.state !== 'running') this.closeAtOnce();
        this.power.cueStarted();
    }

    cueEnded(): void {
        this.power.cueEnded();
    }

    async dispose(): Promise<void> {
        const ctx = this.ctx;
        this.ctx = null;
        this.master = this.limiter = null;
        this.musicBus = this.cueBus = this.heldBus = null;
        this.power.detach();
        try {
            await ctx?.close();
        } catch {
            /* already gone */
        }
    }

    private gate(closed: boolean): void {
        if (this.gated === closed) return;
        this.gated = closed;
        const t = this.ctx?.currentTime ?? 0;
        for (const bus of [this.musicBus, this.heldBus]) {
            bus?.gain.cancelScheduledValues(t);
            bus?.gain.setTargetAtTime(closed ? 0 : 1, t, GATE_S);
        }
    }

    private closeAtOnce(): void {
        const t = this.ctx?.currentTime ?? 0;
        for (const bus of [this.musicBus, this.heldBus]) {
            bus?.gain.cancelScheduledValues(t);
            bus?.gain.setValueAtTime(0, t);
        }
    }

    private build(): AudioContext | null {
        try {
            const ctx = new AudioContext({ latencyHint: this.latencyHint });
            this.ctx = ctx;

            this.limiter = ctx.createDynamicsCompressor();
            this.limiter.threshold.value = LIMITER_CEILING_DB;
            this.limiter.knee.value = 0;
            this.limiter.ratio.value = 20;
            this.limiter.attack.value = 0.002;
            this.limiter.release.value = 0.15;
            this.limiter.connect(ctx.destination);

            this.master = ctx.createGain();
            this.master.gain.value = this.power.muted ? 0 : 1;
            this.master.connect(this.limiter);

            this.musicBus = ctx.createGain();
            this.musicBus.gain.value = this.gated ? 0 : 1;
            this.musicBus.connect(this.master);

            this.cueBus = ctx.createGain();
            this.cueBus.gain.value = 1;
            this.cueBus.connect(this.master);

            this.heldBus = ctx.createGain();
            this.heldBus.gain.value = this.gated ? 0 : 1;
            this.heldBus.connect(this.cueBus);
        } catch {
            this.ctx = null;
            return null;
        }
        this.power.attach(this.ctx);
        return this.ctx;
    }
}
