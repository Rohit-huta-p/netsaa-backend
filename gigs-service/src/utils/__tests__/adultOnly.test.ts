import { isAdult, isAdultOnly } from '../adultOnly';

describe('isAdultOnly', () => {
    it.each(['Implied', 'Partial', 'Artistic', 'Nude'])('is true for %s', (nudityLevel) => {
        expect(isAdultOnly({ modelDetails: { nudityLevel } })).toBe(true);
    });

    it('is false for None, no level, and gigs with no model details', () => {
        expect(isAdultOnly({ modelDetails: { nudityLevel: 'None' } })).toBe(false);
        expect(isAdultOnly({ modelDetails: {} })).toBe(false);
        expect(isAdultOnly({})).toBe(false);
    });
});

describe('isAdult', () => {
    const today = new Date('2026-12-29T10:00:00.000Z');

    it('turns true on the 18th birthday, not before', () => {
        expect(isAdult(new Date('2008-12-30T00:00:00.000Z'), today)).toBe(false);
        expect(isAdult(new Date('2008-12-29T00:00:00.000Z'), today)).toBe(true);
    });

    it('is false when there is no usable birth date', () => {
        expect(isAdult(undefined, today)).toBe(false);
        expect(isAdult(null, today)).toBe(false);
        expect(isAdult('not a date', today)).toBe(false);
    });
});
