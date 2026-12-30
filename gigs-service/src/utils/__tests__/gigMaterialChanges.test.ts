// Pure unit tests for materialGigChanges — the "did a published gig's material
// details actually change?" diff behind the gig.updated applicant bell.
//
// The canonicalization must absorb benign noise so a plain re-save never bells
// applicants: differing key order, subdocument `_id`s, a regenerated
// `location.geo`, and Date-instance-vs-instant must all read as NO change.
// Only a real edit to date / pay / location / deadline should surface a label.

import { materialGigChanges } from '../gigMaterialChanges';
import Gig from '../../models/Gig';

const baseGig = () => ({
    title: 'Lead dancer',
    description: 'original brief',
    schedule: { startDate: '2026-02-01', endDate: '2026-02-02', callTime: '18:00' },
    compensation: { type: 'fixed', amount: 5000, currency: 'INR' },
    location: { address: 'MG Road', city: 'Pune', geo: { type: 'Point', coordinates: [73.8, 18.5] } },
    applicationDeadline: new Date('2026-01-20T00:00:00.000Z'),
});

describe('materialGigChanges', () => {
    it('identical gig (resaved) → no material change', () => {
        expect(materialGigChanges(baseGig(), baseGig())).toEqual([]);
    });

    it('same values in a different key order → no material change', () => {
        const after = {
            applicationDeadline: new Date('2026-01-20T00:00:00.000Z'),
            location: { city: 'Pune', address: 'MG Road', geo: { coordinates: [73.8, 18.5], type: 'Point' } },
            compensation: { currency: 'INR', amount: 5000, type: 'fixed' },
            schedule: { callTime: '18:00', endDate: '2026-02-02', startDate: '2026-02-01' },
            description: 'original brief',
            title: 'Lead dancer',
        };
        expect(materialGigChanges(baseGig(), after)).toEqual([]);
    });

    it('a changed nudity level is material, but a gig that never had one reads as None', () => {
        const withLevel = (nudityLevel?: string) => ({ ...baseGig(), modelDetails: nudityLevel ? { nudityLevel, shootType: 'Art' } : {} });
        expect(materialGigChanges(withLevel('None'), withLevel('Nude'))).toEqual(['nudity level']);
        expect(materialGigChanges(withLevel('Nude'), withLevel('Partial'))).toEqual(['nudity level']);
        expect(materialGigChanges(baseGig(), withLevel('None'))).toEqual([]);
        expect(materialGigChanges(baseGig(), withLevel())).toEqual([]);
    });

    it('title/description-only edit → NOT material (empty)', () => {
        const after = { ...baseGig(), title: 'Lead dancer (urgent)', description: 'edited copy' };
        expect(materialGigChanges(baseGig(), after)).toEqual([]);
    });

    it('location.geo regenerated but address/city unchanged → NOT material', () => {
        // updateGig re-geocodes location.geo on every request carrying a location;
        // a textually unchanged address must not bell applicants.
        const after = {
            ...baseGig(),
            location: { address: 'MG Road', city: 'Pune', geo: { type: 'Point', coordinates: [73.9001, 18.6002] } },
        };
        expect(materialGigChanges(baseGig(), after)).toEqual([]);
    });

    it('subdocument _id noise is ignored', () => {
        const before = { ...baseGig(), compensation: { _id: 'aaaaaaaaaaaa', type: 'fixed', amount: 5000, currency: 'INR' } };
        const after = { ...baseGig(), compensation: { _id: 'bbbbbbbbbbbb', type: 'fixed', amount: 5000, currency: 'INR' } };
        expect(materialGigChanges(before, after)).toEqual([]);
    });

    it('applicationDeadline equal by instant (different Date instance) → NOT material', () => {
        const after = { ...baseGig(), applicationDeadline: new Date('2026-01-20T00:00:00.000Z') };
        expect(materialGigChanges(baseGig(), after)).toEqual([]);
    });

    it('each material field change → its human label', () => {
        expect(materialGigChanges(baseGig(), { ...baseGig(), schedule: { startDate: '2026-03-01' } })).toEqual(['date']);
        expect(materialGigChanges(baseGig(), { ...baseGig(), compensation: { type: 'fixed', amount: 9000, currency: 'INR' } })).toEqual(['pay']);
        expect(materialGigChanges(baseGig(), { ...baseGig(), location: { address: 'FC Road', city: 'Pune' } })).toEqual(['location']);
        expect(materialGigChanges(baseGig(), { ...baseGig(), applicationDeadline: new Date('2026-01-25T00:00:00.000Z') })).toEqual(['deadline']);
    });

    it('multiple material fields changed → labels in field order', () => {
        const after = {
            ...baseGig(),
            schedule: { startDate: '2026-03-01' },
            compensation: { type: 'fixed', amount: 9000, currency: 'INR' },
            location: { address: 'FC Road', city: 'Pune' },
        };
        expect(materialGigChanges(baseGig(), after)).toEqual(['date', 'pay', 'location']);
    });

    it('missing before/after → empty (defensive, never throws)', () => {
        expect(materialGigChanges(null, baseGig())).toEqual([]);
        expect(materialGigChanges(baseGig(), null)).toEqual([]);
        expect(materialGigChanges(undefined, undefined)).toEqual([]);
    });
});

// Production feeds the helper `.toObject()` of schema-hydrated Mongoose docs, not
// hand-built objects. Build real Gig docs (no DB needed — construction + toObject
// are offline) so schema defaults, Date casting and key normalization are exercised.
describe('materialGigChanges — real Mongoose Gig.toObject()', () => {
    const fullPayload = () => ({
        title: 'Lead dancer',
        location: { city: 'Pune', address: 'MG Road', geo: { lat: 18.5, lng: 73.8 } },
        schedule: { startDate: '2026-02-01', endDate: '2026-02-02' },
        compensation: { model: 'fixed', amount: 5000, currency: 'INR' },
        applicationDeadline: '2026-01-20T00:00:00.000Z',
    });

    it('two hydrations of the same payload → no material change', () => {
        const before = new Gig(fullPayload()).toObject();
        const after = new Gig(fullPayload()).toObject();
        expect(materialGigChanges(before, after)).toEqual([]);
    });

    it('re-geocoded geo + reordered keys + Date vs ISO, same facts → no material change', () => {
        const before = new Gig(fullPayload()).toObject();
        const after = new Gig({
            applicationDeadline: new Date('2026-01-20T00:00:00.000Z'), // Date instance vs ISO string
            compensation: { currency: 'INR', amount: 5000, model: 'fixed' },
            schedule: { endDate: '2026-02-02', startDate: '2026-02-01' },
            location: { geo: { lng: 73.9001, lat: 18.6002 }, address: 'MG Road', city: 'Pune' }, // geo moved
            title: 'Lead dancer',
        }).toObject();
        expect(materialGigChanges(before, after)).toEqual([]);
    });

    it('a genuine pay change on real docs surfaces ["pay"]', () => {
        const before = new Gig(fullPayload()).toObject();
        const after = new Gig({ ...fullPayload(), compensation: { model: 'fixed', amount: 9000, currency: 'INR' } }).toObject();
        expect(materialGigChanges(before, after)).toEqual(['pay']);
    });
});
