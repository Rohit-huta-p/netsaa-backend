import express from 'express';
import { protect } from '../middleware/auth';
import ConnectionsController from './connections.controller';

const router = express.Router();

router.post('/request', protect, ConnectionsController.sendConnectionRequest);
router.patch('/:connectionId/accept', protect, ConnectionsController.acceptConnection);
router.patch('/:connectionId/reject', protect, ConnectionsController.rejectConnection);
router.patch('/:connectionId/withdraw', protect, ConnectionsController.withdrawConnection);
router.patch('/:connectionId/block', protect, ConnectionsController.blockConnection);
router.get('/block/:userId', protect, ConnectionsController.getBlockStatus);
router.post('/block/:userId', protect, ConnectionsController.blockByUserId);
router.delete('/block/:userId', protect, ConnectionsController.unblockByUserId);
router.get('/requests/sent', protect, ConnectionsController.listSentRequests);
router.get('/requests', protect, ConnectionsController.listRequests);
router.get('/', protect, ConnectionsController.listConnections);
router.get('/count/:userId', protect, ConnectionsController.getConnectionCount);
router.get('/mutual/:userId', protect, ConnectionsController.getMutualConnections);
router.delete('/:connectionId', protect, ConnectionsController.removeConnection);

export default router;
