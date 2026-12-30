import Gig from '../../models/Gig';
import { POSTER_FIELDS } from '../posterFields';

// Every field on a gig is either the poster's or the server's. When you add one to the model
// this fails until you decide: POSTER_FIELDS if the app's form sends it, otherwise here.
const SET_BY_THE_SERVER = [
    '_id', '__v', 'createdAt', 'updatedAt', 'publishedAt', 'expiresAt',
    'organizerId', 'organizerSnapshot', 'posterRole', 'isFeatured',
];
const NO_LONGER_SENT_BY_THE_APP = ['tags', 'physicalRequirements', 'maxApplications', 'mediaRequirements'];

it('accounts for every field on a gig', () => {
    const onTheModel = new Set(Object.keys(Gig.schema.paths).map((path) => path.split('.')[0]));
    expect([...POSTER_FIELDS, ...SET_BY_THE_SERVER, ...NO_LONGER_SENT_BY_THE_APP].sort()).toEqual([...onTheModel].sort());
});
