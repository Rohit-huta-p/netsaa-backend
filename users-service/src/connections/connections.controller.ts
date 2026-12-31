import { Request, Response } from 'express';
import ConnectionsService, { retryOnConflict } from './connections.service';
import { AuthRequest } from '../middleware/auth';

// Lower case only: blocks compare ids as text, and in capitals your own id wouldn't look like yours.
const USER_ID = /^[0-9a-f]{24}$/;

class ConnectionsController {
    async sendConnectionRequest(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const { recipientId, message } = req.body;

            const requesterId = req.user._id.toString();

            const connection = await retryOnConflict(() => ConnectionsService.sendRequest(
                requesterId,
                recipientId,
                message
            ));

            return res.status(201).json({
                success: true,
                data: connection,
            });
        } catch (error: any) {
            // Honor a ConnectionError's status (404 gone / 409 already-resolved /
            // 403 not yours); fall back to 400 for anything unclassified.
            return res.status(error?.status ?? 400).json({
                success: false,
                message: error.message,
            });
        }
    }

    async acceptConnection(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const { connectionId } = req.params;
            const currentUserId = req.user._id.toString();

            const result = await ConnectionsService.acceptRequest(
                connectionId,
                currentUserId
            );

            return res.status(200).json({
                success: true,
                data: result,
            });
        } catch (error: any) {
            // Honor a ConnectionError's status (404 gone / 409 already-resolved /
            // 403 not yours); fall back to 400 for anything unclassified.
            return res.status(error?.status ?? 400).json({
                success: false,
                message: error.message,
            });
        }
    }

    async rejectConnection(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const { connectionId } = req.params;
            const currentUserId = req.user._id.toString();

            const connection = await retryOnConflict(() => ConnectionsService.rejectRequest(
                connectionId,
                currentUserId
            ));

            return res.status(200).json({
                success: true,
                data: connection,
            });
        } catch (error: any) {
            // Honor a ConnectionError's status (404 gone / 409 already-resolved /
            // 403 not yours); fall back to 400 for anything unclassified.
            return res.status(error?.status ?? 400).json({
                success: false,
                message: error.message,
            });
        }
    }

    async withdrawConnection(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const { connectionId } = req.params;
            const currentUserId = req.user._id.toString();

            const connection = await ConnectionsService.withdrawRequest(
                connectionId,
                currentUserId
            );

            return res.status(200).json({
                success: true,
                data: connection,
            });
        } catch (error: any) {
            // Honor a ConnectionError's status (404 gone / 409 already-resolved /
            // 403 not yours); fall back to 400 for anything unclassified.
            return res.status(error?.status ?? 400).json({
                success: false,
                message: error.message,
            });
        }
    }

    async blockConnection(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const { connectionId } = req.params;
            const currentUserId = req.user._id.toString();

            await ConnectionsService.blockUser(
                connectionId,
                currentUserId
            );

            return res.status(200).json({
                success: true,
                data: { blocked: true },
            });
        } catch (error: any) {
            // Honor a ConnectionError's status (404 gone / 409 already-resolved /
            // 403 not yours); fall back to 400 for anything unclassified.
            return res.status(error?.status ?? 400).json({
                success: false,
                message: error.message,
            });
        }
    }

    async listConnections(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const userId = req.user._id.toString();
            const connections = await ConnectionsService.listAcceptedConnections(userId);

            return res.status(200).json({
                success: true,
                data: connections,
            });
        } catch (error: any) {
            // Honor a ConnectionError's status (404 gone / 409 already-resolved /
            // 403 not yours); fall back to 400 for anything unclassified.
            return res.status(error?.status ?? 400).json({
                success: false,
                message: error.message,
            });
        }
    }

    async listRequests(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const userId = req.user._id.toString();
            const requests = await ConnectionsService.listPendingRequests(userId);

            return res.status(200).json({
                success: true,
                data: requests,
            });
        } catch (error: any) {
            // Honor a ConnectionError's status (404 gone / 409 already-resolved /
            // 403 not yours); fall back to 400 for anything unclassified.
            return res.status(error?.status ?? 400).json({
                success: false,
                message: error.message,
            });
        }
    }

    async listSentRequests(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const userId = req.user._id.toString();
            const requests = await ConnectionsService.listSentRequests(userId);

            return res.status(200).json({
                success: true,
                data: requests,
            });
        } catch (error: any) {
            // Honor a ConnectionError's status (404 gone / 409 already-resolved /
            // 403 not yours); fall back to 400 for anything unclassified.
            return res.status(error?.status ?? 400).json({
                success: false,
                message: error.message,
            });
        }
    }

    async removeConnection(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const { connectionId } = req.params;
            const currentUserId = req.user._id.toString();

            const connection = await ConnectionsService.removeConnection(
                connectionId,
                currentUserId
            );

            return res.status(200).json({
                success: true,
                message: 'Connection removed successfully',
                data: connection,
            });
        } catch (error: any) {
            // Honor a ConnectionError's status (404 gone / 409 already-resolved /
            // 403 not yours); fall back to 400 for anything unclassified.
            return res.status(error?.status ?? 400).json({
                success: false,
                message: error.message,
            });
        }
    }

    /** POST /connections/block/:userId — block someone, connected or not. */
    async blockByUserId(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }
            const { userId } = req.params;
            if (!userId?.match(USER_ID)) {
                return res.status(400).json({ success: false, message: 'Invalid user ID' });
            }
            await ConnectionsService.blockByUserId(req.user._id.toString(), userId);
            return res.status(200).json({ success: true, data: { blocked: true } });
        } catch (error: any) {
            return res.status(error?.status ?? 400).json({ success: false, message: error.message });
        }
    }

    /** DELETE /connections/block/:userId — lift the caller's own block. */
    async unblockByUserId(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }
            const { userId } = req.params;
            if (!userId?.match(USER_ID)) {
                return res.status(400).json({ success: false, message: 'Invalid user ID' });
            }
            await ConnectionsService.unblockByUserId(req.user._id.toString(), userId);
            return res.status(200).json({ success: true, data: { blocked: false } });
        } catch (error: any) {
            return res.status(error?.status ?? 400).json({ success: false, message: error.message });
        }
    }

    /** GET /connections/block/:userId — whether the caller blocked this person. */
    async getBlockStatus(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }
            const { userId } = req.params;
            if (!userId?.match(USER_ID)) {
                return res.status(400).json({ success: false, message: 'Invalid user ID' });
            }
            const blocked = await ConnectionsService.hasBlocked(req.user._id.toString(), userId);
            return res.status(200).json({ success: true, data: { blocked } });
        } catch (error: any) {
            return res.status(error?.status ?? 400).json({ success: false, message: error.message });
        }
    }

    /** GET /connections/count/:userId — a user's accepted-connection count. */
    async getConnectionCount(req: AuthRequest, res: Response) {
        try {
            const { userId } = req.params;
            if (!userId?.match(/^[0-9a-fA-F]{24}$/)) {
                return res.status(400).json({ success: false, message: 'Invalid user ID' });
            }
            const count = await ConnectionsService.getAcceptedCount(userId);
            return res.status(200).json({ success: true, data: { count } });
        } catch (error: any) {
            return res.status(error?.status ?? 400).json({ success: false, message: error.message });
        }
    }

    /** GET /connections/mutual/:userId — mutual connections between caller and :userId. */
    async getMutualConnections(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }
            const { userId } = req.params;
            if (!userId?.match(/^[0-9a-fA-F]{24}$/)) {
                return res.status(400).json({ success: false, message: 'Invalid user ID' });
            }
            const limit = Math.min(parseInt(String(req.query.limit)) || 10, 50);
            const result = await ConnectionsService.getMutualConnections(req.user._id.toString(), userId, limit);
            return res.status(200).json({ success: true, data: result });
        } catch (error: any) {
            return res.status(error?.status ?? 400).json({ success: false, message: error.message });
        }
    }
}

export default new ConnectionsController();
