// These tests hold two claims about the audio hardware.
//
// **It is on only while nobody asks for it to be off.** The host's suspension,
// mute and the silence of every bus are three separate reasons, and lifting one
// of them must not switch on what another is keeping off.
//
// **What was asked for while it was off is not played when it comes back.** A
// cue started on a suspended context waits there, and on resume every one of
// them sounds in the same instant.
//
// The engine is the real one, from the factory down; only the platform is fake.
// Its context is deliberately awkward: state changes land later than the call,
// and a `suspend()` made while a `resume()` is still in flight loses to it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAudioEngine } from '../../api';
import { inMemoryMutePreference } from '../memory/mutePreference';
import type { AudioEngine } from '../../ports/driving';

/** How long the fake platform takes to start or stop the hardware. */
const SWITCH_MS = 40;
/** How long a ramp set on a stopped clock takes to land once it runs again. */
const RAMP_MS = 60;
/** A finger that keeps tapping. */
const TAP_MS = 300;
/** Long enough for the hardware to go off once the last cue has ended. */
const SETTLED_MS = 1000;

/** A value set at once is there at once. A ramp needs the clock: set while it
 *  stands still, it lands only after the hardware has been on for a while. */
class FakeParam {
    value = 1;
    private ramp: number | null = null;
    constructor(private readonly ctx: FakeContext) {}
    cancelScheduledValues(): void {
        this.ramp = null;
    }
    setValueAtTime(v: number): void {
        this.value = v;
    }
    setTargetAtTime(v: number): void {
        if (this.ctx.state === 'running') this.value = v;
        else this.ramp = v;
    }
    linearRampToValueAtTime(v: number): void {
        this.setTargetAtTime(v);
    }
    land(): void {
        if (this.ramp !== null) this.value = this.ramp;
        this.ramp = null;
    }
}

class FakeNode {
    readonly outputs: FakeNode[] = [];
    connect(node: FakeNode): void {
        this.outputs.push(node);
    }
    disconnect(): void {
        this.outputs.length = 0;
    }
}

class FakeGain extends FakeNode {
    readonly gain: FakeParam;
    constructor(ctx: FakeContext) {
        super();
        this.gain = new FakeParam(ctx);
    }
}

class FakeSource extends FakeNode {
    buffer: { path: string; duration: number } | null = null;
    loop = false;
    started = false;
    onended: (() => void) | null = null;
    constructor(private readonly ctx: FakeContext) {
        super();
    }
    start(): void {
        this.started = true;
        this.ctx.sources.push(this);
        this.ctx.listen();
    }
    stop(): void {
        this.started = false;
    }
    /** Whether anything between here and the speaker holds it at zero. */
    get audible(): boolean {
        let node: FakeNode | undefined = this;
        while (node) {
            if (node instanceof FakeGain && node.gain.value === 0) return false;
            if (node === this.ctx.destination) return true;
            node = node.outputs[0];
        }
        return false;
    }
}

type State = 'suspended' | 'running' | 'interrupted' | 'closed';

class FakeContext {
    static last: FakeContext;
    /** A platform that takes the call and never starts. */
    static refuses = false;
    /** A platform that turns the call down out loud, as one off a gesture. */
    static rejects = false;
    /** A platform that leaves the call unanswered until a gesture, as a browser
     *  does: the promise settles when a later `resume()` is let through. */
    static waits = false;
    /** A platform where a `suspend()` does overtake a `resume()` in flight, and
     *  leaves its promise unanswered until the next start. Chrome does. */
    static strands = false;
    static startMs = SWITCH_MS;
    /** From the graph to the ear, in seconds. A browser may not say. */
    baseLatency: number | undefined;
    outputLatency: number | undefined;
    /** How many times it was asked to start. */
    asks = 0;
    /** And to stop. */
    stops = 0;
    private readonly gains: FakeGain[] = [];
    state: State = 'suspended';
    currentTime = 0;
    readonly destination = new FakeNode();
    readonly sources: FakeSource[] = [];
    /** One entry per time a one-shot was actually heard. */
    readonly heard: string[] = [];
    onstatechange: (() => void) | null = null;
    private resuming = false;
    private readonly unanswered: Array<() => void> = [];
    constructor() {
        FakeContext.last = this;
    }
    become(state: State): void {
        if (this.state === state) return;
        this.state = state;
        this.onstatechange?.();
        this.listen();
        if (state === 'running') {
            setTimeout(() => this.gains.forEach((node) => node.gain.land()), RAMP_MS);
        }
    }
    async resume(): Promise<void> {
        this.asks += 1;
        if (FakeContext.rejects) throw new Error('not allowed');
        if (FakeContext.waits) return new Promise((r) => this.unanswered.push(r));
        if (FakeContext.refuses || this.state === 'running') return;
        this.resuming = true;
        await new Promise((r) => setTimeout(r, FakeContext.startMs));
        if (FakeContext.strands && !this.resuming) {
            return new Promise((r) => this.unanswered.push(r));
        }
        this.resuming = false;
        this.become('running');
        for (const answer of this.unanswered.splice(0)) answer();
    }
    async suspend(): Promise<void> {
        this.stops += 1;
        // WebKit answers when the interruption ends, and until then is still in it.
        if (this.state === 'interrupted') return new Promise((r) => this.unanswered.push(r));
        if (FakeContext.strands) this.resuming = false;
        if (this.resuming || this.state === 'suspended') return;
        await new Promise((r) => setTimeout(r, SWITCH_MS));
        this.become('suspended');
    }
    async close(): Promise<void> {
        this.become('closed');
    }
    /** Plays whatever is waiting, if the hardware is on. */
    listen(): void {
        if (this.state !== 'running') return;
        for (const source of this.sources) {
            const buffer = source.buffer;
            if (source.loop || !source.started || !buffer) continue;
            source.started = false;
            if (source.audible) this.heard.push(buffer.path);
            setTimeout(() => source.onended?.(), buffer.duration * 1000);
        }
    }
    createGain(): FakeGain {
        const node = new FakeGain(this);
        this.gains.push(node);
        return node;
    }
    createDynamicsCompressor(): FakeNode {
        const param = () => new FakeParam(this);
        return Object.assign(new FakeNode(), {
            threshold: param(),
            knee: param(),
            ratio: param(),
            attack: param(),
            release: param(),
        });
    }
    createStereoPanner(): FakeNode {
        return Object.assign(new FakeNode(), { pan: new FakeParam(this) });
    }
    createBufferSource(): FakeSource {
        return new FakeSource(this);
    }
    async decodeAudioData(bytes: ArrayBuffer): Promise<{ path: string; duration: number }> {
        return { path: new TextDecoder().decode(bytes), duration: 0.2 };
    }
}

const pass = (ms = SETTLED_MS) => vi.advanceTimersByTimeAsync(ms);
const click = (engine: AudioEngine, times = 1) => {
    for (let i = 0; i < times; i += 1) engine.cues.play('click');
};
/** What a button does: the gesture, and its sound. */
const tap = (engine: AudioEngine) => {
    engine.unlock();
    click(engine);
};
const music = () => FakeContext.last.sources.find((s) => s.loop && s.buffer?.path === 'track');

const running = async (): Promise<AudioEngine> => {
    const engine = createAudioEngine({
        fetchAsset: async (path) => new TextEncoder().encode(path).buffer as ArrayBuffer,
        mutePreference: inMemoryMutePreference(false),
    });
    engine.unlock();
    await engine.cues.warm([
        { id: 'click', path: 'click' },
        { id: 'hum', path: 'hum' },
    ]);
    await engine.music.play('track', 'track', { crossfadeMs: 0 });
    await pass();
    expect(FakeContext.last.state).toBe('running');
    return engine;
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('AudioContext', FakeContext);
    FakeContext.refuses = false;
    FakeContext.rejects = false;
    FakeContext.waits = false;
    FakeContext.strands = false;
    FakeContext.startMs = SWITCH_MS;
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('the hardware stays off while somebody asks for it', () => {
    it('a gesture does not undo the suspension of the host', async () => {
        const engine = await running();
        void engine.suspend();
        await pass();
        engine.unlock();
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('a level coming back up does not undo it either', async () => {
        const engine = await running();
        void engine.suspend();
        engine.music.setLevel(0);
        engine.cues.setLevel(0);
        await pass(2000);
        engine.music.setLevel(1);
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('nor does unmuting', async () => {
        const engine = await running();
        engine.setMuted(true);
        void engine.suspend();
        await pass();
        engine.setMuted(false);
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('a resume does not switch on what mute keeps off, and unmuting then does', async () => {
        const engine = await running();
        engine.setMuted(true);
        void engine.suspend();
        void engine.resume();
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
        engine.setMuted(false);
        await pass();
        expect(FakeContext.last.state).toBe('running');
    });

    it('a suspension that arrives while a resume is in flight wins', async () => {
        const engine = await running();
        void engine.suspend();
        await pass();
        void engine.resume();
        void engine.suspend();
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('and is given at once, without waiting for that resume to land', async () => {
        const engine = await running();
        await Promise.all([engine.suspend(), pass()]);
        FakeContext.last.stops = 0;
        void engine.resume(); // the state still says suspended
        void engine.suspend();
        expect(FakeContext.last.stops).toBe(1);
    });

    it('a resume that arrives while a suspension is in flight wins', async () => {
        const engine = await running();
        void engine.suspend();
        void engine.resume();
        await pass();
        expect(FakeContext.last.state).toBe('running');
    });

    it('a resume that was overtaken is answered, not left waiting for the next one', async () => {
        const engine = createAudioEngine({ mutePreference: inMemoryMutePreference(false) });
        engine.unlock();
        await pass();
        await Promise.all([engine.suspend(), pass()]);
        FakeContext.strands = true;
        const overtaken = engine.resume().then(() => 'answered');
        void engine.suspend();
        await pass();
        expect(await Promise.race([overtaken, 'unanswered'])).toBe('answered');
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('a suspension wins over the last of several changes of mind in the same turn', async () => {
        const engine = createAudioEngine({ mutePreference: inMemoryMutePreference(false) });
        engine.unlock();
        await pass();
        await Promise.all([engine.suspend(), pass()]);
        void engine.resume();
        void engine.suspend();
        void engine.resume();
        await pass(SWITCH_MS / 2);
        void engine.suspend();
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('a platform that restarts it on its own is put back to sleep', async () => {
        const engine = await running();
        void engine.suspend();
        await pass();
        FakeContext.last.become('running'); // what a phone does when a call ends
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('comes back once the last reason is gone', async () => {
        const engine = await running();
        void engine.suspend();
        await pass();
        void engine.resume();
        await pass();
        expect(FakeContext.last.state).toBe('running');
        expect(engine.status().running).toBe(true);
    });

    it('starts on its own only to go off again when the host is already suspended', async () => {
        const engine = createAudioEngine({ mutePreference: inMemoryMutePreference(false) });
        void engine.suspend();
        const started = engine.tryAutoStart();
        await pass();
        expect(await started).toBe(true);
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
        void engine.resume();
        await pass();
        expect(FakeContext.last.state).toBe('running');
    });
});

describe('a start without a gesture that the platform left unanswered', () => {
    it('goes through when the host resumes and the platform now allows it', async () => {
        const engine = createAudioEngine({ mutePreference: inMemoryMutePreference(false) });
        FakeContext.waits = true;
        const started = engine.tryAutoStart();
        await pass();
        FakeContext.waits = false; // the page was touched, but not on a handler of the host
        void engine.resume();
        await pass();
        expect(await Promise.race([started, 'unanswered'])).toBe(true);
        expect(engine.status().running).toBe(true);
    });
});

describe('a mute kept from an earlier session', () => {
    it('leaves the music asked for meanwhile ready to sound at the unmute', async () => {
        const engine = createAudioEngine({
            fetchAsset: async (path) => new TextEncoder().encode(path).buffer as ArrayBuffer,
            mutePreference: inMemoryMutePreference(true),
        });
        engine.unlock();
        await engine.music.play('track', 'track');
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
        engine.setMuted(false);
        await pass();
        expect(FakeContext.last.state).toBe('running');
        expect(music()?.started).toBe(true);
        expect(music()?.audible).toBe(true);
    });
});

describe('cues asked for while the hardware is off', () => {
    it('are not played when it comes back', async () => {
        const engine = await running();
        void engine.suspend();
        await pass();
        click(engine, 5);
        void engine.resume();
        await pass();
        expect(FakeContext.last.heard).toEqual([]);
    });

    it('are not played after a mute, nor after a silence', async () => {
        const engine = await running();
        engine.setMuted(true);
        click(engine);
        await pass();
        engine.setMuted(false);
        await pass();
        engine.music.setLevel(0);
        engine.cues.setLevel(0);
        await pass(2000);
        click(engine);
        engine.cues.setLevel(1);
        await pass();
        expect(FakeContext.last.heard).toEqual([]);
    });

    it('are not left over from the instant before a suspension', async () => {
        const engine = await running();
        void engine.suspend();
        await pass();
        void engine.resume(); // in flight: the cue is accepted, and waits for it
        click(engine);
        void engine.suspend();
        await pass();
        void engine.resume();
        await pass();
        expect(FakeContext.last.heard).toEqual([]);
    });

    it('the first gesture is not mute: a cue asked for while the hardware starts is heard', async () => {
        const engine = await running();
        void engine.suspend();
        await pass();
        void engine.resume();
        click(engine);
        await pass();
        expect(FakeContext.last.heard).toEqual(['click']);
    });
});

// Nobody asked for the hardware to be off: the platform stopped it, and does not
// let it start again without a gesture. A run of cues asked for meanwhile must
// not be waiting for that gesture.
describe('cues asked for while the platform refuses to start', () => {
    const refusals = {
        'turning the call down': { rejects: true },
        'answering without starting': { refuses: true },
        'leaving the call unanswered': { waits: true },
    };
    for (const [how, refusal] of Object.entries(refusals)) {
        it(`are not heard together at the next gesture, ${how}`, async () => {
            const engine = await running();
            Object.assign(FakeContext, refusal);
            FakeContext.last.become('suspended');
            for (let i = 0; i < 12; i += 1) {
                click(engine);
                await pass(300);
            }
            Object.assign(FakeContext, { rejects: false, refuses: false, waits: false });
            engine.unlock();
            await pass();
            expect(FakeContext.last.state).toBe('running');
            expect(FakeContext.last.heard).toEqual([]);
        });

        it(`do not take away the sound of that gesture, ${how}`, async () => {
            const engine = await running();
            Object.assign(FakeContext, refusal);
            FakeContext.last.become('suspended');
            click(engine);
            await pass(3000);
            Object.assign(FakeContext, { rejects: false, refuses: false, waits: false });
            engine.unlock();
            click(engine);
            await pass();
            expect(FakeContext.last.heard).toEqual(['click']);
        });
    }
});

describe('a cue that is skipped', () => {
    it('still asks the platform to start, for a host whose buttons only make a sound', async () => {
        const engine = await running();
        FakeContext.waits = true;
        FakeContext.last.become('suspended');
        click(engine);
        await pass(3000);
        FakeContext.waits = false; // the next click is inside a gesture
        click(engine);
        await pass();
        expect(FakeContext.last.state).toBe('running');
        expect(FakeContext.last.heard).toEqual([]);
    });
});

// The second a cue may wait is one, whoever keeps asking and however often.
describe('how long a cue waits for the hardware', () => {
    for (const [startMs, heard] of [[950, ['click']], [1050, []]] as const) {
        it(`${heard.length > 0 ? 'is enough' : 'is over'} when it starts in ${startMs} ms`, async () => {
            const engine = await running();
            await Promise.all([engine.suspend(), pass()]);
            FakeContext.startMs = startMs;
            void engine.resume();
            click(engine);
            await pass(3000);
            expect(FakeContext.last.state).toBe('running');
            expect(FakeContext.last.heard).toEqual(heard);
        });
    }

    it('does not start again at every tap', async () => {
        const engine = await running();
        FakeContext.waits = true;
        FakeContext.last.become('suspended');
        // The first second is over at the fourth tap, and the fifth opens another.
        for (let i = 0; i < 5; i += 1) {
            tap(engine);
            await pass(TAP_MS);
        }
        FakeContext.last.become('running');
        await pass();
        expect(FakeContext.last.heard).toEqual(['click']);
    });
});

describe('a suspension that keeps the cues', () => {
    const paused = async () => {
        const engine = await running();
        void engine.suspend({ keepCues: true });
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
        return engine;
    };

    it('wakes for a cue and goes off again after it', async () => {
        const engine = await paused();
        click(engine);
        await pass(SWITCH_MS + 10);
        expect(FakeContext.last.heard).toEqual(['click']);
        expect(FakeContext.last.state).toBe('running');
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('keeps the music and the held voices silent meanwhile', async () => {
        const engine = await running();
        engine.cues.hold('hum', { volume: 1 });
        void engine.suspend({ keepCues: true });
        await pass();
        click(engine);
        await pass(SWITCH_MS + 10);
        expect(FakeContext.last.state).toBe('running');
        const hum = FakeContext.last.sources.find((s) => s.buffer?.path === 'hum');
        expect(music()?.audible).toBe(false);
        expect(hum?.audible).toBe(false);

        void engine.resume();
        await pass();
        expect(music()?.audible).toBe(true);
        expect(hum?.audible).toBe(true);
    });

    it('has the music closed already when it wakes, even if it was asked for on a stopped clock', async () => {
        const engine = await running();
        await Promise.all([engine.suspend(), pass()]); // in the background, from a run
        await Promise.all([engine.suspend({ keepCues: true }), pass()]); // back, on a pause
        click(engine);
        await pass(SWITCH_MS + 1);
        expect(FakeContext.last.state).toBe('running');
        expect(music()?.audible).toBe(false);
    });

    it('stays on a little after the cue, for what the speaker has not played yet', async () => {
        const engine = await paused();
        click(engine);
        await pass(SWITCH_MS + 200 + 200);
        expect(FakeContext.last.state).toBe('running');
        await pass(200);
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('stays on until the last of several cues has ended', async () => {
        const engine = await paused();
        click(engine);
        await pass(SWITCH_MS + 150);
        click(engine);
        await pass(150);
        expect(FakeContext.last.state).toBe('running');
        await pass();
        expect(FakeContext.last.heard).toEqual(['click', 'click']);
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('lets the cue that was sounding finish, instead of keeping its tail for later', async () => {
        const engine = await running();
        click(engine);
        void engine.suspend({ keepCues: true });
        await pass(100);
        expect(FakeContext.last.state).toBe('running');
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
    });

    // A source ends when the graph has rendered it. On an Android phone the last
    // of it reaches the ear 0.3 s later, and what is still on its way when the
    // hardware goes off is never heard.
    describe('waits for the end of a cue to come out of the speaker', () => {
        const endOf = async (engine: AudioEngine) => {
            click(engine);
            await pass(SWITCH_MS + 200);
        };

        it('for as long as the platform says it takes', async () => {
            const engine = await paused();
            FakeContext.last.baseLatency = 0.021;
            FakeContext.last.outputLatency = 0.272;
            await endOf(engine);
            await pass(293 + 250 + SWITCH_MS - 10);
            expect(FakeContext.last.state).toBe('running');
            await pass();
            expect(FakeContext.last.state).toBe('suspended');
        });

        it('even when the platform only learns it while the cue is coming out', async () => {
            const engine = await paused();
            FakeContext.last.outputLatency = 0;
            await endOf(engine);
            await pass(100);
            FakeContext.last.outputLatency = 0.4;
            await pass(300 + SWITCH_MS);
            expect(FakeContext.last.state).toBe('running');
            await pass();
            expect(FakeContext.last.state).toBe('suspended');
        });

        it.each([undefined, Number.NaN, 60])('but not for ever, if it says %s', async (said) => {
            const engine = await paused();
            FakeContext.last.outputLatency = said;
            await endOf(engine);
            await pass(1500);
            expect(FakeContext.last.state).toBe('suspended');
        });
    });

    it('stays on when the host resumes while the cue is sounding', async () => {
        const engine = await paused();
        click(engine);
        void engine.resume();
        await pass();
        expect(FakeContext.last.heard).toEqual(['click']);
        expect(FakeContext.last.state).toBe('running');
    });

    it('becomes a full suspension when the host asks for one', async () => {
        const engine = await paused();
        click(engine);
        void engine.suspend();
        await pass();
        click(engine);
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
        expect(FakeContext.last.heard).toEqual([]);
    });

    it('does not wake for a cue while muted or silent', async () => {
        const engine = await paused();
        engine.setMuted(true);
        click(engine);
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
        engine.setMuted(false);
        await pass();
        expect(FakeContext.last.heard).toEqual([]);
    });

    it('forgets a cue the platform never let sound', async () => {
        const engine = await paused();
        FakeContext.refuses = true;
        click(engine);
        await pass(5000);
        FakeContext.refuses = false;
        void engine.resume();
        await pass();
        expect(FakeContext.last.heard).toEqual([]);
    });
});

// A phone call, or another application that takes the audio session. iOS says so
// with a state the standard does not have, and does not always leave it by itself.
describe('an interruption', () => {
    it('comes back from an interruption when the host resumes', async () => {
        const engine = await running();
        FakeContext.last.become('interrupted');
        void engine.resume();
        await pass();
        expect(FakeContext.last.state).toBe('running');
    });

    it('are not played during an interruption', async () => {
        const engine = await running();
        FakeContext.last.become('interrupted');
        click(engine);
        FakeContext.last.become('running');
        await pass();
        expect(FakeContext.last.heard).toEqual([]);
    });

    it('is over even if the platform never answered the resume made during it', async () => {
        const engine = createAudioEngine({ mutePreference: inMemoryMutePreference(false) });
        engine.unlock();
        await pass();
        FakeContext.last.become('interrupted');
        FakeContext.waits = true;
        void engine.resume();
        await pass();
        FakeContext.waits = false;
        FakeContext.last.become('suspended');
        await pass();
        expect(FakeContext.last.state).toBe('running');
    });

    // Asking for the hardware back can end the interruption: a sound of the game
    // must not take it from a call, an alarm or a voice assistant.
    it('is not ended by a cue, in a run or in a pause', async () => {
        for (const hold of [null, { keepCues: true }]) {
            const engine = await running();
            if (hold) await Promise.all([engine.suspend(hold), pass()]);
            FakeContext.last.become('interrupted');
            FakeContext.last.asks = 0;
            for (let i = 0; i < 20; i += 1) {
                click(engine);
                await pass(TAP_MS);
            }
            expect(FakeContext.last.asks).toBe(0);
            expect(FakeContext.last.state).toBe('interrupted');
        }
    });

    it('does not leave the clicks of a pause silent after it: the gesture brings them back', async () => {
        const engine = await running();
        await Promise.all([engine.suspend({ keepCues: true }), pass()]);
        FakeContext.last.become('interrupted'); // over, but nobody said so
        tap(engine);
        await pass(SWITCH_MS * 2);
        expect(FakeContext.last.heard).toEqual(['click']);
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('a gesture counts for its own sound, not for the ones after, nor from before it', async () => {
        const engine = await running();
        await Promise.all([engine.suspend({ keepCues: true }), pass()]);
        engine.unlock();
        FakeContext.last.become('interrupted');
        FakeContext.waits = true;
        FakeContext.last.asks = 0;
        click(engine);
        expect(FakeContext.last.asks).toBe(0);
        tap(engine);
        expect(FakeContext.last.asks).toBe(1);
        await pass(3000);
        click(engine);
        expect(FakeContext.last.asks).toBe(1);
    });

    it('does not keep the taps made during it for its end', async () => {
        const engine = await running();
        await Promise.all([engine.suspend({ keepCues: true }), pass()]);
        FakeContext.last.become('interrupted');
        FakeContext.waits = true;
        for (let i = 0; i < 10; i += 1) {
            tap(engine);
            await pass(TAP_MS * 2);
        }
        await pass(3000);
        FakeContext.waits = false;
        FakeContext.last.become('suspended');
        await pass();
        expect(FakeContext.last.heard).toEqual([]);
    });

    it('that goes on refusing does not keep the clicks for later', async () => {
        const engine = await running();
        await Promise.all([engine.suspend({ keepCues: true }), pass()]);
        FakeContext.last.become('interrupted');
        FakeContext.refuses = true;
        engine.unlock();
        click(engine, 3);
        await pass(5000);
        FakeContext.refuses = false;
        await Promise.all([engine.resume(), pass()]);
        expect(FakeContext.last.heard).toEqual([]);
    });
});

describe('a disposed engine', () => {
    const left = {
        'while the hardware is starting': async (engine: AudioEngine) => {
            await Promise.all([engine.suspend(), pass()]);
            FakeContext.waits = true;
            void engine.resume();
        },
        'just after a cue': async (engine: AudioEngine) => {
            await Promise.all([engine.suspend({ keepCues: true }), pass()]);
            click(engine);
            await pass(SWITCH_MS + 200 + 100); // ended: the tail is running
        },
    };
    for (const [when, leave] of Object.entries(left)) {
        it(`leaves no timer behind, ${when}`, async () => {
            const engine = await running();
            await leave(engine);
            await engine.dispose();
            await pass(0);
            expect(vi.getTimerCount()).toBe(0);
        });
    }

    it('answers whoever was waiting for a start', async () => {
        const engine = await running();
        await Promise.all([engine.suspend(), pass()]);
        FakeContext.waits = true;
        const waiting = engine.resume().then(() => 'answered');
        await engine.dispose();
        await pass();
        expect(await Promise.race([waiting, 'unanswered'])).toBe('answered');
    });

    it('does not listen to its context any more', async () => {
        const engine = await running();
        const ctx = FakeContext.last;
        await engine.dispose();
        expect(ctx.onstatechange).toBeNull();
    });
});
