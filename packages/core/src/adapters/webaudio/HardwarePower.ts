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
 *  them, on top of the output latency. A source ends when the graph has rendered
 *  it, ahead of the speaker by that much: switching off at that instant would cut
 *  the end of the cue, or on a slow output all of it. */
const CUE_TAIL_MS = 250;

/** The latency is an estimate of the platform: past this it is not believed, or
 *  a wrong one would keep the hardware on. A Bluetooth speaker stays below. */
const MAX_OUTPUT_LATENCY_MS = 1000;

/** How long the platform has to start before it counts as refusing, answer or
 *  no answer: a browser leaves the call pending until a gesture, and says
 *  nothing. A cue waits this long at most, because one left waiting sounds
 *  whenever the platform changes its mind, together with all the others. */
const START_PATIENCE_MS = 1000;

/** A command the platform has not carried out yet. */
interface Flight {
    readonly to: 'on' | 'off';
    /** Settles when the opposite command is given. A platform may never answer
     *  a `resume()` overtaken by a `suspend()`, or only at the next start, and
     *  whoever asked for it must not be left waiting. */
    readonly overtaken: Promise<void>;
    readonly overtake: () => void;
    /** Calls made so far: only the last one speaks for the platform, an earlier
     *  one may have been turned down for not being inside a gesture. */
    calls: number;
    /** Runs while a start may still arrive in time for a cue. */
    patience: ReturnType<typeof setTimeout> | null;
}

function flightTo(to: Flight['to']): Flight {
    let overtake = (): void => {};
    const overtaken = new Promise<void>((resolve) => (overtake = resolve));
    return { to, overtaken, overtake, calls: 0, patience: null };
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
    /** A gesture made since the last change of state, not yet spent by a cue. */
    private gestured = false;

    /** @param onOff called whenever the hardware has no reason to be on, or the
     *  platform refuses to start it, so that whoever has a sound under way drops
     *  it instead of leaving it to be heard at the next resume. */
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
        if (this.state !== 'running' && this.startOverdue) return false;
        // During an interruption the hardware is somebody else's, and asking for
        // it back can end it: a cue must not take the sound away from a call or
        // an alarm. The exception is the sound of a gesture, where a cue is what
        // wakes the hardware: if it is refused, it is given up.
        return this.state !== 'interrupted' || (hold === 'cues' && this.gestured);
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
        this.land();
        this.reasons.unlocked = false;
        this.clearTail();
    }

    /** Changes one or more reasons and applies the rule. Resolves when the
     *  platform has answered. */
    update(change: Partial<Reasons>): Promise<void> {
        Object.assign(this.reasons, change);
        // Somebody spoke, maybe from inside a gesture: the platform gets a new
        // chance to start. Only once the one before is over, or a finger that
        // keeps tapping would keep every cue waiting.
        if (this.flight?.to === 'on' && this.startOverdue) this.bePatient(this.flight);
        return this.apply();
    }

    /** Somebody touched the application: the graph is unlocked, and even an
     *  interruption may be ended. */
    gesture(): Promise<void> {
        this.gestured = true;
        return this.update({ unlocked: true });
    }

    cueStarted(): void {
        this.gestured = false;
        this.cuesSounding += 1;
        this.clearTail();
        void this.apply();
    }

    /** A cue nobody will hear is still a request to start: the only trace of a
     *  gesture may be the sound of the button. Not during an interruption, where
     *  a start takes the hardware from somebody. */
    cueRefused(): void {
        if (this.wanted && this.state !== 'interrupted') void this.apply();
    }

    cueEnded(): void {
        this.cuesSounding -= 1;
        if (this.cuesSounding > 0 || this.reasons.hold !== 'cues') return;
        this.clearTail();
        this.waitTail(0);
    }

    /** The latency is read again when the time is up: just after a start the
     *  platform may not know it yet. */
    private waitTail(waited: number): void {
        const whole = CUE_TAIL_MS + this.outputLatencyMs;
        if (waited >= whole) {
            this.tail = null;
            void this.apply();
            return;
        }
        this.tail = setTimeout(() => this.waitTail(whole), whole - waited);
    }

    /** From the graph to the ear. A browser may not say, whatever its type does. */
    private get outputLatencyMs(): number {
        const said = ((this.ctx?.baseLatency || 0) + (this.ctx?.outputLatency || 0)) * 1000;
        return Math.min(said, MAX_OUTPUT_LATENCY_MS);
    }

    private get wanted(): boolean {
        const { unlocked, muted, dormant, hold } = this.reasons;
        if (!unlocked || muted || dormant || hold === 'all') return false;
        return hold === 'none' || this.cuesSounding > 0 || this.tail !== null;
    }

    /** A start asked for and not come, past the time a cue can wait for it. */
    private get startOverdue(): boolean {
        return this.flight?.to === 'on' && this.flight.patience === null;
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
        const reversing = this.flight !== null && this.flight.to !== next;
        if (this.isThere(next) && !reversing) return;
        const mine = this.flight?.to === next ? this.flight : this.depart(next);
        const call = (mine.calls += 1);
        let refused = false;
        try {
            // Called in this same turn, never after a wait: inside a gesture,
            // that is what makes the platform accept it.
            const answer = next === 'on' ? ctx.resume() : ctx.suspend();
            await Promise.race([answer, mine.overtaken]);
        } catch {
            refused = true; // off a gesture, or on a context that is going away
        }
        if (this.flight === mine && mine.calls === call) {
            // Answered without starting: it may still be on its way, and the
            // patience says for how long.
            if (refused || next === 'off' || this.isThere(next)) this.land();
            if (refused && next === 'on') this.onOff();
        }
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
        this.gestured = false;
        if (this.flight && this.isThere(this.flight.to)) this.land();
        const wrong = this.wanted ? this.state === 'suspended' : this.state === 'running';
        if (wrong) void this.apply();
    }

    private isThere(to: Flight['to']): boolean {
        return this.state === (to === 'on' ? 'running' : 'suspended');
    }

    private depart(to: Flight['to']): Flight {
        this.flight?.overtake();
        this.land();
        const flight = flightTo(to);
        this.flight = flight;
        if (to === 'on') this.bePatient(flight);
        return flight;
    }

    private land(): void {
        if (this.flight?.patience) clearTimeout(this.flight.patience);
        this.flight = null;
    }

    private bePatient(flight: Flight): void {
        if (flight.patience) clearTimeout(flight.patience);
        flight.patience = setTimeout(() => {
            flight.patience = null;
            this.onOff();
        }, START_PATIENCE_MS);
    }

    private clearTail(): void {
        if (this.tail) clearTimeout(this.tail);
        this.tail = null;
    }
}
