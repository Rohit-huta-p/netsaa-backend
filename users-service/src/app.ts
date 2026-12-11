import express, { Application } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import authRoutes from './routes/auth';
import connectionsRoutes from './connections/connections.routes';
import conversationsRoutes from './connections/conversations.routes';
import messagesRoutes from './connections/messages.routes';
import followsRoutes from './follows/follows.routes';
import notificationRoutes from './notifications/notification.routes';
import organizerRoutes from './routes/organizer.routes';
import usersRoutes from './routes/users';
import settingsRoutes from './settings/settings.routes';
import securityRoutes from './routes/security.routes';
import roleRoutes from './routes/role.routes';
import dangerRoutes from './routes/danger.routes';
import internalRoutes from './routes/internal.routes';

dotenv.config();

const app: Application = express();
app.set('trust proxy', 1); // Render/ALB terminate TLS in front of us — req.ip must be the client, not the proxy

// Allow our Cloudflare Pages project host + preview subdomains
// (<branch|commit>.<project>.pages.dev). Only our own Pages project serves that
// host, so reflecting it with credentials is safe. Override with PAGES_PREVIEW_HOST.
const PAGES_PREVIEW_HOST = process.env.PAGES_PREVIEW_HOST || 'netsaa-frontend.pages.dev';
function isPagesPreviewOrigin(origin: string): boolean {
    try {
        const host = new URL(origin).hostname;
        return host === PAGES_PREVIEW_HOST || host.endsWith(`.${PAGES_PREVIEW_HOST}`);
    } catch {
        return false;
    }
}
const CORS_ORIGINS = ['http://localhost:8081', 'http://localhost:8085', 'http://localhost:8082', 'https://netsaa.onrender.com', 'https://netsaa.com', 'https://www.netsaa.com', 'https://netsa.app', 'https://www.netsa.app'];
app.use(cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        return callback(null, CORS_ORIGINS.includes(origin) || isPagesPreviewOrigin(origin));
    },
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['Content-Type', 'Authorization'],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    optionsSuccessStatus: 200,
}));
app.use(express.json());

app.use('/api/auth', authRoutes);
app.use('/api/connections', connectionsRoutes);
app.use('/api/conversations', conversationsRoutes);
app.use('/api/messages', messagesRoutes);
app.use('/api/follows', followsRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/organizers', organizerRoutes);
app.use('/api/users/me/settings', settingsRoutes);
app.use('/api/users/me', securityRoutes);
app.use('/api/users/me', roleRoutes);
app.use('/api/users/me', dangerRoutes);
app.use('/api/users', usersRoutes);
app.use('/internal', internalRoutes);

export default app;
