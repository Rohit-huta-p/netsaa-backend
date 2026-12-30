// Two people who agreed on a booking (accepted proposal) or an accepted invite may chat
// without being connected. findAgreement decides that from the stored records.
import mongoose from 'mongoose';

const oid = () => new mongoose.Types.ObjectId();
const CLIENT = oid();
const LEAD = oid();
const STRANGER = oid();

const requirement = { _id: oid(), clientId: CLIENT, occasionText: 'Sangeet choreographer' };
const proposal = { _id: oid(), requirementId: requirement._id, leadId: LEAD, status: 'accepted', leadSnapshot: { displayName: 'Priya' } };
const invite = { _id: oid(), fromClientId: CLIENT, toUserId: LEAD, status: 'accepted', toSnapshot: { displayName: 'Priya' } };

let records: Record<string, any[]>;
jest.mock('mongoose', () => {
    const actual = jest.requireActual('mongoose');
    Object.defineProperty(actual.connection, 'db', {
        value: {
            // ObjectId only, like the real driver: a plain string never matches.
            collection: (name: string) => ({
                findOne: async ({ _id }: any) => records[name].find((r) => _id instanceof actual.Types.ObjectId && _id.equals(r._id)) ?? null,
            }),
        },
    });
    return actual;
});

import { findAgreement } from '../connections/agreement';

const between = (a: any, b: any, claim: any) => findAgreement(String(a), String(b), claim);

beforeEach(() => { records = { requirements: [requirement], proposals: [proposal], invites: [invite] }; });

describe('findAgreement — accepted proposal', () => {
    const claim = { proposalId: String(proposal._id) };

    it('is found for either of the two, with the details taken from the record', async () => {
        const context = { requirementId: requirement._id, proposalId: proposal._id, label: 'Sangeet choreographer' };
        expect((await between(CLIENT, LEAD, claim))?.context).toEqual(context);
        expect((await between(LEAD, CLIENT, claim))?.context).toEqual(context);
    });

    it('offers the two opening lines the app uses', async () => {
        expect((await between(CLIENT, LEAD, claim))?.openingLines).toEqual([
            "You chose Priya's proposal · arrange the details",
            'You booked Priya · arrange the details',
        ]);
    });

    it('is not found for anyone else', async () => {
        expect(await between(STRANGER, LEAD, claim)).toBeNull();
        expect(await between(CLIENT, STRANGER, claim)).toBeNull();
    });

    it.each(['sent', 'viewed', 'declined', 'withdrawn'])('is not found while the proposal is %s', async (status) => {
        records.proposals = [{ ...proposal, status }];
        expect(await between(CLIENT, LEAD, claim)).toBeNull();
    });

    it('is not found when the requirement is gone', async () => {
        records.requirements = [];
        expect(await between(CLIENT, LEAD, claim)).toBeNull();
    });
});

describe('findAgreement — accepted invite', () => {
    const claim = { inviteId: String(invite._id) };

    it('is found for either of the two', async () => {
        const agreement = { context: { inviteId: invite._id, label: 'Invite' }, openingLines: ['Priya accepted your invite'] };
        expect(await between(LEAD, CLIENT, claim)).toEqual(agreement);
        expect(await between(CLIENT, LEAD, claim)).toEqual(agreement);
    });

    it('is not found for anyone else', async () => {
        expect(await between(STRANGER, CLIENT, claim)).toBeNull();
        expect(await between(LEAD, STRANGER, claim)).toBeNull();
    });

    it.each(['sent', 'viewed', 'declined', 'withdrawn'])('is not found while the invite is %s', async (status) => {
        records.invites = [{ ...invite, status }];
        expect(await between(LEAD, CLIENT, claim)).toBeNull();
    });
});

it.each([
    [{}], [{ proposalId: 'p1' }], [{ inviteId: String(oid()) }], [{ proposalId: { $ne: null } }], [{ requirementId: String(requirement._id) }],
])('findAgreement finds nothing for %j', async (claim) => {
    expect(await between(CLIENT, LEAD, claim)).toBeNull();
});
