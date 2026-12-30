// Who still needs a track.
//
// Several changes of track can be in progress at once — one still decoding, one
// still fading out what it replaced — and the same track can be part of more
// than one of them. Freeing it is the job of the last one to finish with it:
// an earlier one that freed it would cut a fade somebody else is running, and
// one that left without freeing it would leave a decoded track in memory for
// good, 18-35 MB at a time.

import type { TrackId } from '../ports/driven';

/** One change's hold on one track. */
export type Claim = symbol;

export class TrackClaims {
    private readonly byTrack = new Map<TrackId, Set<Claim>>();

    claim(id: TrackId): Claim {
        const claim: Claim = Symbol(id);
        const claims = this.byTrack.get(id);
        if (claims) claims.add(claim);
        else this.byTrack.set(id, new Set([claim]));
        return claim;
    }

    /** Gives a claim back, and says whether the track has just been left with
     *  nobody. A claim that was forgotten says no: whoever forgot it has
     *  already dealt with the track. */
    giveBack(id: TrackId, claim: Claim): boolean {
        const claims = this.byTrack.get(id);
        if (!claims?.delete(claim)) return false;
        if (claims.size > 0) return false;
        this.byTrack.delete(id);
        return true;
    }

    /** The track was freed by a stop: the claims taken before it no longer
     *  count, so a change ending later cannot free a track asked for afresh. */
    forget(id: TrackId): void {
        this.byTrack.delete(id);
    }
}
