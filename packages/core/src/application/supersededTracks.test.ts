// These tests hold one claim: **a track nobody is going to hear does not stay
// decoded**, whichever way it was overtaken — by a newer request while it was
// still decoding, by a newer request while it was fading, by a stop, by mute, by
// a change on the beat — and a track asked for again is never the one freed.
//
// The fake below keeps the two things a transport really holds, decoded tracks
// and sounding ones, and the test decides when a decode or a fade ends. What is
// left in it at the end is what a host would have left in memory.

import { describe, expect, it } from 'vitest';
import { DefaultAudioEngine } from './DefaultAudioEngine';
import { inMemoryMutePreference } from '../adapters/memory/mutePreference';
import type { CueTransport, MusicTransport, TrackId } from '../ports/driven';
import type { WebAudioGraph } from '../adapters/webaudio/WebAudioGraph';

/** Waits that end when the test says so, oldest first. */
class Gate {
    private readonly waiting: Array<() => void> = [];
    wait(): Promise<void> {
        return new Promise((resolve) => this.waiting.push(resolve));
    }
    async open(): Promise<void> {
        this.waiting.shift()?.();
        await settle();
    }
    async openAll(): Promise<void> {
        while (this.waiting.length > 0) await this.open();
    }
}

/** Lets the engine run up to its next real wait. */
const settle = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

class MemoryTransport implements MusicTransport {
    readonly kind = 'web-audio' as const;
    readonly gaplessLoop = true;
    readonly decoded = new Set<TrackId>();
    readonly sounding = new Set<TrackId>();
    readonly silentStarts: TrackId[] = [];
    readonly starts: TrackId[] = [];
    readonly decodes = new Map<TrackId, Gate>();
    readonly beat = new Gate();

    /** From now on, decoding `id` takes until the test opens the gate. */
    slow(id: TrackId): Gate {
        const gate = new Gate();
        this.decodes.set(id, gate);
        return gate;
    }
    async preload(id: TrackId): Promise<void> {
        if (this.decoded.has(id)) return;
        await this.decodes.get(id)?.wait();
        this.decoded.add(id);
    }
    async play(id: TrackId): Promise<void> {
        this.starts.push(id);
        if (this.decoded.has(id)) this.sounding.add(id);
        else this.silentStarts.push(id);
    }
    async setVolume(): Promise<void> {}
    async fade(): Promise<void> {}
    async stop(id: TrackId): Promise<void> {
        this.sounding.delete(id);
        await this.stopping?.wait();
    }
    /** From now on a stop ends when the test says so, as across a bridge. */
    slowStop(): Gate {
        return (this.stopping = new Gate());
    }
    private stopping: Gate | null = null;
    async release(id: TrackId): Promise<void> {
        this.sounding.delete(id);
        this.decoded.delete(id);
    }
    async dispose(): Promise<void> {}
}

class AligningMemoryTransport extends MemoryTransport {
    async playAligned(id: TrackId, options: { after: TrackId }): Promise<void> {
        await this.play(id);
        await this.beat.wait();
        if (options.after !== id) this.sounding.delete(options.after);
    }
}

const noCues: CueTransport = {
    load: async () => {},
    play: () => {},
    hold: () => {},
    releaseHold: () => {},
    release: () => {},
    dispose: () => {},
};

const setup = <T extends MemoryTransport>(music: T) => {
    let muted = false;
    const graph = {
        ctx: null,
        isUnlocked: true,
        isDormant: false,
        get isMuted() {
            return muted;
        },
        setMuted: (next: boolean) => {
            muted = next;
        },
        setDormant: () => {},
    } as unknown as WebAudioGraph;
    const fades = new Gate();
    const engine = new DefaultAudioEngine({
        graph,
        music,
        cues: noCues,
        mutePreference: inMemoryMutePreference(false),
        onError: () => {},
        sleep: () => fades.wait(),
    });
    const ask = async (id: TrackId, options: { crossfadeMs?: number; alignS?: number } = {}) => {
        void engine.music.play(id, `audio/${id}.m4a`, options);
        await settle();
    };
    return { engine, music, fades, ask };
};

const left = (music: MemoryTransport) => [...music.decoded].sort();

describe('a track overtaken while it was still decoding', () => {
    it('is freed once its decode ends', async () => {
        const { music, fades, ask } = setup(new MemoryTransport());
        await ask('menu');
        const slow = music.slow('b');
        await ask('b');
        await ask('c');
        await slow.open();
        await fades.openAll();
        expect(left(music)).toEqual(['c']);
        expect([...music.sounding]).toEqual(['c']);
    });

    it('is freed when the music was stopped in the meantime', async () => {
        const { engine, music, ask } = setup(new MemoryTransport());
        const slow = music.slow('b');
        await ask('b');
        await engine.music.stop();
        await slow.open();
        expect(left(music)).toEqual([]);
        expect(engine.status().playing).toBeNull();
    });

    it('is kept, and plays, when it is the one asked for last', async () => {
        const { engine, music, fades, ask } = setup(new MemoryTransport());
        await ask('menu');
        const slow = music.slow('b');
        await ask('b');
        await ask('c');
        await ask('b');
        await slow.open();
        await slow.open();
        await slow.open();
        await fades.openAll();
        expect(engine.status().playing).toBe('b');
        expect(left(music)).toEqual(['b']);
        expect([...music.sounding]).toEqual(['b']);
        expect(music.silentStarts).toEqual([]);
    });

    it('does not take over from the playing track the host went back to', async () => {
        const { engine, music, fades, ask } = setup(new MemoryTransport());
        await ask('menu');
        const slow = music.slow('b');
        await ask('b');
        await ask('menu');
        await slow.open();
        await fades.openAll();
        expect(engine.status().playing).toBe('menu');
        expect(left(music)).toEqual(['menu']);
    });

    it('is freed while muted too', async () => {
        const { engine, music, ask } = setup(new MemoryTransport());
        await ask('menu');
        engine.setMuted(true);
        const slow = music.slow('b');
        await ask('b');
        await ask('c');
        await slow.open();
        expect(left(music)).toEqual(['c']);
    });
});

describe('a track overtaken while it was fading', () => {
    it('is freed at the end of its own fade, however many changes came after', async () => {
        const { music, fades, ask } = setup(new MemoryTransport());
        for (const id of ['a', 'b', 'c', 'd']) await ask(id);
        await fades.openAll();
        expect(left(music)).toEqual(['d']);
        expect([...music.sounding]).toEqual(['d']);
    });

    it('is freed when a stop cuts into the crossfade', async () => {
        const { engine, music, fades, ask } = setup(new MemoryTransport());
        await ask('a');
        await ask('b');
        await engine.music.stop();
        await fades.openAll();
        expect(left(music)).toEqual([]);
        expect([...music.sounding]).toEqual([]);
    });

    it('is left alone when it was asked for again meanwhile', async () => {
        const { engine, music, fades, ask } = setup(new MemoryTransport());
        await ask('a');
        await ask('b');
        await ask('a');
        await fades.openAll();
        expect(engine.status().playing).toBe('a');
        expect(left(music)).toEqual(['a']);
        expect([...music.sounding]).toEqual(['a']);
    });

    it('is not cut short by an earlier change that ends while a later one fades it', async () => {
        const { music, fades, ask } = setup(new MemoryTransport());
        await ask('a');
        await ask('b');
        await ask('a');
        await ask('c'); // a is fading out again, and this is its last fade
        await fades.open(); // the end of a → b
        expect([...music.sounding]).toContain('a');
        await fades.openAll();
        expect(left(music)).toEqual(['c']);
    });

    it('survives the old change when it was stopped and asked for afresh', async () => {
        const { engine, music, fades, ask } = setup(new MemoryTransport());
        await ask('a');
        await ask('b');
        await engine.music.stop();
        await ask('b');
        await fades.openAll();
        expect(engine.status().playing).toBe('b');
        expect([...music.sounding]).toEqual(['b']);
    });
});

describe('a track asked for again while it is being freed', () => {
    it('plays, right after a stop nobody waited for', async () => {
        for (let turns = 0; turns < 8; turns += 1) {
            const { engine, music, ask } = setup(new MemoryTransport());
            await ask('a');
            void engine.music.stop();
            for (let i = 0; i < turns; i += 1) await Promise.resolve();
            await ask('a');
            expect(music.silentStarts).toEqual([]);
            expect([...music.sounding]).toEqual(['a']);
            expect(left(music)).toEqual(['a']);
        }
    });
});

describe('a change on the beat overtaken by another', () => {
    it('plays the track asked for again in the same turn as the stop', async () => {
        const { engine, music, fades, ask } = setup(new AligningMemoryTransport());
        await ask('a');
        await ask('b', { alignS: 7.5 });
        void engine.music.stop();
        await ask('b');
        await music.beat.openAll();
        await fades.openAll();
        expect(engine.status().playing).toBe('b');
        expect([...music.sounding]).toEqual(['b']);
        expect(left(music)).toEqual(['b']);
    });

    it('leaves only the last track decoded', async () => {
        const { music, fades, ask } = setup(new AligningMemoryTransport());
        await ask('a');
        await ask('b', { alignS: 7.5 });
        await ask('c', { alignS: 7.5 });
        await ask('d');
        await music.beat.openAll();
        await fades.openAll();
        expect(left(music)).toEqual(['d']);
        expect([...music.sounding]).toEqual(['d']);
    });

    it('keeps the outgoing track when it is being asked for again', async () => {
        const { engine, music, fades, ask } = setup(new AligningMemoryTransport());
        await ask('a');
        await ask('b', { alignS: 7.5 });
        await ask('a', { alignS: 7.5 });
        await music.beat.openAll();
        await fades.openAll();
        expect(engine.status().playing).toBe('a');
        expect(left(music)).toEqual(['a']);
    });
});

describe('a change overtaken while the track before it is stopping', () => {
    it('does not start its own', async () => {
        const { engine, music, ask } = setup(new MemoryTransport());
        await ask('a');
        const stopping = music.slowStop();
        await ask('b', { crossfadeMs: 0 });
        void engine.music.stop();
        await stopping.openAll();
        expect(engine.status().playing).toBeNull();
        expect(music.starts).toEqual(['a']);
        expect(left(music)).toEqual([]);
    });
});

describe('a track asked for while muted', () => {
    // The hardware is off and its clock stands still: starting the track costs
    // nothing, and it is what makes it be there when the sound comes back.
    it('is the one that sounds after unmuting, alone', async () => {
        for (const options of [{}, { crossfadeMs: 0 }, { alignS: 7.5 }]) {
            const { engine, music, fades, ask } = setup(new AligningMemoryTransport());
            await ask('a');
            engine.setMuted(true);
            await ask('b', options);
            engine.setMuted(false);
            await music.beat.openAll();
            await fades.openAll();
            expect([...music.sounding]).toEqual(['b']);
            expect(left(music)).toEqual(['b']);
        }
    });
});

describe('a release asked for by the host', () => {
    it('does not take away a warm track asked for in the same turn', async () => {
        const { engine, music, fades } = setup(new MemoryTransport());
        await engine.music.warm('b', 'audio/b.m4a');
        void engine.music.play('b', 'audio/b.m4a');
        await engine.music.release('b');
        await settle();
        await fades.openAll();
        expect([...music.sounding]).toEqual(['b']);
        expect(music.silentStarts).toEqual([]);
    });

    it('does not take away the track that is on its way', async () => {
        const { engine, music, fades, ask } = setup(new MemoryTransport());
        await ask('menu');
        const slow = music.slow('c');
        await engine.music.warm('b', 'audio/b.m4a');
        await ask('c');
        await engine.music.release('c');
        await slow.open();
        await fades.openAll();
        expect(engine.status().playing).toBe('c');
        expect(music.silentStarts).toEqual([]);
    });
});
