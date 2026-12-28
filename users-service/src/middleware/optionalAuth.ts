import jwt from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';

export interface OptionalAuthRequest extends Request {
    viewerId?: string;
}

/**
 * Notes who is calling when they send a valid token, and otherwise lets the
 * request through as signed out. It never answers 401: the app signs the user
 * out on any 401, and guests use the routes behind this.
 *
 * No database lookup: the token's user id is enough to tell whether callers are
 * asking about themselves.
 */
export const optionalAuth = (req: OptionalAuthRequest, _res: Response, next: NextFunction) => {
    const header = req.headers.authorization;

    if (header && header.startsWith('Bearer')) {
        try {
            const decoded: any = jwt.verify(header.split(' ')[1], process.env.JWT_SECRET as string);
            if (decoded?.user?.id) req.viewerId = String(decoded.user.id);
        } catch {
            // Expired or unreadable token: carry on as signed out.
        }
    }

    next();
};
