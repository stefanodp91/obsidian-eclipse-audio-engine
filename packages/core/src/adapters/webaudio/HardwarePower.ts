// The one rule that switches the audio hardware on and off.
//
// Four things have a say, and each used to call `suspend()` and `resume()` on
// the context by itself: the gesture that unlocks it, the host following its
// own lifecycle, mute, and the silence of every bus. Whoever spoke last won, so
// a tap, an unmute or a level coming back up switched on a hardware the host had
// asked to be off, and nobody switched it off again.
//
// Here they only state what they want. **The hardware is on when it is unlocked
// and nobody asks for it to be off**, and that sentence is checked again every
// time one of them changes its mind or the platform changes state by itself.

/** What the host asked for. `cues` is a suspension that wakes for a cue. */
export type HostHold = 'none' | 'cues' | 'all';

/** How long the hardware stays on after the last cue of a suspension that keeps
 *  them. A source ends on the audio clock, ahead of the speaker by the output
 *  latency: switching off at that instant would cut the end of the cue. */
const CUE_TAIL_MS = 250;

/** A command the platform has not carried out yet. */
interface Flight {
    readonly to: 'on' | 'off';
    /** Settles when the opposite command is given. A platform may never answer
     *  a `resume()` overtaken by a `suspend()`, or only at the next start, and
     *  whoever asked for it must not be left waiting. */
    readonly overtaken: Promise<void>;
    readonly overtake: () => void;
}

function flightTo(to: Flight['to']): Flight {
    let overtake = (): void => {};
    const overtaken = new Promise<void>((resolve) => (overtake = resolve));
    return { to, overtaken, overtake };
}

interface Reasons {
    unlocked: boolean;
    muted: boolean;
    dormant: boolean;
    hold: HostHold;
}

export class HardwarePower {
    private ctx: AudioContext | null = null;
    private readonly reasons: Reasons = {
        unlocked: false,
        muted: false,
        dormant: false,
        hold: 'none',
    };
    private cuesSounding = 0;
    private tail: ReturnType<typeof setTimeout> | null = null;
    /** The last command given, until the platform has carried it out. The state
     *  alone is not enough to decide the next one: while a `resume()` is in
     *  flight the context still says `suspended`, and a suspension that trusted
     *  it would do nothing and lose. */
    private flight: Flight | null = null;

    /** @param onOff called whenever the hardware has no reason to be on, so
     *  that whoever has a sound under way drops it instead of leaving it to be
     *  heard at the next resume. */
    constructor(private readonly onOff: () => void) {}

    get unlocked(): boolean {
        return this.reasons.unlocked;
    }
    get muted(): boolean {
        return this.reasons.muted;
    }
    get dormant(): boolean {
        return this.reasons.dormant;
    }
    get hold(): HostHold {
        return this.reasons.hold;
    }

    /** Whether a cue asked for now would be heard now. */
    get acceptsCues(): boolean {
        const { unlocked, muted, dormant, hold } = this.reasons;
        if (!unlocked || muted || dormant || hold === 'all') return false;
        // During an interruption the hardware is somebody else's, and a cue
        // would wait for its end. One that wakes the hardware by itself is worth
        // the try, being inside a gesture: if it is refused, it is given up.
        return hold === 'cues' || this.state !== 'interrupted';
    }

    attach(ctx: AudioContext): void {
        this.ctx = ctx;
        ctx.onstatechange = () => this.onPlatformChange();
        void this.apply();
    }

    detach(): void {
        if (this.ctx) this.ctx.onstatechange = null;
        this.ctx = null;
        this.flight?.overtake();
        this.flight = null;
        this.reasons.unlocked = false;
        this.clearTail();
    }

    /** Changes one or more reasons and applies the rule. Resolves when the
     *  platform has answered. */
    update(change: Partial<Reasons>): Promise<void> {
        Object.assign(this.reasons, change);
        return this.apply();
    }

    cueStarted(): void {
        this.cuesSounding += 1;
        this.clearTail();
        void this.apply();
    }

    cueEnded(): void {
        this.cuesSounding -= 1;
        if (this.cuesSounding > 0 || this.reasons.hold !== 'cues') return;
        this.clearTail();
        this.tail = setTimeout(() => {
            this.tail = null;
            void this.apply();
        }, CUE_TAIL_MS);
    }

    private get wanted(): boolean {
        const { unlocked, muted, dormant, hold } = this.reasons;
        if (!unlocked || muted || dormant || hold === 'all') return false;
        return hold === 'none' || this.cuesSounding > 0 || this.tail !== null;
    }

    /** iOS has a state the standard does not: `interrupted`, while a call or
     *  another application holds the audio session. */
    private get state(): AudioContextState | 'interrupted' | undefined {
        return this.ctx?.state;
    }

    private apply(): Promise<void> {
        // Before the unlock nothing can sound, and the context belongs to
        // whoever is trying to start it.
        if (!this.reasons.unlocked) return Promise.resolve();
        if (this.wanted) return this.command('on');
        this.clearTail();
        this.onOff();
        return this.command('off');
    }

    private async command(next: Flight['to']): Promise<void> {
        const ctx = this.ctx;
        if (!ctx || this.state === 'closed') return;
        const there = this.state === (next === 'on' ? 'running' : 'suspended');
        const reversing = this.flight !== null && this.flight.to !== next;
        if (there && !reversing) return;
        if (reversing) this.flight?.overtake();
        const mine = this.flight?.to === next ? this.flight : flightTo(next);
        this.flight = mine;
        try {
            // Called in this same turn, never after a wait: inside a gesture,
            // that is what makes the platform accept it.
            const answer = next === 'on' ? ctx.resume() : ctx.suspend();
            await Promise.race([answer, mine.overtaken]);
        } catch {
            /* refused off a gesture, or on a context that is going away */
        }
        if (this.flight === mine) this.flight = null;
        // Overtaken by a suspension and landed after it.
        if (next === 'on' && this.state === 'running' && !this.wanted) void this.apply();
    }

    /** The platform has just changed state, by command or on its own: a call
     *  that ended, for one. If it is not the state wanted, that one is asked
     *  for again. Only here, on a change that did happen: a platform that
     *  refuses changes nothing, and so is never asked in a loop. A command still
     *  unanswered does not count as asked: iOS can leave a `resume()` made during
     *  an interruption without an answer, and be suspended when it ends. */
    private onPlatformChange(): void {
        const wrong = this.wanted ? this.state === 'suspended' : this.state === 'running';
        if (wrong) void this.apply();
    }

    private clearTail(): void {
        if (this.tail) clearTimeout(this.tail);
        this.tail = null;
    }
}
