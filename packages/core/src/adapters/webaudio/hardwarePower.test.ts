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
/** Long enough for the hardware to go off once the last cue has ended. */
const SETTLED_MS = 1000;

class FakeParam {
    value = 1;
    cancelScheduledValues(): void {}
    setValueAtTime(v: number): void {
        this.value = v;
    }
    setTargetAtTime(v: number): void {
        this.value = v;
    }
    linearRampToValueAtTime(v: number): void {
        this.value = v;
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
    readonly gain = new FakeParam();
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
    }
    async resume(): Promise<void> {
        if (FakeContext.rejects) throw new Error('not allowed');
        if (FakeContext.waits) return new Promise((r) => this.unanswered.push(r));
        if (FakeContext.refuses || this.state === 'running') return;
        this.resuming = true;
        await new Promise((r) => setTimeout(r, SWITCH_MS));
        if (FakeContext.strands && !this.resuming) {
            return new Promise((r) => this.unanswered.push(r));
        }
        this.resuming = false;
        this.become('running');
        for (const answer of this.unanswered.splice(0)) answer();
    }
    async suspend(): Promise<void> {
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
        return new FakeGain();
    }
    createDynamicsCompressor(): FakeNode {
        const param = () => new FakeParam();
        return Object.assign(new FakeNode(), {
            threshold: param(),
            knee: param(),
            ratio: param(),
            attack: param(),
            release: param(),
        });
    }
    createStereoPanner(): FakeNode {
        return Object.assign(new FakeNode(), { pan: new FakeParam() });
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

    it('does not leave the clicks of a pause silent after it', async () => {
        const engine = await running();
        await Promise.all([engine.suspend({ keepCues: true }), pass()]);
        FakeContext.last.become('interrupted');
        click(engine);
        await pass(SWITCH_MS * 2);
        expect(FakeContext.last.heard).toEqual(['click']);
        await pass();
        expect(FakeContext.last.state).toBe('suspended');
    });

    it('that goes on refusing does not keep the clicks for later', async () => {
        const engine = await running();
        await Promise.all([engine.suspend({ keepCues: true }), pass()]);
        FakeContext.last.become('interrupted');
        FakeContext.refuses = true;
        click(engine, 3);
        await pass(5000);
        FakeContext.refuses = false;
        await Promise.all([engine.resume(), pass()]);
        expect(FakeContext.last.heard).toEqual([]);
    });
});
