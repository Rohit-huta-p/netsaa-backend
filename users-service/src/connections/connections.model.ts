import mongoose, { Schema, Document } from 'mongoose';

export interface IConnection extends Document {
    requesterId: mongoose.Types.ObjectId;
    recipientId: mongoose.Types.ObjectId;
    status: 'pending' | 'accepted' | 'rejected' | 'blocked';
    message?: string;
    /** Whose block it is while status is 'blocked': both ids if each blocked the other. */
    blockedBy?: mongoose.Types.ObjectId[];
    /** Set while blocked if the two were connected, so that unblocking can put that back. */
    wasConnected?: boolean;
    createdAt: Date;
    updatedAt: Date;
}

const ConnectionSchema: Schema = new Schema(
    {
        requesterId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        recipientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        status: {
            type: String,
            enum: ['pending', 'accepted', 'rejected', 'blocked'],
            default: 'pending',
            index: true,
        },
        message: {
            type: String,
            required: false,
        },
        blockedBy: {
            type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
            default: undefined,
        },
        wasConnected: Boolean,
    },
    {
        timestamps: true,
        // A save fails if someone else changed the record after it was read. Without this, a
        // request sent at the same moment as a block could write over the block.
        optimisticConcurrency: true,
    }
);

// Compound unique index to prevent duplicate connections between the same two users
ConnectionSchema.index({ requesterId: 1, recipientId: 1 }, { unique: true });

const Connection = mongoose.model<IConnection>('Connection', ConnectionSchema);

export default Connection;
