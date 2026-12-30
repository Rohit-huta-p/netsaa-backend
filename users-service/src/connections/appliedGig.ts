import mongoose from 'mongoose';

const { ObjectId } = mongoose.Types;

/**
 * A gig that `posterId` posted and `artistId` applied to, or null.
 * gigs-service owns both collections; they live in the same database.
 */
export async function findAppliedGig(posterId: string, artistId: string): Promise<mongoose.Types.ObjectId | null> {
    const db = mongoose.connection.db!;
    const applied = await db.collection('gigapplications').distinct('gigId', { artistId: new ObjectId(artistId) });
    const gig = await db.collection('gigs').findOne(
        { _id: { $in: applied }, organizerId: new ObjectId(posterId) },
        { projection: { _id: 1 } },
    );
    return gig ? (gig._id as mongoose.Types.ObjectId) : null;
}
