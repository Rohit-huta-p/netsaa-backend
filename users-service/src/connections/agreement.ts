import mongoose from 'mongoose';
import { IConversation } from './conversations.model';

const { ObjectId } = mongoose.Types;

export interface Agreement {
    context: NonNullable<IConversation['context']>;
    /** What NETSA may write at the top of the chat. The first is the default. */
    openingLines: string[];
}

/**
 * The accepted proposal or accepted invite that `claim` points to, or null unless it is
 * between exactly these two people. Everything returned comes from the stored record.
 * gigs-service owns these collections; they live in the same database.
 */
export async function findAgreement(
    userId: string,
    otherId: string,
    claim: { proposalId?: unknown; inviteId?: unknown },
): Promise<Agreement | null> {
    const load = async (collection: string, id: unknown) =>
        typeof id === 'string' && ObjectId.isValid(id)
            ? mongoose.connection.db!.collection(collection).findOne({ _id: new ObjectId(id) })
            : null;
    const isBetweenThem = (a: unknown, b: unknown) =>
        (String(a) === userId && String(b) === otherId) || (String(a) === otherId && String(b) === userId);

    const proposal = await load('proposals', claim.proposalId);
    if (proposal?.status === 'accepted') {
        const requirement = await load('requirements', String(proposal.requirementId));
        if (!requirement || !isBetweenThem(requirement.clientId, proposal.leadId)) return null;
        const lead = proposal.leadSnapshot.displayName;
        return {
            context: { requirementId: requirement._id, proposalId: proposal._id, label: requirement.occasionText },
            openingLines: [`You chose ${lead}'s proposal · arrange the details`, `You booked ${lead} · arrange the details`],
        };
    }

    const invite = await load('invites', claim.inviteId);
    if (invite?.status === 'accepted' && isBetweenThem(invite.fromClientId, invite.toUserId)) {
        return {
            context: { inviteId: invite._id, label: 'Invite' },
            openingLines: [`${invite.toSnapshot?.displayName || 'Artist'} accepted your invite`],
        };
    }
    return null;
}
